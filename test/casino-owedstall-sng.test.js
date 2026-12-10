// 1.99apt - a Sit & Go payout or refund never waits for one account that is gone (casino/tourney.js + casino/owedbook.js), on the real
// casino service + escrow ledger, a fake clock and a temporary database (the casino-sng.test.js harness):
//   * the finish: every present payee + the House fee in ONE transaction at once; the prize of an account that is gone moves into a new
//     TNY hold in its name (via owed) and the owed book - never "kept", never the House; a merged payee is paid to its survivor
//   * the restored account is paid once by its own key; the call-off / an admin's cancel refund everyone else at once, the gone entry
//     owed under its refund key; a restart (the old "settling" state, or an hour's call-off the old build never finished) finishes
//     under the new code; a crash inside the finish rolls all of it back; one log line + one ops alert per owed share, never the
//     per-minute "didn't go through"
//   NODE_PATH=G:/PATV/node_modules node --test test/casino-owedstall-sng.test.js      (uses a temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "casino-owedstall-sng-"));
process.chdir(tmp);
delete process.env.STAGING;
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const H = require(path.join(repo, "casino", "hmengine"));
const E = require(path.join(repo, "casino", "bjengine"));
const svc = require(path.join(repo, "casino", "service"));
const ESC = require(path.join(repo, "escrow", "ledger"));
require(path.join(repo, "casino", "veil"))._hooks.kind = async () => null;
const funding = require(path.join(repo, "funding"));
const alerts = [];
require(path.join(repo, "opsalerts")).alert = async (a) => { alerts.push(a); return { ok: true }; };

let NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
svc.S.hooks.now = () => NOW;
const later = async (secs) => { NOW += secs * 1000; await svc.tickOnce(); };
let k = 0;
const key = () => `owedstall-sng-${++k}`;
const mk = (uid, name) => ({ uid, name, username: name.toLowerCase(), camfrog: null, via: "web", iph: null, admin: false });
const NAMES = ["Ann", "Bob", "Cat", "Dan", "Eve", "Frank"];
const P = NAMES.map((n, i) => mk("u" + (i + 1), n));
const [ann, bob, cat, dan] = P;
const ada = mk("ad", "Ada");                             // class Admin (the casino capability)
const byUid = Object.fromEntries(P.concat([ada]).map((p) => [p.uid, p]));
const S = (who, verb, args, opts) => { svc.S.rate.clear(); return svc.act(who, verb, args || [], Object.assign({ game: "sng", room: null }, opts || {}), key()); };
const A = (who, verb, args, tid) => { svc.S.rate.clear(); return svc.act(who, verb, args || [], { game: "holdem", table: tid }, key()); };
const bal = async (uid) => ((await getQuery("SELECT points_balance AS b FROM users WHERE userId = ?", [uid]))[0] || {}).b;
const house = async () => (await getQuery("SELECT COALESCE(SUM(amount),0) AS t FROM jackpot_rakes"))[0].t;
const held = async () => (await getQuery("SELECT COALESCE(SUM(amount),0) AS t FROM escrow_holds WHERE state = 'held'"))[0].t;
const wallets = async () => (await getQuery("SELECT COALESCE(SUM(points_balance),0) AS t FROM users"))[0].t;
// accounts that are gone: their balances kept aside so the conservation sum counts them
const away = new Map();
async function gone(uid) { away.set(uid, (await bal(uid)) || 0); await runQuery("DELETE FROM users WHERE userId = ?", [uid]); }
async function back(uid) {
  const p = byUid[uid];
  await runQuery("INSERT INTO users (userId, username, displayname, password, points_balance) VALUES (?, ?, ?, 'x', ?)", [uid, p.username, p.name, away.get(uid) || 0]);
  away.delete(uid);
}
/** wallets (+ the accounts set aside) + the House + every held escrow hold: a Sit & Go's PAT is in the holds */
const total = async () => (await wallets()) + Array.from(away.values()).reduce((s, v) => s + v, 0) + (await house()) + (await held());
const book = async (where, args) => {
  try { return await getQuery(`SELECT * FROM casino_owed${where ? " WHERE " + where : ""} ORDER BY since, key`, args || []); }
  catch (e) { return []; }
};
const deck = (prefix) => { svc.S.hooks.deck = () => prefix.concat(E.makeShoe(1).filter((c) => !prefix.includes(c))); };
const QUADS3 = ["As", "Ad", "7c", "2d", "8h", "3s", "Ah", "Ac", "Kd", "Qs", "Jh"];    // hand 1: Ann (u1, the first seat) holds quad aces
const capture = async (fn) => {
  const lines = [], ce = console.error, cw = console.warn, cl = console.log;
  console.error = (...a) => lines.push(a.join(" "));
  console.warn = (...a) => lines.push(a.join(" "));
  console.log = (...a) => lines.push(a.join(" "));
  try { await fn(); } finally { console.error = ce; console.warn = cw; console.log = cl; }
  return lines;
};

