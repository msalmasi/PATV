// casino/owedbook.js — 1.99apt: the owed BOOK - a tournament's or a roulette wheel's share owed to an account that is gone, kept apart
// from its table so the payout or refund never waits for it (docs/casino-backend.md "The owed book"; the owner's tool: casino/owed.js
// install, /admin/casino/owed).
//
// Before: a Sit & Go / MTT finish or refund was ONE escrow transaction - one missing payee rolled everybody's back, every minute; a
// roulette landing or refund threw "Wheel settlement pending" and was tried again every 250 ms (the lobby wheel included). Now each
// share whose account is missing (ledger.resolveUserId(uid) === null: no users row and no account_merges chain to one - a merged id is
// paid to its survivor, a banned one that exists is paid as before) becomes one row of casino_owed, IN THE SAME TRANSACTION that pays
// everyone else. 1.99aoj's T.owed (an OPEN blackjack / Hold'em table's JSON) can't hold these: a sit & go closes at its finish, an MTT
// closes its tables, a wheel closes / rotates. The PAT stays exactly where the game already keeps PAT in flight - never minted, never
// burned, never to the House on its own:
//   held 'escrow'  Sit & Go / MTT prizes and entry refunds: a TNY escrow hold in the missing account's name (a prize: a NEW hold,
//                  escrow/ledger.js oweInTx, funded by the settle's `kept`; a refund: the entry hold itself, left held) - supply
//                  escrow:holds, econflows' player side (unchanged code)
//   held 'book'    roulette payouts / refunds: the row itself - supply casino:tables (supply.js casinoHeld + heldBook), econflows keeps
//                  the spin in flight while a row under its prefix is owed (econflows.js atOpenTable)
//   held 'budget'  an MTT guarantee / freeroll overlay leg: NOT spent - it stays in the incentive pool until the item is paid
//                  (then the budget's ordinary incentives:casino_mtt spend, keyed by the item; casino/mttbudget.js payInTx)
// Each item is paid by its OWN key - the escrow move / the ledger transactionId / the budget spend key (+ :a<n> after a terminal
// refusal burned one) - with its row's state flip in ONE dbUtils.tx (`UPDATE ... WHERE state = 'owed'` must change one row, or nothing
// moved): exactly once across retries, restarts and races; no journal is needed. Retried on 1.99aoj's clock (RETRY_MS, 10 min, and
// every item at boot), first asking ledger.resolveUserId (a missing account writes nothing and logs nothing). Each item is logged and
// ops-alerted ONCE (said_at); a paid item logs one line. The owner settles one on /admin/casino/owed with 1.99aoj's rules (act below).
"use strict";
const crypto = require("crypto");
const { runQuery, getQuery, tx, inTx } = require("../dbUtils");
const money = require("./money");

const RETRY_MS = 10 * 60 * 1000;            // = casino/owed.js RETRY_MS (the 1.99aoj clock)
const HELD = ["escrow", "book", "budget"];
const GAME_TEXT = { sng: "Sit & Go", mtt: "tournament", roulette: "roulette" };
const hooks = { now: () => Date.now(), alert: null };     // service.js sets now (the casino's clock); tests may set alert
const amt = (v) => Math.max(0, Math.trunc(Number(v) || 0));
const fmt = (n) => Math.trunc(Number(n) || 0).toLocaleString("en-US");
const OW = () => require("./owed");
const ESC = () => require("../escrow/ledger");
const BUD = () => require("./mttbudget");

// ── the table (rlstore.js's pattern: memoized only outside a transaction - inside one the DDL rides the caller's) ──
let ready = false, readyP = null;
async function ddl() {
  await runQuery(`CREATE TABLE IF NOT EXISTS casino_owed (
    key TEXT PRIMARY KEY, game TEXT NOT NULL, holder TEXT NOT NULL, kind TEXT NOT NULL, what TEXT NOT NULL, uid TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0), held TEXT NOT NULL CHECK (held IN ('escrow', 'book', 'budget')), hid TEXT, spin TEXT, grp TEXT,
    type TEXT NOT NULL, meta TEXT, state TEXT NOT NULL DEFAULT 'owed' CHECK (state IN ('owed', 'paid', 'redirected', 'written_off')),
    since INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next INTEGER, code TEXT, attempt INTEGER NOT NULL DEFAULT 0, said_at INTEGER,
    done_key TEXT, done_at INTEGER, done_by TEXT, to_uid TEXT)`);
  await runQuery("CREATE INDEX IF NOT EXISTS casino_owed_open ON casino_owed (state, next)");
  await runQuery("CREATE INDEX IF NOT EXISTS casino_owed_holder ON casino_owed (holder, state)");
}
async function ensure() {
  if (ready) return;
  if (inTx()) return ddl();
  if (!readyP) readyP = ddl().then(() => { ready = true; }, (e) => { readyP = null; throw e; });
  return readyP;
}

// ── the clock in memory: due() is synchronous (service.js tickOnce asks it every 250 ms) ──
const mem = { next: null, unsaid: false };
const errText = (e) => (e && e.message ? e.message : String(e));
/** an unannounced row, or an owed row whose clock ran out */
const due = (t) => mem.unsaid || (mem.next != null && mem.next <= t);
/** the clock from the table. A read that fails backs off RETRY_MS (review: it used to clear the clock - nothing tried again until
 *  another share was owed) */
async function refresh(t) {
  let r;
  try {
    r = (await getQuery(`SELECT (SELECT MIN(next) FROM casino_owed WHERE state = 'owed') AS n,
                                (SELECT COUNT(*) FROM casino_owed WHERE said_at IS NULL) AS u`))[0] || {};
  } catch (e) {
    backOff(Number.isFinite(Number(t)) ? Number(t) : hooks.now());
    console.error(`[casino] owed book: couldn't read its clock (${errText(e)}) - every item is looked at again in ${RETRY_MS / 60000} min`);
    return;
  }
  mem.next = r.n == null ? null : Number(r.n);
  mem.unsaid = Number(r.u) > 0;
}
/** the book couldn't be read or written now: everything waits for the clock (never every 250 ms, never no clock at all) */
function backOff(t) { mem.next = t + RETRY_MS; mem.unsaid = false; }

const metaOf = (row) => { try { return JSON.parse(row.meta || "{}") || {}; } catch (e) { return {}; } };
/** the budget spend key of an overlay leg: a terminal refusal records an answer under a key for good, so the next try takes a new one */
const attemptKey = (row) => (row.attempt ? `${row.key}:a${row.attempt}` : row.key);
const redirectKey = (key) => key + ":redirect";
const writeoffKey = (key) => key + ":writeoff";
/** the item's id on the page (never its key: a key names the account id) - 1.99aoj's, with the holder as the table */
const itemId = (row) => OW().itemId({ id: row.holder }, row.key);
const shortId = (uid) => OW().shortId(uid);
const refOf = (row) => `TNY-${row.holder}`;
function urlOf(row) {
  if (row.game === "mtt") return `/casino/holdem/mtt/${row.holder}`;
  if (row.game === "roulette") return `/casino/roulette/t/${row.holder}`;
  return `/casino/holdem/t/${row.holder}`;
}
/** what an owner's redirect is labelled in the recipient's history (econflows-rules: each its base rule's category) */
function redirectLabel(row) {
  if (row.game === "roulette") return `roulette ${row.kind === "refund" ? "refund" : "payout"} (redirected)`;
  const who = row.game === "mtt" ? "tournament" : "sit & go";
  return `${who} ${row.kind === "refund" ? "refund" : "prize"} (redirected)`;
}

/**
 * In the CALLER's transaction: a share owed to an account that is gone. it = {key (the share's own pay key), game, holder, kind, what,
 * uid, amount, held, hid? (escrow), spin? (book), grp? (budget), type (the wallet row's type when paid), meta? (cp / no / gen), code?}.
 * INSERT OR IGNORE by key: a step re-run after a rollback owes the same row again, a committed one is never doubled. -> {fresh}
 */