async function fresh() {
  svc.stop();
  svc.S.hooks.deck = null;
  svc.S.hooks.crash = null;
  svc.S.rate.clear();
  for (const t of ["casino_tables", "casino_events", "casino_rounds", "casino_actions", "transactions", "reserve_claims", "casino_settings",
                   "escrow_holds", "escrow_moves", "escrow_meta", "admin_audit", "casino_owed", "account_merges"]) {
    await runQuery(`DELETE FROM ${t}`).catch(() => {});
  }
  await runQuery("DELETE FROM users");
  for (const p of P) await runQuery("INSERT INTO users (userId, username, displayname, password, points_balance) VALUES (?, ?, ?, 'x', 100000)", [p.uid, p.username, p.name]);
  await runQuery("INSERT INTO users (userId, username, displayname, password, class, points_balance) VALUES ('ad', 'ada', 'Ada', 'x', 'Admin', 100000)");
  away.clear();
  alerts.length = 0;
  await runQuery("DELETE FROM jackpot_rakes");
  await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, amount) VALUES ('seed', 'seed', 10000000)");
  funding.sync({});
  NOW += 3600e3;
  await svc.boot({ tick: false });
  await svc.setSetting("hm_enabled", "1", "test");
  await svc.setSetting("casino_sng", "everyone", "test");
  await svc.setSetting("sng_payouts", "65,35|65,35|50,30,20", "test");     // 2-3 players: two paid places
}
async function sng(who, args) {
  const r = await S(who, "new", args);
  assert.ok(r.ok, r.reply);
  return r.table;
}
async function fill(tid, players) { for (const p of players) { const r = await S(p, "join", [tid]); assert.ok(r.ok, `${p.name}: ${r.reply}`); } }
/** the hand in progress to its end: everyone all in (or calls) */
async function playHand(tid) {
  const T = svc.getTable(tid);
  for (let i = 0; i < 60 && T.eng.hand_active; i++) {
    const a = H.currentActor(T.eng);
    const verb = (T.eng.street_paid[a] || 0) + (T.eng.chips[a] || 0) > T.eng.current_bet ? "allin" : "call";
    await A(byUid[a], verb, [], tid);
  }
}
/** a 3-player sit & go (1k + 100) with Ann's quad aces dealt: Ann 1st (1,950), Cat 2nd (1,050: she starts bigger than Bob), Bob 3rd */
async function three(before) {
  const tid = await sng(ann, ["3", "1k"]);
  await fill(tid, [bob, cat]);
  const T = svc.getTable(tid);
  assert.equal(T.tourney.status, "running");
  Object.assign(T.eng.chips, { u1: 2500, u2: 1000, u3: 1200 });
  deck(QUADS3);
  if (before) await before(T);
  await later(16);
  assert.ok(T.eng.hand_active, "the hand is dealt");
  await playHand(tid);
  return { tid, T };
}

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, casino_banned INTEGER DEFAULT 0, level INTEGER DEFAULT 0, avatar TEXT, archived_at INTEGER)`);
  await runQuery(`CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL,
                  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, counterparty TEXT, note TEXT)`);
  await runQuery("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)");
  await runQuery("CREATE TABLE user_roles (userId TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (userId, role))");
  await runQuery("CREATE TABLE welcome_bonus (userId TEXT PRIMARY KEY, dup_of TEXT)");
  await funding.init();
  await ESC.init();
  await require(path.join(repo, "ledger")).ensure();
});
test.after(() => svc.stop());

test("1: 2nd place's account gone before the last hand - finished at once (1st paid, the House fee booked); the 2nd prize in a new TNY hold (via owed) on the owed book; never 'kept'; PAT conserved", async () => {
  await fresh();
  const t0 = await total();
  const { tid, T } = await three(async () => { await gone("u3"); });
  // the stall is gone: no settling state, no retry - finished in the same step as the last hand
  assert.equal(T.tourney.status, "finished", "finished at once");
  assert.equal(T.status, "closed");
  assert.equal(await bal("u1"), 100000 - 1100 + 1950, "1st paid");
  assert.equal(await bal("u2"), 100000 - 1100, "3rd: no prize");
  const fees = await getQuery("SELECT jackpotId, amount FROM jackpot_rakes WHERE spinId = ?", [`escrow:TNY-${tid}`]);
  assert.deepEqual(fees.map((r) => [r.jackpotId, r.amount]), [[`esc-tny:${tid}:finish-0`, 300]], "the House fee: 3 x 100, nothing else");
  const entry = await getQuery("SELECT * FROM escrow_holds WHERE ref = ? AND via = 'site'", [`TNY-${tid}`]);
  assert.equal(entry.length, 3);
  assert.ok(entry.every((h) => h.state === "spent" && h.done_key === `tny:${tid}:finish`), "every entry spent by the one settle");
  const owedHold = await getQuery("SELECT * FROM escrow_holds WHERE key = ?", [`tny:${tid}:finish:u3:hold`]);
  assert.equal(owedHold.length, 1);
  assert.deepEqual([owedHold[0].state, owedHold[0].via, owedHold[0].kind, owedHold[0].user_id, owedHold[0].amount, owedHold[0].txid],
                   ["held", "owed", "TNY", "u3", 1050, null], "a new held hold in the gone account's name - no wallet row");
  const mv = JSON.parse((await getQuery("SELECT result FROM escrow_moves WHERE key = ?", [`tny:${tid}:finish`]))[0].result);
  assert.deepEqual(mv.paid, [["u1", 1950]]);
  assert.deepEqual(mv.owed, [["u3", 1050, owedHold[0].id]]);
  assert.ok(!("fees" in mv) && !("kept" in mv), "the record keeps its shape (econflows never reads it as Pepe's kept escrow)");
  const rows = await book();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].key, rows[0].game, rows[0].holder, rows[0].kind, rows[0].held, rows[0].hid, rows[0].amount, rows[0].state, rows[0].uid, rows[0].type],
                   [`tny:${tid}:finish:u3`, "sng", tid, "prize", "escrow", owedHold[0].id, 1050, "owed", "u3", "sit & go prize"]);
  assert.equal(rows[0].what, "2nd place prize");
  assert.equal(await held(), 1050, "the owed prize is the only PAT still held");
  assert.equal(await total(), t0, "PAT conserved");
  // the supply's own count: the escrow holds row carries it (nothing at the tables - tournament chips are not PAT)
  assert.equal(await require(path.join(repo, "supply")).casinoHeld(), 0);
});

test("2: one payee merged into another account + one gone: the survivor is paid (no book row), the gone one owed", async () => {
  await fresh();
  const t0 = await total();
  const { tid, T } = await three(async () => {
    // Ann (the winner) merged into Dan: her balance moved, her row deleted, the merge recorded
    await runQuery("UPDATE users SET points_balance = points_balance + ? WHERE userId = 'u4'", [await bal("u1")]);
    await runQuery("INSERT INTO account_merges (old_id, new_id, merged_at, via) VALUES ('u1', 'u4', ?, 'test')", [NOW]);
    await runQuery("DELETE FROM users WHERE userId = 'u1'");
    await gone("u3");
  });
  assert.equal(T.tourney.status, "finished");
  assert.equal(await bal("u4"), 100000 + (100000 - 1100) + 1950, "the survivor got the merged winner's prize");
  const rows = await book();
  assert.deepEqual(rows.map((r) => [r.key, r.amount]), [[`tny:${tid}:finish:u3`, 1050]], "only the gone one is owed");
  assert.equal(await total(), t0);
});

test("3: heads-up, both accounts gone: the fee goes to the House, every prize is owed", async () => {
  await fresh();
  const t0 = await total();
  const tid = await sng(ann, ["2", "1k"]);
  await fill(tid, [bob]);
  const T = svc.getTable(tid);
  deck(QUADS3);
  await gone("u1");
  await gone("u2");
  await later(16);
  await playHand(tid);
  assert.equal(T.tourney.status, "finished");
  assert.deepEqual((await getQuery("SELECT amount FROM jackpot_rakes WHERE spinId = ?", [`escrow:TNY-${tid}`])).map((r) => r.amount), [200]);
  const rows = await book();
  assert.deepEqual(rows.map((r) => [r.uid, r.amount, r.held]).sort(), [["u1", 1300, "escrow"], ["u2", 700, "escrow"]]);
  const mv = JSON.parse((await getQuery("SELECT result FROM escrow_moves WHERE key = ?", [`tny:${tid}:finish`]))[0].result);
  assert.deepEqual(mv.paid, []);
  assert.equal(mv.owed.length, 2);
  assert.equal(await held(), 2000);
  assert.equal(await total(), t0);
});

test("4: the account is back - within the owed clock the book pays it once by its own key (tny:<t>:finish:<u>); more ticks and a restart pay nothing more", async () => {
  await fresh();
  const t0 = await total();
  const { tid, T } = await three(async () => { await gone("u3"); });
  assert.equal(T.tourney.status, "finished", "finished at once");
  const [row] = await book();
  await later(60);
  assert.equal((await book("state = 'owed'")).length, 1, "still owed while the account is gone");
  await back("u3");
  const before = await bal("u3");
  for (let i = 0; i < 11; i++) await later(60);       // the 10-minute clock
  assert.equal(await bal("u3"), before + 1050, "paid once");
  const mv = await getQuery("SELECT op, result FROM escrow_moves WHERE key = ?", [`tny:${tid}:finish:u3`]);
  assert.equal(mv.length, 1);
  assert.equal(mv[0].op, "refund");
  const h = (await getQuery("SELECT state, done_key FROM escrow_holds WHERE id = ?", [row.hid]))[0];
  assert.deepEqual([h.state, h.done_key], ["refunded", `tny:${tid}:finish:u3`]);
  const tx = (await getQuery("SELECT userId, type, points FROM transactions WHERE transactionId = ?", [JSON.parse(mv[0].result).txid]))[0];
  assert.deepEqual([tx.userId, tx.type, tx.points], ["u3", "sit & go prize", 1050], "the wallet row is the escrow refund's (linked by its txid)");
  assert.equal((await book())[0].state, "paid");
  for (let i = 0; i < 25; i++) await later(60);
  svc.stop();
  await svc.boot({ tick: false });
  await later(700);
  assert.equal(await bal("u3"), before + 1050, "nothing more");
  assert.equal(await held(), 0);
  assert.equal(await total(), t0);
});

test("5: the call-off and an admin's cancel with a gone entrant: every other entry refunded at once; the gone entry's hold stays held, owed under its refund key; back -> refunded by that key", async () => {
  await fresh();
  const t0 = await total();
  // the registration hour runs out
  const tid = await sng(ann, ["6", "1k"]);
  await fill(tid, [bob]);
  const T = svc.getTable(tid);
  const bobHold = T.tourney.entrants.find((x) => x.uid === "u2").hid;
  await gone("u2");
  await later(60 * 60 + 1);
  assert.equal(T.tourney.status, "cancelled", "called off at once");
  assert.equal(await bal("u1"), 100000, "Ann refunded in full");
  assert.equal((await getQuery("SELECT state FROM escrow_holds WHERE id = ?", [bobHold]))[0].state, "held", "Bob's entry hold stays held");
  let rows = await book();
  assert.deepEqual(rows.map((r) => [r.key, r.kind, r.held, r.hid, r.amount, r.type]), [[`tny:${tid}:u2:refund:1`, "refund", "escrow", bobHold, 1100, "sit & go refund"]]);
  assert.equal(rows[0].what, "entry refund (called off)");
  const ck = JSON.parse((await getQuery("SELECT result FROM escrow_moves WHERE key = ?", [`tny:${tid}:cancel`]))[0].result);
  assert.deepEqual(ck.owed, [["u2", 1100, bobHold]]);
  assert.equal(await total(), t0);
  // an admin's cancel of a running one, a gone entrant
  const t2 = await sng(cat, ["3", "1k"]);
  await fill(t2, [dan, P[4]]);
  await later(16);
  await gone("u5");
  const r = await S(ada, "cancel", [t2]);
  assert.ok(r.ok, r.reply);
  assert.match(r.reply, /cancelled — 2 entries refunded in full \(2,200 PAT\)\. 1 entry of an account that is gone kept owed \(\/admin\/casino\/owed\)/);
  assert.equal(svc.getTable(t2).tourney.status, "cancelled");
  assert.deepEqual([await bal("u3"), await bal("u4")], [100000, 100000]);
  rows = await book("holder = ?", [t2]);
  assert.deepEqual(rows.map((r2) => [r2.key, r2.type, r2.what]), [[`tny:${t2}:u5:refund:1`, "sit & go cancelled", "entry refund (cancelled)"]]);
  const audit = JSON.parse((await getQuery("SELECT detail FROM admin_audit WHERE action = 'casino_sng_cancel'"))[0].detail);
  assert.deepEqual(audit, { sng: t2, status: "running", entrants: 3, refunded: 2200, owed: 1 });
  assert.equal(await total(), t0);
  // both accounts back: each refunded by its own refund key - the record today's refund writes
  await back("u2");
  await back("u5");
  for (let i = 0; i < 11; i++) await later(60);
  assert.equal(await bal("u2"), 100000);
  assert.equal(await bal("u5"), 100000);
  for (const [t, u] of [[tid, "u2"], [t2, "u5"]]) {
    const rk = `tny:${t}:${u}:refund:1`;
    assert.equal((await getQuery("SELECT op FROM escrow_moves WHERE key = ?", [rk]))[0].op, "refund");
    assert.equal((await getQuery("SELECT done_key FROM escrow_holds WHERE ref = ? AND user_id = ?", [`TNY-${t}`, u]))[0].done_key, rk);
  }
  assert.equal(await held(), 0);
  assert.equal(await total(), t0);
});

test("6: restart - a sit & go left 'settling' with a gone payee finishes at boot under the new code; a crash inside the finish transaction rolls all of it back (no hold, no row, no prize)", async () => {
  await fresh();
  const t0 = await total();
  svc.S.hooks.crash = "sng:settle";                     // the site dies just before the payout (an old build's stalled state)
  const { tid } = await three(async () => { await gone("u3"); }).catch(() => ({ tid: [...svc.S.tables.values()].find((x) => x.tourney)?.id }));
  svc.S.hooks.crash = null;
  assert.equal((await getQuery("SELECT state FROM casino_tables WHERE id = ?", [tid])).map((r) => JSON.parse(r.state).tourney.status)[0], "settling");
  svc.stop();
  await svc.boot({ tick: false });
  assert.equal(svc.getTable(tid).tourney.status, "finished", "finished at the first boot");
  assert.equal(await bal("u1"), 100000 - 1100 + 1950);
  assert.equal((await book()).length, 1);
  assert.equal(await total(), t0);
  // a crash INSIDE the finish's transaction (after the owed hold and row were written): nothing of it stays
  await fresh();
  const t1 = await total();
  svc.S.hooks.crash = "sng:owe";
  const x = await three(async () => { await gone("u3"); });
  assert.equal(x.T.tourney.status, "settling", "the finish rolled back");
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM escrow_holds WHERE via = 'owed'"))[0].n, 0, "no owed hold");
  assert.equal((await book()).length, 0, "no book row");
  assert.equal(await bal("u1"), 100000 - 1100, "no prize");
  assert.equal(await held(), 3300, "every entry still held");
  assert.equal(await total(), t1);
  svc.S.hooks.crash = null;
  await later(61);
  assert.equal(x.T.tourney.status, "finished", "the next try settles");
  assert.equal(await bal("u1"), 100000 - 1100 + 1950);
  assert.equal((await book()).length, 1);
  assert.equal(await total(), t1);
});

test("7: logged once - 30 minutes of ticks after the finish: no 'the payout didn't go through', one owed line, one ops alert", async () => {
  await fresh();
  let tid;
  const lines = await capture(async () => {
    ({ tid } = await three(async () => { await gone("u3"); }));
    for (let i = 0; i < 30 * 4; i++) await later(15);
  });
  assert.equal(lines.filter((l) => /didn't go through/.test(l)).length, 0, lines.filter((l) => /didn't go through/.test(l)).slice(0, 2).join("\n"));
  const owedLines = lines.filter((l) => /\[casino\] owed: /.test(l));
  assert.equal(owedLines.length, 1, owedLines.join("\n"));
  assert.match(owedLines[0], new RegExp(`Sit & Go ${tid} 2nd place prize - 1,050 PAT to an account that is gone \\([0-9a-f]{8}\\)`));
  assert.doesNotMatch(owedLines[0], /\bu3\b/, "never the account id");
  const mine = alerts.filter((a) => a.source === "casino_owed");
  assert.equal(mine.length, 1);
  assert.doesNotMatch(JSON.stringify(mine[0]), /\bu3\b/);
  const [row] = await book();
  assert.ok(row.tries >= 3, "tried on its clock meanwhile (silently)");
});

test("8: deploy restart - a registration whose hour ran out with a gone entrant (1.99apr's call-off that never went through and never saved, or that 1.99apr's own restart handed a fresh hour) is called off at the first tick, never handed its hour back; with everyone present the restart keeps the hour it had at the last save, as before", async () => {
  await fresh();
  const t0 = await total();
  const tid = await sng(ann, ["6", "1k"]);
  await fill(tid, [bob]);                               // Bob's join is the table's last save
  const bobHold = svc.getTable(tid).tourney.entrants.find((x) => x.uid === "u2").hid;
  const t2 = await sng(P[4], ["6", "1k"]);
  await fill(t2, [P[5]]);
  const frankHold = svc.getTable(t2).tourney.entrants.find((x) => x.uid === "u6").hid;
  const ok = await sng(cat, ["6", "1k"]);                // everyone present: the control
  await fill(ok, [dan]);
  await gone("u2");
  await gone("u6");
  await later(50 * 60);                                 // 50 minutes in: all three still registering
  assert.equal(svc.getTable(tid).tourney.status, "registering");
  // 1.99apr: the call-off at the hour failed every minute (in memory only, nothing saved) - the saved state is the last join ...
  svc.stop();
  NOW += 2 * 3600e3;
  // ... and 1.99apr's own restart 10 minutes before the deploy rebased the stuck one's hour from that join: a fresh hour, saved
  const R = NOW - 10 * 60e3;
  await runQuery("UPDATE casino_tables SET state = json_set(state, '$.tourney.expires_at', ?, '$.updated', ?), updated = ? WHERE id = ?", [R + 3600e3, R, R, t2]);
  await svc.boot({ tick: false });
  await later(0.25);                                    // the first tick
  for (const [t, who, hold] of [[tid, "u1", bobHold], [t2, "u5", frankHold]]) {
    const T = svc.getTable(t);
    assert.equal(T.tourney.status, "cancelled", `${t}: called off at the first tick after the boot (spec 3.3, D5)`);
    assert.equal(T.status, "closed");
    assert.equal(await bal(who), 100000, "the creator refunded in full");
    const gu = who === "u1" ? "u2" : "u6";
    assert.deepEqual((await book("holder = ?", [t])).map((r) => [r.key, r.hid, r.amount, r.what]), [[`tny:${t}:${gu}:refund:1`, hold, 1100, "entry refund (called off)"]],
                     "the gone entry owed under its refund key");
  }
  const C = svc.getTable(ok);
  assert.equal(C.tourney.status, "registering", "everyone present: not called off");
  assert.equal(C.tourney.expires_at - NOW, 60 * 60e3 - 0.25e3, "the hour it had at its last save (Dan's join), as before");
  assert.equal(await total(), t0);
});