async function oweInTx(it, t) {
  await ensure();
  const since = Number.isFinite(Number(t)) ? Number(t) : hooks.now();
  const a = amt(it.amount);
  if (!(a > 0) || !Number.isSafeInteger(a)) throw new Error("owed book: bad amount");
  if (!HELD.includes(it.held)) throw new Error("owed book: bad holder kind " + it.held);
  if (!it.key || !it.uid || !it.holder) throw new Error("owed book: key, uid and holder are required");
  if (it.held === "escrow" && !it.hid) throw new Error("owed book: an escrow item needs its hold");
  if (it.held === "budget" && !it.grp) throw new Error("owed book: a budget item needs its group");
  const r = await runQuery(`INSERT OR IGNORE INTO casino_owed (key, game, holder, kind, what, uid, amount, held, hid, spin, grp, type, meta, state, since, tries, next, code)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'owed', ?, 0, ?, ?)`,
                           [String(it.key), String(it.game), String(it.holder), String(it.kind || "payout"), String(it.what || "payout").slice(0, 120), String(it.uid), a,
                            it.held, it.hid || null, it.spin || null, it.grp || null, String(it.type || "payout").slice(0, 40), it.meta ? JSON.stringify(it.meta) : null,
                            since, since + RETRY_MS, it.code || "E_TARGET_NOT_FOUND"]);
  mem.unsaid = true;
  if (mem.next == null || since + RETRY_MS < mem.next) mem.next = since + RETRY_MS;
  return { fresh: !!(r && r.changes === 1) };
}

const rowOf = async (key) => (await getQuery("SELECT * FROM casino_owed WHERE key = ?", [key]))[0] || null;

/** the log line + the ops alert of a new item (once: said_at; opsalerts dedupes a repeat by its ref) */
async function announce(row) {
  const where = row.held === "escrow" ? "in its escrow hold" : row.held === "budget" ? "in the incentive budget (not spent)" : "in the owed book (at the casino tables)";
  const who = row.code && row.code !== "E_TARGET_NOT_FOUND" ? `whose credit was refused (${row.code}) - account ${shortId(row.uid)}` : `to an account that is gone (${shortId(row.uid)})`;
  console.warn(`[casino] owed: ${GAME_TEXT[row.game] || row.game} ${row.holder} ${row.what} - ${fmt(row.amount)} PAT ${who}; kept ${where} - settle on /admin/casino/owed`);
  try {
    const alert = hooks.alert || ((a) => require("../opsalerts").alert(a));
    await alert({ source: "casino_owed", ref: "owed:" + itemId(row), title: `${fmt(row.amount)} casino PAT owed to an account that is gone`,
                  body: `${GAME_TEXT[row.game] || row.game} ${row.holder}: ${row.what}, ${fmt(row.amount)} PAT ${who.replace(/^to /, "for ")}. It is kept ${where} and paid ` +
                        `by itself if the account comes back (tried every ${RETRY_MS / 60000} min); an owner can pay another account or ` +
                        `${row.held === "budget" ? "cancel it (it stays in the incentive budget)" : "write it off to the House"} on /admin/casino/owed.` });
  } catch (e) { console.error("[casino] owed alert:", e && e.message ? e.message : e); }
}

/** a settled hold / a landed key that says the item was settled outside the book (a hand repair: never by design) -> {state, key} | null */
async function settledElsewhere(row) {
  if (row.held === "escrow") {
    const h = (await getQuery("SELECT state, done_key FROM escrow_holds WHERE id = ?", [row.hid]))[0];
    if (!h || h.state === "held") return null;
    const dk = String(h.done_key || "");
    return { state: dk === redirectKey(row.key) ? "redirected" : dk === writeoffKey(row.key) ? "written_off" : "paid", key: dk || null };
  }
  if (row.held === "book") {
    if (await money.isDone(row.key)) return { state: "paid", key: row.key };
    if (await money.isDone(redirectKey(row.key))) return { state: "redirected", key: redirectKey(row.key) };
    if (await money.houseDone(writeoffKey(row.key))) return { state: "written_off", key: writeoffKey(row.key) };
  }
  return null;
}
/** in the caller's tx: the row's one flip (nothing else may have flipped it) */
async function flip(row, state, doneKey, t, by, to) {
  const u = await runQuery("UPDATE casino_owed SET state = ?, done_key = ?, done_at = ?, done_by = ?, to_uid = ? WHERE key = ? AND state = 'owed'",
                           [state, doneKey || null, t, by ? String(by.userId || by) : null, to || null, row.key]);
  if (!u || u.changes !== 1) throw Object.assign(new Error("the owed item changed under us"), { code: "E_CHANGED" });
}
async function again(row, t, code) {
  await tx(() => runQuery("UPDATE casino_owed SET tries = tries + 1, code = ?, next = ? WHERE key = ? AND state = 'owed'", [code || null, t + RETRY_MS, row.key]));
  return { paid: false, code };
}

/** In the caller's tx: the item's OWN payment (the account exists again). -> {key, to} | {terminal, code} (a budget refusal: recorded) */
async function payInTx(row, t, to) {
  if (row.held === "escrow") {
    if (!(await ESC().seen(row.key))) {
      const r = await ESC().refundInTx({ key: row.key, hid: row.hid, reason: row.type });
      await ESC().record(row.key, { op: "refund", ref: refOf(row), amount: row.amount, via: "casino", result: { ok: true, txid: r.txid, why: "owed" } });
    }
    return { key: row.key, to };
  }
  if (row.held === "book") {
    const c = await money.credit(row.key, row.uid, row.amount, row.type);
    if (!c.ok) throw Object.assign(new Error("refused"), { code: c.code || "E_REFUSED" });
    return { key: row.key, to };
  }
  const m = metaOf(row), key = attemptKey(row);
  const r = await BUD().payInTx({ key, group: row.grp, legs: [{ userId: row.uid, amount: row.amount }], ref: refOf(row), why: `tournament #${m.no} guarantee (owed)`, no: m.no, now: t });
  if (!r.ok) return { terminal: true, code: r.code || "refused" };
  await runQuery("UPDATE casino_mtt_entries SET overlay = ?, overlay_due = 0, updated = ? WHERE tid = ? AND user_id = ? AND gen = ?", [row.amount, t, row.holder, row.uid, m.gen]);
  return { key, to };
}

/**
 * One item tried again now by its own key (the clock, a boot, the tool's Retry now). -> {paid, code?}. Never throws for a refusal:
 * still missing / the spend gate shut / short headroom / a refused credit = tries + 1, the code, the next try in RETRY_MS (no log).
 * An error before the transaction (a read that failed, the budget service unable to answer) is a refusal too, with its code - one log
 * line when that code is new (review: it used to leave `next` in the past, so the item was tried and logged on every 250 ms tick).
 */
async function retry(row, t, by) {
  let to = null, code = null, err = null;
  try {
    const done = await settledElsewhere(row);
    if (done) {
      await tx(() => flip(row, done.state, done.key, t, by, null));
      console.log(`[casino] owed ${row.key} was ${done.state.replace("_", " ")} outside the book (${done.key || "?"}) - closed, not paid again`);
      return { paid: done.state === "paid", closed: done.state };
    }
    to = await require("../ledger").resolveUserId(row.uid).catch(() => null);
    if (!to) code = "E_TARGET_NOT_FOUND";
    else if (row.held === "escrow") await ESC().init();
    else if (row.held === "budget") {
      const g = await BUD().spendGate(t);
      if (!g.ok) code = g.why || "E_GATE";
      else {
        const room = await BUD().headroom(row.grp, t);
        if (room === null || room < row.amount) code = "headroom";
      }
    }
  } catch (e) {
    err = e;
    code = (e && e.code) || "E_RETRY";
  }
  if (code) {
    if (err && code !== row.code) console.warn(`[casino] owed ${row.key}: couldn't try it now (${errText(err)}) - tried again in ${RETRY_MS / 60000} min`);
    return again(row, t, code);
  }
  let out;
  try {
    out = await tx(async () => {
      // (inside the transaction too: an account deleted between the look-up and here is still missing - nothing moves)
      if (!(await require("../ledger").resolveUserId(row.uid))) throw Object.assign(new Error("missing"), { code: "E_TARGET_NOT_FOUND" });
      const m = await payInTx(row, t, to);
      if (m.terminal) {
        await runQuery("UPDATE casino_owed SET attempt = attempt + 1, tries = tries + 1, code = ?, next = ? WHERE key = ? AND state = 'owed'", [m.code, t + RETRY_MS, row.key]);
        return { paid: false, code: m.code };
      }
      await flip(row, "paid", m.key, t, by, m.to);
      return { paid: true, key: m.key };
    });
  } catch (e) {
    return again(row, t, (e && e.code) || "E_TX");
  }
  if (out.paid) console.log(`[casino] owed ${GAME_TEXT[row.game] || row.game} ${row.holder} ${row.what} (${fmt(row.amount)} PAT) paid after ${row.tries + 1} tr${row.tries ? "ies" : "y"}`);
  return out;
}

/** Under the casino mutex (service.js tickOnce / boot): announce every new item once; retry every due one (opts.all: every one). */
async function tick(t, opts) {
  const o = opts || {};
  let stuck = false;
  try {
    await ensure();
    for (const row of await getQuery("SELECT * FROM casino_owed WHERE said_at IS NULL ORDER BY since, key")) {
      await announce(row);
      await tx(() => runQuery("UPDATE casino_owed SET said_at = ? WHERE key = ? AND said_at IS NULL", [t, row.key]));
    }
    const rows = await getQuery(`SELECT * FROM casino_owed WHERE state = 'owed'${o.all ? "" : " AND (next IS NULL OR next <= ?)"} ORDER BY since, key`, o.all ? [] : [t]);
    for (const row of rows) {
      try { await retry(row, t, null); } catch (e) { stuck = true; console.error(`[casino] owed ${row.key}: retry:`, errText(e)); }
    }
  } catch (e) {
    backOff(t);                      // (a boot's tick too: the process keeps a clock)
    throw e;
  }
  await refresh(t);
  // an item whose refusal couldn't even be recorded (again() failed) keeps a past `next`: it waits for the clock as well
  if (stuck && mem.next != null && mem.next <= t) mem.next = t + RETRY_MS;
}

// ── reads: the tool, supply ──
async function items() { await ensure(); return getQuery("SELECT * FROM casino_owed WHERE state = 'owed' ORDER BY since, key"); }
async function summary() {
  await ensure();
  const r = (await getQuery("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS a FROM casino_owed WHERE state = 'owed'"))[0] || {};
  return { n: Number(r.n) || 0, amount: Number(r.a) || 0 };
}
/** supply.js casinoHeld: the PAT the book itself holds (roulette shares). A database without the table holds none. */
async function heldBook() {
  try { return amt(((await getQuery("SELECT COALESCE(SUM(amount), 0) AS a FROM casino_owed WHERE state = 'owed' AND held = 'book'"))[0] || {}).a); }
  catch (e) { if (/no such table/i.test(String(e && e.message))) return 0; throw e; }
}
/** the tool's look-up: the item of `holder` whose page id is `id` (any state) */
async function find(holder, id) {
  if (!holder || !id) return null;
  await ensure();
  for (const r of await getQuery("SELECT * FROM casino_owed WHERE holder = ?", [String(holder)])) if (itemId(r) === String(id)) return r;
  return null;
}

/**
 * The owner's tool on one book item (casino/owed.js install act, under the casino mutex and its idempotency key) - 1.99aoj's rules:
 *   retry     casino admins: retry() now; still refused -> E_REFUSED with its code (a budget item: the gate's / headroom)
 *   redirect  a Pepe owner + the step-up (owedweb.js): reason >= 8, the recipient named exactly (E_TO_AMBIGUOUS), never archived
 *             (E_TO_ARCHIVED), a site-banned / deletion-scheduled one only with locked_ok (E_TO_LOCKED), never the original account
 *             (E_SAME); escrow -> settleInTx <key>:redirect from the item's hold; book -> ledger credit <key>:redirect; budget -> a budget
 *             spend <key>:redirect:<act> (a terminal refusal is recorded, the item stays owed: E_TO_REFUSED)
 *   writeoff  a Pepe owner + the step-up, reason: escrow -> settleInTx <key>:writeoff, its fee leg to the House (esc-<key>:writeoff-0,
 *             spin escrow:TNY-<id>); book -> House row <key>:writeoff under the spin; budget -> NOTHING moves (the share never left the
 *             incentive pool) - "cancelled", the entry's overlay_due cleared
 * Each is ONE transaction: the money, the row's flip and its admin_audit row (casino_owed). -> {ok, message} | {ok: false, status, code, error}
 */
async function act(op, admin, row, b, t) {
  const W = OW();
  const ok = (message) => ({ ok: true, message });
  const fail = (status, code, error) => ({ ok: false, status, code, error });
  const id = itemId(row);
  const base = { table: row.holder, game: row.game, item: id, key: row.key, what: row.what, amount: row.amount, uid: row.uid };
  const landedText = (st) => (st === "paid" ? "It reached the original account after all - nothing is owed." : `It was ${st.replace("_", " ")} already - nothing is owed.`);
  if (row.state !== "owed") return fail(409, "E_LANDED", landedText(row.state));
  if (Number(b.amount) !== row.amount) return fail(409, "E_CHANGED", `The amount changed since the page was drawn (it is ${fmt(row.amount)} PAT now) - reload the page.`);
  await require("../adminaudit").init();
  if (op === "retry") {
    await retry(row, t, admin);
    const now = await rowOf(row.key);
    const paid = !!now && now.state !== "owed";
    await W.audit(admin, Object.assign({ op: "retry", outcome: paid ? "paid" : "still refused", code: paid ? null : now && now.code }, base), null);
    return paid ? ok(`Paid to the original account (${fmt(row.amount)} PAT).`)
                : fail(409, "E_REFUSED", `Still refused (${(now && now.code) || "?"}) - it stays owed, and it is tried again automatically.`);
  }
  const reason = String(b.reason == null ? "" : b.reason).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
  if (reason.length < 8) return fail(400, "E_REASON", "Write a reason (at least 8 characters) - it goes in the admin log.");
  const done = await settledElsewhere(row);
  if (done) {
    await tx(() => flip(row, done.state, done.key, t, admin, null));
    await W.audit(admin, Object.assign({ op, outcome: `already ${done.state.replace("_", " ")}` }, base), reason);
    return fail(409, "E_LANDED", landedText(done.state));
  }
  const m = metaOf(row);
  const actId = crypto.randomBytes(6).toString("hex");
  let to = null, lock = null;
  if (op === "redirect") {
    const name = String(b.to == null ? "" : b.to).trim().replace(/^@/, "").slice(0, 64);
    if (!name) return fail(400, "E_TO", "Name the account to pay.");
    to = await W.targetOf(name);
    if (!to) return fail(404, "E_TO", `No account called ${name}.`);
    if (to.ambiguous) return fail(409, "E_TO_AMBIGUOUS", `More than one account is called ${name} in different capitals - type the username exactly as it is written.`);
    const orig = await require("../ledger").resolveUserId(row.uid).catch(() => null);
    if (to.userId === row.uid || to.userId === orig) return fail(409, "E_SAME", "That's the original account - use Retry now.");
    if (to.archived_at) return fail(409, "E_TO_ARCHIVED", `${to.username} is an archived or deleted account - nobody can use points paid there. Restore it first, or name another account.`);
    lock = await require("../siteban").startLock(to.userId);
    if (lock && b.locked_ok !== true) return Object.assign(fail(409, "E_TO_LOCKED", `${to.username} is ${W.lockText(lock)}. Tick "Pay this account anyway" to pay it all the same.`), { lock: lock.kind });
    if (row.held === "budget") {
      const g = await BUD().spendGate(t);
      const room = g.ok ? await BUD().headroom(row.grp, t) : null;
      if (!g.ok || room === null || room < row.amount) {
        await W.audit(admin, Object.assign({ op, act: actId, to: to.username, to_id: to.userId, to_lock: lock ? lock.kind : null, outcome: "refused", code: g.ok ? "headroom" : g.why }, base), reason);
        return fail(409, "E_TO_REFUSED", `The incentive budget can't pay it now (${g.ok ? "headroom" : g.why}) - nothing moved, and it stays owed.`);
      }
    }
  }
  if (row.held === "escrow") await ESC().init();
  const dkey = op === "redirect" ? (row.held === "budget" ? `${redirectKey(row.key)}:${actId}` : redirectKey(row.key)) : writeoffKey(row.key);
  const detail = Object.assign({ op, act: actId, to: to ? to.username : null, to_id: to ? to.userId : null, to_lock: lock ? lock.kind : null }, base);
  if (op === "redirect") detail.ledger_key = dkey;
  else if (row.held === "escrow") { detail.house_key = `esc-${dkey}-0`; detail.spin = `escrow:${refOf(row)}`; }
  else if (row.held === "book") { detail.house_key = dkey; detail.spin = row.spin; }
  let refused = null;
  try {
    await tx(async () => {
      if (op === "redirect") {
        if (row.held === "escrow") {
          const r = await ESC().settleInTx({ key: dkey, hids: [row.hid], ref: refOf(row), fees: [],
                                             payouts: [{ userId: to.userId, amount: row.amount, reason: redirectLabel(row), cp: m.cp || null }] });
          await ESC().record(dkey, { op: "settle", ref: refOf(row), amount: r.held, via: "casino", result: Object.assign({ ok: true }, r) });
        } else if (row.held === "book") {
          const c = await money.credit(dkey, to.userId, row.amount, redirectLabel(row));
          if (!c.ok) throw Object.assign(new Error("refused"), { code: c.code, refuse: true });
        } else {
          const r = await BUD().payInTx({ key: dkey, group: row.grp, legs: [{ userId: to.userId, amount: row.amount }], ref: refOf(row), why: `tournament #${m.no} guarantee (redirected)`, no: m.no, now: t });
          if (!r.ok) {                       // a terminal refusal: recorded under its key (commits), the item stays owed
            refused = r.code || "refused";
            await W.audit(admin, Object.assign({}, detail, { outcome: "refused", code: refused }), reason);
            return;
          }
          await runQuery("UPDATE casino_mtt_entries SET overlay_due = 0, updated = ? WHERE tid = ? AND user_id = ? AND gen = ?", [t, row.holder, row.uid, m.gen]);
        }
      } else if (row.held === "escrow") {
        const r = await ESC().settleInTx({ key: dkey, hids: [row.hid], ref: refOf(row), payouts: [], fees: [["jackpot", row.amount]] });
        await ESC().record(dkey, { op: "settle", ref: refOf(row), amount: r.held, via: "casino", result: Object.assign({ ok: true }, r) });
      } else if (row.held === "book") {
        await money.house(dkey, row.spin, null, row.amount);
      } else {
        await runQuery("UPDATE casino_mtt_entries SET overlay_due = 0, updated = ? WHERE tid = ? AND user_id = ? AND gen = ?", [t, row.holder, row.uid, m.gen]);
      }
      await flip(row, op === "redirect" ? "redirected" : "written_off", dkey, t, admin, to ? to.userId : null);
      await W.audit(admin, Object.assign({}, detail, { outcome: "done" }), reason);
    });
  } catch (e) {
    // a refused credit (the recipient's account is gone), or - a budget item's redirect - the budget service not taking the spend now
    // (paused, not confirmed: nothing recorded, the transaction rolled back): nothing moved, it stays owed
    const budgetBusy = row.held === "budget" && op === "redirect" && e && e.code && e.code !== "E_CHANGED";
    if (e && (e.refuse || budgetBusy || (ESC().isRefuse(e) && e.code === "E_TARGET_NOT_FOUND"))) {
      const code = e.code || "E_REFUSED";
      await W.audit(admin, Object.assign({}, detail, { outcome: "refused", code }), reason);
      return fail(409, "E_TO_REFUSED", `${to ? to.username : "That account"} couldn't be credited (${code}) - nothing moved, and it stays owed.`);
    }
    if (e && e.code === "E_CHANGED") return fail(409, "E_CHANGED", "That item changed since the page was drawn - reload the page.");
    throw e;
  }
  if (refused) return fail(409, "E_TO_REFUSED", `The incentive budget refused it (${refused}) - nothing moved, and it stays owed.`);
  await refresh();
  console.log(`[casino] owed ${row.key}: ${admin.username} ${op === "redirect" ? "redirected it to " + to.username : row.held === "budget" ? "cancelled it (it stays in the incentive budget)" : "wrote it off to the House"} (${fmt(row.amount)} PAT)`);
  if (op === "redirect") return ok(`Paid ${fmt(row.amount)} PAT to ${to.username}.`);
  return ok(row.held === "budget" ? `Cancelled: ${fmt(row.amount)} PAT stays in the incentive budget.` : `Written off: ${fmt(row.amount)} PAT went back to the House.`);
}

module.exports = { RETRY_MS, hooks, ensure, oweInTx, due, tick, retry, refresh, items, summary, heldBook, find, act, itemId, urlOf, attemptKey,
                   redirectKey, writeoffKey, redirectLabel, rowOf, _mem: mem };
