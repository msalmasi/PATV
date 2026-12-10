// econflows.js — 1.99app econ flows: daily PAT flows, players ⇄ sources and between the vaults, per New York day.
//
// One handler, two routes:
//   POST /api/g/econ/flows      Pepe (bot token in body.password, or a resolved X-PATV-Key caller). members is ignored.
//   GET  /api/admin/econ/flows  the admin page (session; capability econ.telemetry_policy). 401 "Sign in first." / 403 "Admins only."
//   GET  /admin/economy/flows   the page itself (views/admin/economy-flows.ejs + public/js/admin-econflows.js): the admin area's
//                               gate, then econ.telemetry_policy ("Admins only." for Staff without it).
// Request: from / to (YYYY-MM-DD, New York days; to = today by default and clipped to today, from = to - 13; at most 92 days),
// parts (any of players / vaults / matrix / recon; default all), members (1 = the pads, gangs and markets one by one - GET only).
//
// The model (PAT never moves here - this only reads):
//   holders   the player side (wallets = transactions, stashes = stash_moves, escrow = escrow_holds, auto_escrow), the economy
//             vaults (the pools - rooms / profiles / gangs / markets grouped - the House = SUM(jackpot_rakes), the lotto pot),
//             and outside: mint, burn_out, pepe (Pepe-local: turf, cargo, bonds, the arena / showdown / trivia pots, kept escrow),
//             unknown. A flow is {day, holder, cp, cpKey, cat, name, amount}; + goes into the holder.
//   sources   every holder that isn't on the player side. Paid = source -> player side, Taken = player side -> source; staking
//             (stash <-> the capital vaults) and the Treasury (the waterfall's stakers' share, the vaults' protocol dividends /
//             Reserve top-ups) have their own columns; moves between player-side holders are "within players" (between players /
//             through escrow / stash deposits and withdrawals).
//   book      cutovers, rollbacks, imports (pool / escrow / stash / lotto) and policy rehearsals: shown in the vault tables, never
//             paid or taken; the player-side part comes off ΔP.
// Reconciliation per day: ΔP (the player side's change less its book) - S (the sources' net + staking + treasury) = R, the
// residual - null before every family's cutover (coverage). The site's in-flight queues at each NY midnight (claims a player was
// paid / charged for that no vault settled yet, route intents not routed, turf-inbox rows not applied, casino chips in play:
// parts claims / unrouted / inbox / casino_tables) explain R: unexplained_site = R + ΔF_site. Supply: the change over every site
// holder = mints - burns + pepe_out - pepe_in + unknown + book + R.
//
// Classification: econflows-rules.js (pure). Pool moves are read by leg; the two halves of a split transfer (":out" / ":in" /
// ":ovf", the House's "fed-" / "pol-" legs, a stash's "cap:<tid>:x", the lotto pot's "bot:<tid>:x") are paired by key - the
// partner may be outside the range (looked up by primary key); multi-leg moves pair pro rata; the net of a move goes to its
// key family's counterparty. Claims count at their settle legs (claim:<id>, rv-rvc-<id>:in|ovf), paired with claim:<id>:undo.
//
// Cache: econ_flow_days (one doc per closed day: aggregates + member keys; labels are added per response). A closed day (30 min
// after its NY midnight) is computed once per REV; today (and yesterday in the grace) is live, memoised 60 s. Up to 14 missing
// closed days are computed per request, the rest are `pending` for the background job (3 min after boot: the last 92 days, newest
// first, 7-day chunks, balances carried backwards; nightly at 00:30 New York: yesterday; never 03:40-04:20 UTC). Single-flight
// per day. A run whose next day is cached at this REV starts from that day's opening balances (no "balance now" read). A day older
// than 29 days keeps its cached in-flight values and recomputes from its cached turf-inbox inputs (flows, inbox keys) - their
// source rows are pruned at 30 days. The server reads through its own read-only connection (committed data only).
//
// Privacy: the answer carries category / holder keys, whitelisted flow names, counts and sums - never a userId, login, username,
// transactionId, counterparty, note, raw type, stash id or a raw room / gang key (members are hashed ids with labels).
// No query reads a userId. Logs print counts only.
"use strict";
const crypto = require("crypto");
const JF = require("./jackpotflows");
const R = require("./econflows-rules");

const TZ = JF.TZ;
const GRACE_MS = 30 * 60 * 1000;
const LIVE_MEMO_MS = 60 * 1000;
const SYNC_MAX = 14;
const KEEP_DAYS = 400;
const F_KEEP_DAYS = 29;
const MARGIN = 200;
const BONUS_PAD_MS = 10000;
const LINK_PAD_MS = 120000;
const BATCH = 400;
const FLOOR = { transactions: 0, jackpot_rakes: 0, bonus_winners: 0 };   // rowid floors (tools/econflows-backfill.js --audit)

// ── the query function: the server's read-only side connection, else dbUtils', or a caller's (the read-only CLI, tests) ──
// The site has ONE shared connection (dbUtils.js) and its reads never wait at the write gate: a statement here issued while another
// request's dbUtils.tx() sat between two statements (ledger.postIn's row written, the balance not yet) saw that transaction half
// done - a closed day's cached open / close off by it for good - and a long statement here held every other module's statements
// behind it. So the server (register() turns it on) reads through its own OPEN_READONLY connection to the same file, chatlogdb.js's
// pattern: in WAL each statement sees committed data only, and the shared connection is never held. The cache's writes stay on
// dbUtils. A connection that can't be opened falls back to dbUtils' (logged once).
// Closed like chatlogdb.js's - register() hooks closeRead() into the graceful stop (./shutdown, once), and an
// 'error' on the handle closes THAT handle before the next read opens a new one (it used to be dropped open: one leaked per error).
const ro = { on: false, p: null, warned: false, hooked: false };
function roConn() {
  if (!ro.p) {
    const p = ro.p = (async () => {
      const sqlite3 = require("sqlite3");
      const file = require("path").resolve("myapp.db");
      if (!require("fs").existsSync(file)) throw new Error("no database file");
      const db = await new Promise((resolve, reject) => {
        const d = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (e) => (e ? reject(e) : resolve(d)));
      });
      await require("./sqlitecfg").tune(db, { label: "econflows-read", wal: false });
      db.on("error", () => {
        if (ro.p === p) ro.p = null;
        try { db.close(() => {}); } catch (e) { /* closed already */ }
      });
      return db;
    })().catch((e) => {
      if (!ro.warned) { ro.warned = true; console.warn(`[econflows] no read-only connection (${e.message}) - reading through the shared one`); }
      const again = setTimeout(() => { if (ro.p === p) ro.p = null; }, 60000);       // tried again in a minute, not on every statement
      if (again.unref) again.unref();
      return null;
    });
  }
  return ro.p;
}
/** Close the read-only side connection (the shutdown hook; tests). A later read (ro.on) opens a new one. */
async function closeRead() {
  const p = ro.p;
  ro.p = null;
  if (!p) return;
  const db = await p.catch(() => null);
  if (db) await new Promise((r) => { try { db.close(() => r()); } catch (e) { r(); } });
}
const roAll = (db, sql, params) => require("./sqlitecfg").withBusyRetry(() => new Promise((resolve, reject) =>
  db.all(sql, params || [], (e, rows) => (e ? reject(e) : resolve(rows)))));
const defaultQ = async (sql, params) => {
  const db = ro.on ? await roConn() : null;
  return db ? roAll(db, sql, params) : require("./dbUtils").getQuery(sql, params);
};
const missingTable = (e) => /no such (table|column)/i.test(String(e && e.message));
async function all(q, sql, params = []) {
  try { return await q(sql, params); } catch (e) { if (missingTable(e)) return []; throw e; }
}
async function byKeys(q, table, col, keys, cols) {
  const out = [];
  const ks = [...new Set(keys)].filter((k) => k !== null && k !== undefined);
  for (let i = 0; i < ks.length; i += BATCH) {
    const part = ks.slice(i, i + BATCH);
    out.push(...await all(q, `SELECT ${cols} FROM ${table} WHERE ${col} IN (${part.map(() => "?").join(",")})`, part));
  }
  return out;
}
const J = (s, d = null) => { try { return s == null ? d : JSON.parse(s); } catch (e) { return d; } };
const int = (v) => Math.trunc(Number(v) || 0);

// ── rowid windows (transactions / jackpot_rakes / bonus_winners have no timestamp index - and none is added) ──
async function maxRowid(q, table) {
  const r = (await all(q, `SELECT MAX(rowid) AS m FROM ${table}`))[0];
  return r && r.m != null ? Number(r.m) : 0;
}
/** The first rowid whose timestamp is >= tsText, by bisection over [floor, max] (rowids assumed monotonic in time; ~22 probes). */
async function firstRowidAtOrAfter(q, table, tsText, floor = 0) {
  let lo = Math.max(0, floor || 0), hi = (await maxRowid(q, table)) + 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const r = (await all(q, `SELECT rowid AS id, timestamp AS ts FROM ${table} WHERE rowid >= ? ORDER BY rowid LIMIT 1`, [mid]))[0];
    if (!r) { hi = mid; continue; }
    if (String(r.ts) >= tsText) hi = mid; else lo = Number(r.id) + 1;
  }
  return lo;
}
let warn = (m) => console.warn(m);
/**
 * Rows of `table` (alias `alias`, + `join`) with timestamp in [startMs, endMs): the rowid window [a, b) found by bisection, read with
 * a margin m (200) each side. The guard: the outermost 200 rowids each side of what was read must hold no row in range (else the
 * rowids aren't monotonic here and rows may lie further out): widen m x4 (3 tries), then a full scan with a warning.
 * -> {rows, lo} (lo: the lowest rowid the "after" sums may start at).
 */
async function windowRows(q, table, alias, cols, startMs, endMs, join = "") {
  const t0 = JF.sqlTs(startMs), t1 = JF.sqlTs(endMs);
  const a = await firstRowidAtOrAfter(q, table, t0, FLOOR[table]);
  const b = await firstRowidAtOrAfter(q, table, t1, FLOOR[table]);
  for (let m = MARGIN, tries = 0; tries < 4; tries++, m *= 4) {
    const rows = await all(q, `SELECT ${alias}.rowid AS _rid, ${cols} FROM ${table} ${alias} ${join}
                               WHERE ${alias}.rowid >= ? AND ${alias}.rowid < ? AND ${alias}.timestamp >= ? AND ${alias}.timestamp < ?
                               ORDER BY ${alias}.rowid`, [a - m, b + m, t0, t1]);
    if (!rows.some((r) => r._rid < a - m + MARGIN || r._rid >= b + m - MARGIN)) return { rows, lo: Math.max(0, b - m) };
  }
  warn(`[econflows] ${table}: rowids are not monotonic around this range - full scan`);
  const rows = await all(q, `SELECT ${alias}.rowid AS _rid, ${cols} FROM ${table} ${alias} ${join}
                             WHERE ${alias}.timestamp >= ? AND ${alias}.timestamp < ? ORDER BY ${alias}.rowid`, [t0, t1]);
  return { rows, lo: 0 };
}

// ── days ──
function bucketer(days, end) {
  const bounds = days.map(JF.nyMidnight).concat([end]);
  const idx = (ms) => {
    if (!(ms >= bounds[0]) || !(ms < bounds[bounds.length - 1])) return -1;
    let lo = 0, hi = days.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (bounds[mid] <= ms) lo = mid; else hi = mid - 1; }
    return lo;
  };
  return { bounds, idx };
}
function addDays(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((Date.UTC(...b.split("-").map((x, i) => (i === 1 ? x - 1 : +x))) - Date.UTC(...a.split("-").map((x, i) => (i === 1 ? x - 1 : +x)))) / 86400000);

// ── per-day accumulators ──
const CP_OUT = { mint: "mint", burn: "burn_out", pepe: "pepe", unknown: "unknown" };
const CP_PLAYER = { players: "wallets", stashes: "stashes", escrow: "escrow" };
function newAcc() {
  return {
    rows: new Map(), members: new Map(), matrix: new Map(), src: new Map(), within: new Map(), byCat: new Map(),
    staking: { in: 0, out: 0, by: {} }, treasury: { in: 0, by: {} },
    W: 0, minted: 0, book: { wallets: 0, stashes: 0, escrow: 0, auto_escrow: 0 },
    unclassified: { n: 0, cr: 0, dr: 0 }, unmapped: { n: 0, amount: 0 },
    mints: 0, burns: 0, pepeIn: 0, pepeOut: 0, unknownNet: 0, bookNet: 0,
    net: new Map(),            // holder -> its pieces' net (for the balance checks / carry)
    memberNet: new Map(),      // raw pool key -> net
    roomCredits: 0,            // the room-payout rule: the wallet room-payout credits of the day
  };
}
function cat3(D, cat) {
  let c = D.byCat.get(cat);
  if (!c) D.byCat.set(cat, (c = [0, 0, 0]));
  return c;
}
function edge(D, from, to, amt) {
  if (!amt || from === to) return;
  const k = from + "\t" + to;
  D.matrix.set(k, (D.matrix.get(k) || 0) + amt);
}
/** Players view: a flow between a source and the player side. `a` = PAT INTO the source (+ taken, - paid). */
function srcPiece(D, src, a, cat, name, origin, n = 1) {
  if (!a) return;
  if (cat === "staking") {
    if (a < 0) D.staking.in += -a; else D.staking.out += a;
    const n = R.safeName(name) || "staking";
    D.staking.by[n] = (D.staking.by[n] || 0) - a;
  } else if (cat === "treasury") {
    D.treasury.in += -a;
    const n = R.safeName(name) || "treasury";
    D.treasury.by[n] = (D.treasury.by[n] || 0) - a;
  } else {
    const k = src + "\t" + cat;
    let s = D.src.get(k);
    if (!s) D.src.set(k, (s = [0, 0, 0]));
    if (a < 0) s[0] += -a; else s[1] += a;
    s[2] += n;
  }
  if (origin !== "wallet") cat3(D, cat)[2] += -a;
}
/**
 * One flow on a site holder. holder: a HOLDERS key (groups collapsed; `member` = the raw pool key); cp: players | stashes | escrow
 * | vault | mint | burn | pepe | unknown | book; cpKey: the other holder (vault / escrow) or "".
 */
function piece(D, holder, member, amount, cp, cpKey, cat, name, origin) {
  amount = int(amount);
  if (!amount) return;
  const nm = R.safeName(name);
  let rows = D.rows.get(holder);
  if (!rows) D.rows.set(holder, (rows = new Map()));
  const rk = [cp, cpKey || "", cat, nm].join("\t");
  let r = rows.get(rk);
  if (!r) rows.set(rk, (r = [cp, cpKey || "", cat, nm, 0, 0, 0]));
  if (amount > 0) r[4] += amount; else r[5] += -amount;
  r[6] += 1;
  D.net.set(holder, (D.net.get(holder) || 0) + amount);
  if (member && R.isGroup(holder)) {
    let ms = D.members.get(holder);
    if (!ms) D.members.set(holder, (ms = new Map()));
    let m = ms.get(member);
    if (!m) ms.set(member, (m = { in: 0, out: 0, n: 0 }));
    if (amount > 0) m.in += amount; else m.out += -amount;
    m.n += 1;
  }
  if (member) D.memberNet.set(member, (D.memberNet.get(member) || 0) + amount);
  const ps = R.PLAYER_SIDE.has(holder);
  // supply terms
  if (cp === "mint") D.mints += amount;
  else if (cp === "burn") D.burns += -amount;
  else if (cp === "pepe") { if (amount > 0) D.pepeOut += amount; else D.pepeIn += -amount; }
  else if (cp === "unknown") D.unknownNet += amount;
  else if (cp === "book") { D.bookNet += amount; if (ps) D.book[holder] += amount; }
  // the matrix: every movement once (vault <-> vault from its negative side; the player side's own records for wallets <-> escrow /
  // stashes; a player-side holder's vault rows are the vault's to draw)
  if (CP_OUT[cp]) edge(D, amount > 0 ? CP_OUT[cp] : holder, amount > 0 ? holder : CP_OUT[cp], Math.abs(amount));
  else if (cp === "vault") { if (!ps && amount < 0) edge(D, holder, cpKey || "unknown", -amount); }
  else if (CP_PLAYER[cp]) {
    const other = cp === "escrow" && cpKey ? cpKey : CP_PLAYER[cp];
    if (!ps || (holder !== "wallets" && other === "wallets")) edge(D, amount > 0 ? other : holder, amount > 0 ? holder : other, Math.abs(amount));
  }
  // the players view (a source's flow to / from the player side) and recon.by_cat
  if (!ps && CP_PLAYER[cp]) srcPiece(D, holder, amount, cat, name, origin);
  if (ps && holder !== "wallets" && cp !== "book") cat3(D, cat)[1] += amount;
}
/** A flow between the wallets and Pepe-local that no site holder records (an applied turf-inbox leg, the room-payout rule's late cargo). */
function pepeWalletFlow(D, intoPepe, cat, name, origin, n = 1) {
  if (!intoPepe) return;
  if (intoPepe > 0) { D.pepeIn += intoPepe; edge(D, "wallets", "pepe", intoPepe); }
  else { D.pepeOut += -intoPepe; edge(D, "pepe", "wallets", -intoPepe); }
  srcPiece(D, "pepe", intoPepe, cat, name, origin, n);
}

// ── pro-rata pairing ──
/** Split `total` (an integer) in proportion to `weights` (integers >= 0) - largest remainder, deterministic. */
function prorata(total, weights) {
  const W = weights.reduce((s, w) => s + w, 0);
  if (!W) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / W);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((s, x) => s + x, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((p, q) => q[0] - p[0] || p[1] - q[1]);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k][1]] += 1;
  return out;
}
/** Legs [{amount, ...}] that net to 0 -> pairs [[negLeg, posLeg, amount]]: each negative leg sends to the positive legs pro rata. */
function pairs(neg, pos) {
  const out = [];
  const pw = pos.map((l) => l.amount);
  let remaining = pw.slice();
  for (let i = 0; i < neg.length; i++) {
    const a = -neg[i].amount;
    const share = i === neg.length - 1 ? remaining.slice() : prorata(a, pw).map((x, j) => Math.min(x, remaining[j]));
    let got = share.reduce((s, x) => s + x, 0);
    // rounding drift: settle against whatever is left
    for (let j = 0; got < a && j < share.length; j++) { const add = Math.min(a - got, remaining[j] - share[j]); share[j] += add; got += add; }
    for (let j = 0; j < share.length; j++) {
      if (share[j] > 0) { out.push([neg[i], pos[j], share[j]]); remaining[j] -= share[j]; }
    }
  }
  return out;
}

// ── Pepe's own House adjusts <-> their bot_credit_log rows ──
/**
 * `rows` (bot:<uuid> House rows {ms, amount}) -> the bot_credit_log jackpot-adjust row each one is: in time order, each takes the log
 * row with the same amount within 2 s that is nearest in time and not taken yet (equal distances: the first in the log's order). The
 * log rows are bucketed by amount and sorted by time; the nearest untaken one each side is found by binary search and "next / previous
 * untaken" links (path-compressed) - O((n + m) log m), never every log row for every House row. -> Map row -> log row
 */
function pairBotLog(rows, log) {
  const buckets = new Map();
  log.forEach((x, i) => {
    const a = int(x.amount);
    let b = buckets.get(a);
    if (!b) buckets.set(a, (b = []));
    b.push({ x, ts: Number(x.ts), i });
  });
  for (const b of buckets.values()) {
    b.sort((p, q) => p.ts - q.ts || p.i - q.i);
    b.next = b.map((_, j) => j);           // -> the first untaken index >= j (b.length: none)
    b.prev = b.map((_, j) => j);           // -> the last untaken index <= j (-1: none)
  }
  const follow = (links, j, stop) => {
    let r = j;
    while (r !== stop && links[r] !== r) r = links[r];
    while (j !== stop && links[j] !== r) { const nx = links[j]; links[j] = r; j = nx; }
    return r;
  };
  const lowerBound = (b, t) => {
    let lo = 0, hi = b.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (b[mid].ts < t) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const hits = new Map();
  for (const r of [...rows].sort((a, c) => a.ms - c.ms)) {
    const b = buckets.get(r.amount);
    if (!b) continue;
    const p = lowerBound(b, r.ms);
    const ri = follow(b.next, p, b.length);
    const right = ri < b.length && b[ri].ts - r.ms <= 2000 ? ri : -1;
    const lq = p > 0 ? follow(b.prev, p - 1, -1) : -1;
    // the left side's nearest time may hold several untaken rows: the first of them in the log's order
    const left = lq >= 0 && r.ms - b[lq].ts <= 2000 ? follow(b.next, lowerBound(b, b[lq].ts), b.length) : -1;
    let k = -1;
    if (left >= 0 && right >= 0) {
      const dl = r.ms - b[left].ts, dr = b[right].ts - r.ms;
      k = dl < dr ? left : dr < dl ? right : b[left].i < b[right].i ? left : right;
    } else k = left >= 0 ? left : right;
    if (k < 0) continue;
    b.next[k] = k + 1;
    b.prev[k] = k - 1;
    hits.set(r, b[k].x);
  }
  return hits;
}

// ── coverage ──
/** -> {family: [[ts, on], ...]} sorted - each family's PAT came to the site at an "on" and went back to Pepe at an "off". Memoised 60 s
 *  per query function (they change only at a cutover or a rollback). */
const covMemo = { q: null, at: 0, ev: null };
async function coverageEvents(q) {
  const t = Date.now();
  if (covMemo.ev && covMemo.q === q && t - covMemo.at < 60000) return covMemo.ev;
  const ev = await readCoverage(q);
  Object.assign(covMemo, { q, at: t, ev });
  return ev;
}
async function readCoverage(q) {
  const ev = Object.fromEntries(R.FAMILIES.map((f) => [f, []]));
  const metaOf = async (table, key = "imported") => J(((await all(q, `SELECT value FROM ${table} WHERE key = ?`, [key]))[0] || {}).value);
  const fromMeta = async (fam, table) => {
    const imp = await metaOf(table);
    if (imp && Number(imp.at) > 0) ev[fam].push([Number(imp.at), true]);
    if (imp && imp.rolled_back && Number(imp.rolled_back.at) > 0) ev[fam].push([Number(imp.rolled_back.at), false]);
    for (const rb of (await metaOf(table, "rollbacks")) || []) if (rb && Number(rb.at) > 0) ev[fam].push([Number(rb.at), false]);
  };
  await fromMeta("pools", "pools_meta");
  await fromMeta("escrow", "escrow_meta");
  await fromMeta("stashes", "stash_meta");
  await fromMeta("gangs", "gangs_meta");
  await fromMeta("capital", "capital_meta");
  // every import / rollback move is keyed "import:..." / "rollback:..." (pools.js, gangs.js, capital/service.js - since the first
  // cutover): two ranges of the primary key, never a scan of pool_moves (no index on kind)
  for (const m of await all(q, `SELECT kind, flow, why, ts FROM pool_moves
                                 WHERE ((key >= 'import:' AND key < 'import;') OR (key >= 'rollback:' AND key < 'rollback;'))
                                   AND kind IN ('import', 'rollback')`)) {
    const flow = String(m.flow || ""), why = String(m.why || "");
    const fam = m.kind === "import"
      ? (flow === "gangs-cutover" ? "gangs" : flow === "capital-cutover" ? "capital" : flow === "cutover" ? "pools" : null)
      : (/^gangs back/.test(why) ? "gangs" : /^(capital|market pots) back/.test(why) ? "capital" : /^pools back/.test(why) ? "pools" : null);
    if (fam) ev[fam].push([Number(m.ts), m.kind === "import"]);
  }
  for (const m of await all(q, "SELECT op, ts FROM escrow_moves WHERE op IN ('import', 'rollback')")) ev.escrow.push([Number(m.ts), m.op === "import"]);
  for (const m of await all(q, "SELECT created FROM lotto_imports")) if (Number(m.created) > 0) ev.lotto.push([Number(m.created), true]);
  for (const f of R.FAMILIES) ev[f].sort((a, b) => a[0] - b[0] || (a[1] === b[1] ? 0 : a[1] ? -1 : 1));
  return ev;
}
/** A day is covered for a family when its PAT was on the site at the day's start and nothing switched during the day. The lotto
 *  is a family only once it was imported (before that its pot was a pool - the pools family covers it). */
function coverageOf(ev, dayStart, dayEnd) {
  const missing = [];
  for (const f of R.FAMILIES) {
    const list = ev[f] || [];
    if (f === "lotto" && !list.length) continue;
    let on = false, switched = false;
    for (const [t, v] of list) {
      if (t < dayStart) on = v;
      else if (t < dayEnd) switched = true;
    }
    if (!on || switched) missing.push(f);
  }
  return { full: missing.length === 0, missing };
}

// ── the compute ──
const SPLIT_RE = /^(.+):(in|out|ovf)$/;
const PAIR_FAMILY_RE = /^(fedgrant|fedloan|flrepay|donret|wf|tr|mo|xfer|fed)-/;
// the classify rules before a move's flow live in econflows-rules.js (exportContract hands them to Pepe): R.OVF_FLOW (pepe_roomvault
// TAG_OVF), R.BOOK, R.BURN, R.MINT_KEY_RE / R.MINT_FLOWS, R.CLAIM_RES, R.RT_*, R.UNTAGGED, R.CP_SIDE
const OVF_FLOW = R.OVF_FLOW;
const roomsRe = /^room payouts$|^room payout: (?!gang$)/;
const BAND_NAME = { p2p: "between players", escrow: "through escrow", stash: "stash deposits and withdrawals" };
/** A split half's group: "<base>:out" pairs with "<base>:in" / ":ovf" - and with Pepe's pad-vault credit "rv-<base>:in" / ":ovf"
 *  (pepe_roomvault._rv_credit keys its legs "rv-<key>", so a transfer into a pad is "<key>:out" + "rv-<key>:in"). */
const halfBase = (k) => SPLIT_RE.exec(k)[1].replace(/^rv-/, "");

/**
 * Compute the days of one contiguous span. -> {docs: Map day -> internal doc, carry: the balances at the span's start (for the
 * next, older span)}. opts: {q, carry (balances at the span's end - skips the "balance now" reads), collect ({types, unmapped}: the
 * CLI's debug lists: wallet types no rule matched, unmapped flows), stats ({nowReads, order}), keepInbox (Map day -> a cached doc's
 * _inbox {perFlow: [[flow, amount, n]], keys}: that day's turf-inbox flows and inbox keys, used instead of the pruned rows)}.
 */
async function computeSpan(days, opts = {}) {
  const q = opts.q || defaultQ;
  const stats = opts.stats || {};
  if (stats.order) stats.order.push(days[0]);
  const start = JF.nyMidnight(days[0]);
  const end = JF.nyMidnight(JF.nextDay(days[days.length - 1]));
  const { bounds, idx } = bucketer(days, end);
  const n = days.length;
  const A = days.map(() => newAcc());
  const deferred = days.map(() => ({ p1Rooms: [], p1Gang: [], p2GangOut: [], p2RoomIn: [] }));
  const collect = opts.collect || null;
  const dayOf = (ms) => idx(ms);

  // ── 1. reads ──
  const wal = await windowRows(q, "transactions", "t", "t.transactionId AS id, t.type AS type, t.points AS points, t.timestamp AS ts", start, end);
  const bon = await windowRows(q, "bonus_winners", "b", "b.transactionId AS id, b.type AS type", start - BONUS_PAD_MS, end + BONUS_PAD_MS);
  const house = await windowRows(q, "jackpot_rakes", "j",
                                 "j.jackpotId AS jid, j.spinId AS spinId, j.amount AS amount, j.timestamp AS ts, w.spinId AS wsid, w.result AS wres",
                                 start - JF.LOOKBACK_MS, end, "LEFT JOIN wheel_spins w ON w.spinId = j.spinId");
  // the pool legs by TIME (the pool_moves_ts index, then each move's legs by their primary key), never by the pools table's keys: a
  // disbanded gang's treasury row is deleted (gangs.js disband: DELETE FROM pools ... AND balance = 0), and every leg it ever had
  // must still count when an old day is computed again (the backfill, a REV bump)
  const legs = await all(q, `SELECT l.move_key AS key, l.i AS i, l.pool AS pool, l.amount AS amount, l.ts AS ts,
                                    m.kind AS kind, m.flow AS flow, m.why AS why, m.via AS via
                               FROM pool_moves m JOIN pool_move_legs l ON l.move_key = m.key
                              WHERE m.ts >= ? AND m.ts < ?`, [start, end]);
  legs.sort((a, b) => a.ts - b.ts || String(a.key).localeCompare(String(b.key)) || a.i - b.i);
  const stashMoves = await all(q, "SELECT key, kind, amount, txid, via, ts, result FROM stash_moves WHERE ts >= ? AND ts < ?", [start - LINK_PAD_MS, end + LINK_PAD_MS]);
  const holds = await all(q, "SELECT id, key, ref, kind, amount, state, created, done_at, done_key, txid, via FROM escrow_holds");
  const escMoves = await all(q, "SELECT key, op, ref, ts, result FROM escrow_moves WHERE ts >= ? AND ts < ?", [start - LINK_PAD_MS, end + LINK_PAD_MS]);
  const escImports = await all(q, "SELECT key, ts FROM escrow_moves WHERE op = 'import' ORDER BY ts");
  const lottoRows = await all(q, "SELECT moveId, amount, created FROM lotto_pot WHERE created >= ? AND created < ?", [start, end]);
  const inbox = await all(q, "SELECT key, flow, amount, created, applied_at FROM turf_inbox WHERE created < ? AND (applied_at IS NULL OR applied_at >= ?)", [end, start]);
  const autoRows = await all(q, "SELECT amount, state, earned_at, done_at FROM auto_escrow WHERE earned_at < ? AND (done_at IS NULL OR done_at >= ?)", [end, start]);

  // ── 2. wallet rows ──
  const bonusType = new Map();
  for (const b of bon.rows) bonusType.set(b.id, b.type);
  const holdTx = new Set(holds.map((h) => h.txid).filter(Boolean));
  const escTx = new Set();
  for (const m of escMoves) {
    const r = J(m.result, {});
    if (m.op === "settle") for (const p of (r && r.paid) || []) if (p && p.txid) escTx.add(p.txid);
    if (m.op === "refund" && r && r.txid) escTx.add(r.txid);
  }
  const stashTx = new Set(stashMoves.map((s) => s.txid).filter(Boolean));
  for (const w of wal.rows) {
    const pts = int(w.points);
    if (!pts) continue;
    const d = dayOf(JF.tsMs(w.ts));
    if (d < 0) continue;
    const D = A[d];
    const bt = bonusType.get(w.id);
    const type = bt != null ? bt : w.type;
    const link = holdTx.has(w.id) || escTx.has(w.id) ? "escrow" : stashTx.has(w.id) ? "stash" : null;
    const c = R.walletClass(type, pts, { link, bonus: bt != null });
    D.W += pts;
    if (c.side === "vault") {
      piece(D, "wallets", null, pts, "vault", "", c.cat, "", "wallet");
      cat3(D, c.cat)[0] += pts;
      if (pts > 0 && R.isRoomPayoutType(type)) D.roomCredits += pts;
    } else if (c.side === "within") {
      const cp = c.band === "stash" ? "stashes" : c.band === "escrow" ? "escrow" : "players";
      piece(D, "wallets", null, pts, cp, "", c.cat, BAND_NAME[c.band] || "", "wallet");
      cat3(D, c.cat)[0] += pts;
      const k = c.cat + "\t" + c.band;
      let x = D.within.get(k);
      if (!x) D.within.set(k, (x = [0, 0, 0]));
      if (pts > 0) x[0] += pts; else x[1] += -pts;
      x[2] += 1;
    } else if (c.side === "mint") {
      piece(D, "wallets", null, pts, "mint", "", c.cat, "", "wallet");
      srcPiece(D, "mint", -pts, c.cat, "", "wallet");
      if (pts > 0) D.minted += pts;
    } else if (c.side === "pepe") {
      piece(D, "wallets", null, pts, "pepe", "", c.cat, "", "wallet");
      srcPiece(D, "pepe", -pts, c.cat, "", "wallet");
    } else if (c.side === "exclude") {
      piece(D, "wallets", null, pts, "book", "", c.cat, "", "wallet");
    } else {
      piece(D, "wallets", null, pts, "unknown", "", c.cat, c.label || "", "wallet");
      cat3(D, c.cat)[0] += pts;
      D.unclassified.n += 1;
      if (pts > 0) D.unclassified.cr += pts; else D.unclassified.dr += -pts;
      if (collect && collect.types) collect.types.set(type, (collect.types.get(type) || 0) + 1);
    }
  }

  // ── 3. the legs: groups ──
  // a leg: {src: pool|house|stash|lotto, pool (raw key), holder, member, amount, ms, d, key, flow, why, via, kind, ...}
  const groups = new Map();    // group id -> {id, fam?, legs: []}
  const addTo = (gid, leg) => {
    let g = groups.get(gid);
    if (!g) groups.set(gid, (g = { id: gid, legs: [] }));
    g.legs.push(leg);
  };
  const poolLeg = (l) => {
    const holder = R.holderOfPool(l.pool);
    return { src: "pool", pool: l.pool, holder, member: l.pool, amount: int(l.amount), ms: Number(l.ts),
             d: dayOf(Number(l.ts)), key: String(l.key), flow: l.flow, why: l.why, via: l.via, kind: l.kind };
  };
  // pool legs
  for (const l of legs) {
    const L = poolLeg(l);
    if (L.d < 0 || !L.amount) continue;
    const k = L.key;
    let gid = k;
    if (k.startsWith("cap:")) gid = k;                                                  // capital: the move key (House legs join it)
    else if (R.CLAIM_RES[0].test(k)) gid = "claim:" + /^claim:([^:]+)/.exec(k)[1];
    else if (R.CLAIM_RES[1].test(k) || R.RT_PAD_RE.test(k) || /^act-.+:out$/.test(k)) gid = k.replace(/:(in|ovf|out)$/, "");
    else if (SPLIT_RE.test(k)) gid = "half:" + halfBase(k);
    addTo(gid, L);
  }
  // House rows (the lookback rows only tell a stake from a reseed - never counted)
  const staked = new Set();
  const whyOf = await JF.moveWhys([...new Set(house.rows.filter((r) => r.spinId === "capital:vaults").map((r) => JF.legacyMk(r.jid))
                                                .filter((mk) => mk && !JF.isQueueMk(mk)))], q);
  const houseStandalone = [];
  const botRows = [];
  for (const r of house.rows) {
    const ms = JF.tsMs(r.ts);
    const c = JF.classify(r, staked, { split: true, whyOf });
    if (!(ms >= start)) continue;
    const d = dayOf(ms);
    const amount = int(r.amount);
    if (d < 0 || !amount) continue;
    const jid = String(r.jid || ""), sid = r.spinId == null ? null : String(r.spinId);
    const L = { src: "house", pool: "jackpot", holder: "house", member: null, amount, ms, d, key: jid, spinId: sid, c, wsid: r.wsid };
    const capMk = JF.legacyMk(jid);
    if (sid && sid.startsWith("capital:") && capMk) addTo(capMk, Object.assign(L, { flow: sid.split(":")[1] || "", why: sid.split(":").slice(2).join(":") || (whyOf.get(capMk) || null) }));
    else if (sid && sid.startsWith("policy:") && jid.startsWith("pol-")) {
      const base = jid.slice(4);
      addTo(SPLIT_RE.test(base) ? "half:" + halfBase(base) : "pol:" + base, Object.assign(L, { flow: sid.slice(7) }));
    } else if (sid && sid.startsWith("fed:") && jid.startsWith("fed-")) {
      const base = jid.slice(4);
      if (R.MINT_KEY_RE.test(base)) houseStandalone.push(Object.assign(L, { mint: true, flow: sid.slice(4) }));
      else addTo(SPLIT_RE.test(base) ? "half:" + halfBase(base) : "fed:" + base, Object.assign(L, { flow: sid.slice(4) }));
    } else if (sid && sid.startsWith("bot:gang:") && jid.startsWith("gm-")) addTo("g:" + jid.slice(3), Object.assign(L, { flow: sid.slice(9) }));
    else { houseStandalone.push(L); if (sid && /^bot:/.test(sid) && !/^bot:(route|gang):/.test(sid)) botRows.push(L); }
  }
  // stash moves (deposits / withdrawals are the player side's own; vault legs pair with their vault half)
  const stashPieces = [];
  for (const s of stashMoves) {
    const ms = Number(s.ts);
    const d = dayOf(ms);
    const amount = int(s.amount);
    if (d < 0 || !amount || s.kind === "refused") continue;
    const res = J(s.result, {}) || {};
    if (s.kind === "deposit" || s.kind === "withdraw") { stashPieces.push({ d, amount, kind: s.kind }); continue; }
    const k = String(s.key);
    const L = { src: "stash", pool: "stash", holder: "stashes", member: null, amount, ms, d, key: k, flow: null, why: s.via, kind: s.kind,
                toWallet: !!res.to_wallet };
    const cm = /^cap:(.+):(in|out)$/.exec(k);
    if (cm) addTo("cap:vt:" + cm[1], L);
    else if (SPLIT_RE.test(k)) addTo("half:" + halfBase(k), L);
    else addTo("stash:" + k, L);
  }
  // the lotto pot (the lotto service's rows)
  const lottoStandalone = [];
  for (const r of lottoRows) {
    const ms = Number(r.created);
    const d = dayOf(ms);
    const amount = int(r.amount);
    if (d < 0 || !amount) continue;
    const id = String(r.moveId || "");
    const L = { src: "lotto", pool: "lotto", holder: "lotto", member: null, amount, ms, d, key: id };
    const bm = /^bot:(.+):(in|out)$/.exec(id);
    if (bm && !/^esc-/.test(bm[1])) addTo("half:" + bm[1], L); else lottoStandalone.push(L);
  }

  // ── 4. lookups ──
  const claimIds = new Set();
  for (const [gid, g] of groups) {
    let m = /^claim:(.+)$/.exec(gid);
    if (m) claimIds.add(m[1]);
    m = /^rv-rvc-(.+)$/.exec(gid);
    if (m) claimIds.add(m[1]);
  }
  const claims = new Map();
  for (const c of await byKeys(q, "reserve_claims", "claimId", [...claimIds], "claimId, flow, type, amount, created")) claims.set(String(c.claimId), c);
  // likeness returns: the sibling deposits name where a return went (only the label of the return's legs - the siblings' own settle
  // legs book the PAT). likeness.returnToSource writes them in the return's transaction, so they share its `created` (to the
  // second): one bounded read per run of returns through reserve_claims_queue (queued, created), the types matched here - never a
  // scan of reserve_claims by type (it has no index on type)
  const lkReturns = [...claims.values()].filter((c) => c.flow === "lkpay:return");
  const lkSiblings = new Map();
  if (lkReturns.length) {
    const at = [...new Set(lkReturns.map((c) => JF.tsMs(c.created)).filter((t) => Number.isFinite(t)))].sort((a, b) => a - b);
    const wins = [];
    for (const t of at) {
      const w = wins[wins.length - 1];
      if (w && t - 2000 <= w[1]) w[1] = t + 3000; else wins.push([t - 2000, t + 3000]);
    }
    const sib = [];
    for (const [a, b] of wins) {
      sib.push(...await all(q, `SELECT flow, type, amount FROM reserve_claims WHERE queued IN (0, 1, 2, 9) AND created >= ? AND created < ?
                                   AND (flow IN ('lkret', 'fortknox:lkret') OR flow LIKE 'room:lkret:%')`, [JF.sqlTs(a), JF.sqlTs(b)]));
    }
    for (const c of lkReturns) {
      const t = String(c.type || ""), pre = t + " -> ";
      if (!lkSiblings.has(t)) lkSiblings.set(t, sib.filter((s) => String(s.type || "").startsWith(pre)));
    }
  }
  const gangOps = new Map();
  const gkeys = [...groups.keys()].filter((g) => g.startsWith("g:")).map((g) => g.slice(2));
  for (const r of await byKeys(q, "gang_ops", "key", gkeys, "key, op")) gangOps.set(String(r.key), r.op);
  const spends = new Map();
  const skeys = [...groups.keys()].filter((g) => g.startsWith("spend:")).map((g) => g.slice(6));
  for (const L of houseStandalone) if (/^spend:/.test(String(L.key)) && /^fund:/.test(String(L.spinId || ""))) skeys.push(String(L.key).slice(6));
  for (const r of await byKeys(q, "incentive_spends", "key", skeys, "key, dest_kind")) spends.set(String(r.key), r.dest_kind);
  // partners of halves whose other half is outside the range
  const halfGroups = [...groups.values()].filter((g) => g.id.startsWith("half:") && g.legs.reduce((s, l) => s + l.amount, 0) !== 0);
  const partner = new Map();    // base -> [holder, ...] found outside the range
  if (halfGroups.length) {
    const bases = halfGroups.map((g) => g.id.slice(5));
    const cand = (b) => [b + ":in", b + ":out", b + ":ovf", "rv-" + b + ":in", "rv-" + b + ":ovf"];
    const seenKeys = new Set();
    for (const g of halfGroups) for (const l of g.legs) seenKeys.add(l.src + "|" + l.key);
    const note = (base, holder) => { const p = partner.get(base) || []; p.push(holder); partner.set(base, p); };
    const pk = bases.flatMap(cand);
    for (const r of await byKeys(q, "pool_move_legs", "move_key", pk, "move_key, pool")) {
      if (seenKeys.has("pool|" + r.move_key)) continue;
      note(halfBase(r.move_key), R.holderOfPool(r.pool));
    }
    for (const r of await byKeys(q, "jackpot_rakes", "jackpotId", bases.flatMap((b) => cand(b).flatMap((k) => ["pol-" + k, "fed-" + k])), "jackpotId")) {
      if (seenKeys.has("house|" + r.jackpotId)) continue;
      note(halfBase(String(r.jackpotId).slice(4)), "house");
    }
    for (const r of await byKeys(q, "stash_moves", "key", pk, "key")) {
      if (seenKeys.has("stash|" + r.key)) continue;
      note(halfBase(r.key), "stashes");
    }
    for (const r of await byKeys(q, "lotto_pot", "moveId", pk.map((k) => "bot:" + k), "moveId")) {
      if (seenKeys.has("lotto|" + r.moveId)) continue;
      note(halfBase(String(r.moveId).slice(4)), "lotto");
    }
  }
  // Pepe's own House adjustments (bot:<uuid>): each takes the bot_credit_log jackpot-adjust row with the same amount within 2 s (the
  // nearest one not taken yet - one log row per House row). Its source names the row; a source that is a flow paid to / taken from
  // players ("heist buy-ins" / "heist loot", "<x> refunds", ...) makes it a players row (below)
  const botName = new Map();
  let botHit = new Map();
  if (botRows.length) {
    let lo = Infinity, hi = -Infinity;
    for (const r of botRows) { if (r.ms < lo) lo = r.ms; if (r.ms > hi) hi = r.ms; }
    const log = await all(q, "SELECT ts, amount, source, ref FROM bot_credit_log WHERE endpoint = 'jackpot-adjust' AND ts >= ? AND ts <= ?", [lo - 2000, hi + 2000]);
    botHit = pairBotLog(botRows, log);
    for (const [r, hit] of botHit) {
      const src = /^[a-z]+([ _-][a-z]+){0,3}$/.test(String(hit.source || "")) ? String(hit.source).replace(/[_-]/g, " ") : null;
      if (src) botName.set(r, "pepe adjust: " + src);
    }
  }
  // Pepe's weekly waterfall from before the site ran it (policy/apply.js): pepe_vaults._vault_leg paid the House's share of each
  // "wf-<eid>-house-<x>" transfer as his own jackpot-adjust (bot:<uuid>, logged "waterfall stakers" / "waterfall fed" /
  // "waterfall incentives"), whose other half is the stash's / the Reserve's / the incentive pool's keyed "wf-…:in" leg. That adjust
  // is the transfer's ":out" half (the site's own is "pol-wf-…:out"): found by its ref "vl:<key>:out", else (an older bot's
  // "ja-<uuid>" ref) the one open half of that kind with the same amount within 10 s. Left alone it is House -> Pepe-local and the
  // stash's half unknown -> stashes: a residual of the House's stakers' share on each payout day Pepe ran
  const WF_HALF = { "waterfall stakers": "-house-stk-", "waterfall fed": "-house-fed", "waterfall incentives": "-house-inc" };
  const wfOpen = (gid, L) => {
    const g = groups.get(gid);
    return g && g.legs.length === 1 && g.legs[0].src !== "house" && g.legs[0].amount === -L.amount ? g : null;
  };
  for (const [L, hit] of [...botHit].sort((a, b) => a[0].ms - b[0].ms)) {
    const src = String(hit.source || "");
    if (!Object.prototype.hasOwnProperty.call(WF_HALF, src) || !(L.amount < 0)) continue;
    const m = /^vl:(wf-.+):out$/.exec(String(hit.ref || ""));
    let g = m ? wfOpen("half:" + m[1], L) : null;
    if (!g && !m) {
      let best = null;
      for (const [gid, c] of groups) {
        if (!gid.startsWith("half:wf-") || !gid.includes(WF_HALF[src]) || !wfOpen(gid, L)) continue;
        const dt = Math.abs(c.legs[0].ms - L.ms);
        // span edge: a pair straddling a NY midnight pairs only when both its halves are in the computed span (a retired shape: not live)
        if (dt <= 10000 && (!best || dt < best[0])) best = [dt, c];
      }
      g = best && best[1];
    }
    if (!g) continue;
    g.legs.unshift(Object.assign(L, { flow: src, c: Object.assign({}, L.c, { kind: "treasury", name: "treasury: " + src }) }));
    houseStandalone.splice(houseStandalone.indexOf(L), 1);
  }
  // the turf inbox's legs Pepe applied himself (pepe_poolstore._ps_inbox_apply -> _route_apply keyed by the inbox key): what he moved
  // on to a vault inside one (a turf spill: _vault_feed -> the Reserve as a keyed site move "rt-<inbox key>-<i>-<n>", the House as a
  // jackpot-adjust with that ref) is Pepe-local -> the vault - the whole inbox leg was already the players' PAT going to Pepe-local
  const inboxCands = (k) => {
    const m = R.RT_KEY_RE.exec(String(k || ""));
    if (!m) return [];
    return R.RT_INBOX_CANDS.map((re) => { const c = re.exec(m[1]); return c ? c[1] : ""; }).filter((x) => x && x !== m[1]);
  };
  const RT_GROUP_RE = R.RT_GROUP_RE;
  const rtKeys = [...groups.keys()].filter((gid) => RT_GROUP_RE.test(gid));
  for (const h of botHit.values()) if (/^rt-/.test(String(h.ref || ""))) rtKeys.push(String(h.ref));
  const inboxSet = new Set();
  if (rtKeys.length) for (const r of await byKeys(q, "turf_inbox", "key", rtKeys.flatMap(inboxCands), "key")) inboxSet.add(String(r.key));
  // an older day's inbox keys come from its cached doc (the inbox rows are pruned 30 days after they were applied)
  const keepInbox = new Map();
  for (const [day, v] of opts.keepInbox || []) {
    const d = days.indexOf(day);
    if (d < 0 || !v || !Array.isArray(v.perFlow) || !Array.isArray(v.keys)) continue;
    keepInbox.set(d, v);
    for (const key of v.keys) inboxSet.add(String(key));
  }
  const inboxKeyOf = (k) => inboxCands(k).find((x) => inboxSet.has(x));
  const inboxSub = (k) => inboxKeyOf(k) !== undefined;
  // per day, cached with the doc for the recompute of an older day - the INPUTS, never what today's rules made of them, so a
  // later REV classifies them again: the inbox legs' flows (perFlow: [flow, amount, n] per flow and sign) and EVERY inbox key the day's keyed
  // route legs (rt- / rv-rt-, on each leg's day) and Pepe's House adjusts (their refs) resolve to, whether or not a rule asked today
  const inboxUsed = days.map(() => ({ keys: new Set(), perFlow: new Map() }));
  for (const [gid, g] of groups) {
    if (!RT_GROUP_RE.test(gid)) continue;
    const c = inboxKeyOf(gid);
    if (c !== undefined) for (const l of g.legs) if (l.d >= 0 && l.d < n) inboxUsed[l.d].keys.add(c);
  }
  for (const [L, h] of botHit) {
    const c = inboxKeyOf(h.ref);
    if (c !== undefined && L.d >= 0 && L.d < n) inboxUsed[L.d].keys.add(c);
  }
  for (const [d, v] of keepInbox) for (const key of v.keys) inboxUsed[d].keys.add(String(key));
  // An older bot's UNKEYED routed charge (before Pepe 1.99apq: pepe_routes._route_apply -> _vault_adjust(dest, amt), no why): its
  // House leg's jackpot-adjust source is "pepe" - the default, the same name as a Pepe-local adjust - but the same route's other
  // legs, written in the same loop, name the flow: the pad's credit (pepe_roomvault._rv_credit "rv-<pad>-<seq>:in") and the
  // Reserve's rest ("pv-<hex>"), via "pepe". Such a House CREDIT takes the nearest untaken sibling leg within 1 s of its log row
  // whose flow the site books as the players' (R.houseAdjustSide) and is booked under that flow (a Camfrog table's
  // blackjack_losses routed to the House and the pad). No sibling -> Pepe-local, as before. A sibling is only a key-family route's
  // leg (R.flowCat cp "keyfam": the casino tables' blackjack_losses / holdem_rake, the shape the older bot left unsourced) - never a
  // paid command's leg beside a Pepe-local "pepe" credit - and never a leg whose own route already named its House leg (a 1.99apq
  // route: a House adjust whose source is the leg's flow, within 1 s of it)
  const routeSib = new Map();     // House row -> the sibling's flow
  {
    const olds = [...botHit].filter(([L, h]) => String(h.source || "") === "pepe" && L.amount > 0 && !inboxSub(h.ref))
      .sort((a, b) => Number(a[1].ts) - Number(b[1].ts));
    if (olds.length) {
      const named = [...botHit.values()].filter((h) => String(h.source || "") !== "pepe").map((h) => [String(h.source || ""), Number(h.ts)]);
      const sibs = legs.filter((l) => l.via === "pepe" && Number(l.amount) > 0 && /^(rv-.+:in|pv-[0-9a-f]+)$/.test(String(l.key))
                                      && R.houseAdjustSide(String(l.flow || "")) === "players"
                                      && R.flowCat(String(l.flow || "")).cp === "keyfam"
                                      && !named.some(([s, t]) => s === String(l.flow) && Math.abs(t - Number(l.ts)) <= 1000));
      const taken = new Set();
      for (const [L, h] of olds) {
        let best = -1, bd = Infinity;
        sibs.forEach((s, i) => {
          if (taken.has(i)) return;
          const dt = Math.abs(Number(s.ts) - Number(h.ts));
          // span edge: a pair straddling a NY midnight pairs only when both its sides are in the computed span (a retired shape: not live)
          if (dt <= 1000 && dt < bd) { best = i; bd = dt; }
        });
        if (best >= 0) { taken.add(best); routeSib.set(L, String(sibs[best].flow)); }
      }
    }
  }

  // ── 5. classify ──
  const P = (L, amount, cp, cpKey, cat, name, origin) => piece(A[L.d], L.holder, L.member, amount, cp, cpKey, cat, name, origin);
  const unmapped = (L, g) => {
    const D = A[L.d];
    D.unmapped.n += 1;
    D.unmapped.amount += g.legs.filter((x) => x.d === L.d).reduce((s, x) => s + Math.abs(x.amount), 0);
    if (collect && collect.unmapped) {
      const f = String(L.flow == null ? "" : L.flow);
      const shown = /^(incentives|fortknox|room|lkhold|lkpay|flash|mint):/.test(f) ? f.split(":")[0] + ":*" : /^room:|^gang:/.test(f) ? "(pad/gang key)" : f;
      collect.unmapped.set(shown, (collect.unmapped.get(shown) || 0) + 1);
    }
  };
  /** Pair a group's legs: net 0 -> vault pairs; else the net's side carries |net| pro rata to `ext` ([cp, cpKey]) and the rest pairs.
   *  `ext` null -> the net goes to the partner found outside the range, else unknown. */
  const settleGroup = (g, ext, cat, name, opts2 = {}) => {
    const ls = g.legs.filter((l) => l.amount);
    const net = ls.reduce((s, l) => s + l.amount, 0);
    let neg = ls.filter((l) => l.amount < 0).map((l) => ({ l, amount: l.amount }));
    let pos = ls.filter((l) => l.amount > 0).map((l) => ({ l, amount: l.amount }));
    if (net !== 0) {
      const side = net > 0 ? pos : neg;
      const ext2 = ext || (opts2.partner ? ["vault", opts2.partner] : ["unknown", ""]);
      const shares = prorata(Math.abs(net), side.map((x) => Math.abs(x.amount)));
      side.forEach((x, i) => {
        if (!shares[i]) return;
        P(x.l, Math.sign(x.amount) * shares[i], ext2[0], ext2[1], cat, name);
        x.amount -= Math.sign(x.amount) * shares[i];
      });
      neg = neg.filter((x) => x.amount); pos = pos.filter((x) => x.amount);
    }
    for (const [a, b, amt] of pairs(neg, pos)) {
      const cpA = R.PLAYER_SIDE.has(b.l.holder) ? (b.l.holder === "wallets" ? "players" : b.l.holder) : "vault";
      const cpB = R.PLAYER_SIDE.has(a.l.holder) ? (a.l.holder === "wallets" ? "players" : a.l.holder) : "vault";
      P(a.l, -amt, cpA, cpA === "vault" ? b.l.holder : "", cat, name);
      P(b.l, amt, cpB, cpB === "vault" ? a.l.holder : "", cat, name);
    }
  };
  const byFlow = (g, L) => {
    const f = R.flowCat(L.flow);
    switch (R.cpSide(f.cp)) {          // the cp -> side table Pepe's outbox class reads too (R.CP_SIDE)
      case "players": return settleGroup(g, ["players", ""], f.cat, L.flow);
      case "pepe": return settleGroup(g, ["pepe", ""], f.cat, L.flow);
      case "escrow": return settleGroup(g, ["escrow", "escrow"], f.cat, L.flow);
      case "mint": return settleGroup(g, ["mint", ""], f.cat, L.flow);
      case "book": return settleGroup(g, ["book", ""], "ops", L.flow);
      case "vault": return settleGroup(g, null, f.cat, L.flow, { partner: partnerOf(g) });
      case "deferred": return deferRule(g, f, L);
      default: break;
    }
    // unmapped: Pepe's untagged moves (from before he named them) on the casino vault / Fort Knox are heist buy-ins (+) and loot
    // (-), on the Reserve a turf spill; anything else is unknown and counted
    const f0 = L.flow == null ? "" : String(L.flow);
    if (!f0 && L.via === "pepe") {
      const net = g.legs.reduce((s, l) => s + l.amount, 0);
      if (R.UNTAGGED.pairs && net === 0 && g.legs.length > 1) return settleGroup(g, null, "heists", "untagged pepe move");
      const side = Object.prototype.hasOwnProperty.call(R.UNTAGGED.pools, L.pool) ? R.UNTAGGED.pools[L.pool] : null;
      if (side) return settleGroup(g, [side, ""], "heists", "untagged pepe move");
    }
    unmapped(L, g);
    return settleGroup(g, null, "other", "other", { partner: partnerOf(g) });
  };
  const partnerOf = (g) => {
    if (!g.id.startsWith("half:")) return null;
    const p = partner.get(g.id.slice(5));
    return p && p.length ? p[0] : null;
  };
  // the room-payout, gang-upkeep and Room Wars rules wait for the whole day (the wallet credits, the gang legs). Only one-sided
  // moves wait: a move with legs both ways pairs its own legs first (a turf tick's incentive leg -> the gang) and its net is
  // Pepe-local (the room-payout rule's: the players)
  const deferRule = (g, f, L) => {
    const ls = g.legs.filter((l) => l.amount);
    if (!ls.every((l) => Math.sign(l.amount) === Math.sign(ls[0].amount))) {
      return settleGroup(g, f.cp === "p1" ? ["players", ""] : ["pepe", ""], f.cat, L.flow);
    }
    for (const l of g.legs) {
      const fl = String(l.flow || "");
      const D = deferred[l.d];
      if (l.holder === "rooms" && l.amount < 0 && roomsRe.test(fl)) D.p1Rooms.push(l);
      else if (l.holder === "gangs" && l.amount > 0 && (fl === "room payout: gang" || fl === "turf")) D.p1Gang.push(l);
      else if (l.holder === "gangs" && l.amount < 0 && fl === "turf") D.p2GangOut.push(l);
      else if (l.holder === "rooms" && l.amount > 0 && fl === "room_upkeep") D.p2RoomIn.push(l);
      else P(l, l.amount, "pepe", "", f.cat, fl || "turf");
    }
  };

  for (const g of groups.values()) {
    // a pad credit's cap excess (Pepe's "rv-<key>:ovf" to Fort Knox: pepe_roomvault._rv_credit tags every one "room vault overflow",
    // whoever credits the pad) never names its group: the credit's own leg does
    const L = g.legs.find((l) => l.src === "pool" && l.flow !== OVF_FLOW) || g.legs.find((l) => l.src === "pool") || g.legs[0];
    const k = L.src === "pool" ? L.key : g.id;
    const kind = L.kind;
    // ...and alone (the pad was full: no ":in"), its key family does: Room Wars' pad credits ("rv-<tx>:<i>:ovf", pepe_roomwars
    // _rw_tx_run) are Pepe-local (the Room Wars rule); any other lone one (the pools replay's "room_credit", a rehearsal) is
    // counted unmapped below
    if (L.src === "pool" && L.flow === OVF_FLOW && R.OVF_LONE_RE.test(k) && !partnerOf(g)) {
      settleGroup(g, ["pepe", ""], "heists", OVF_FLOW);
      continue;
    }
    // book: cutovers, rollbacks, imports, rehearsals
    if (L.src === "pool" && (R.BOOK.kinds.includes(kind) || R.BOOK.flowNames.includes(L.flow) || R.BOOK.keys.some((re) => re.test(k)))) {
      for (const l of g.legs) P(l, l.amount, "book", "", "ops", kind === "rollback" ? "rollback" : kind === "import" || /^import:/.test(k) ? "import" : "cutover");
      continue;
    }
    if (L.src === "pool" && (R.BURN.kinds.includes(kind) || R.BURN.keys.some((re) => re.test(k))) && g.legs.every((l) => l.pool === R.BURN.pool && l.amount < 0)) {
      for (const l of g.legs) P(l, l.amount, "burn", "", "policy", "burn");
      continue;
    }
    if (L.src === "pool" && (R.MINT_KEY_RE.test(k) || R.MINT_FLOWS.has(String(L.flow || "")))) {
      settleGroup(g, ["mint", ""], "policy", L.flow || "fed-mint");
      continue;
    }
    // claims: counted at their settle legs, classified by the claim row
    let m = /^claim:(.+)$/.exec(g.id) || /^rv-rvc-(.+)$/.exec(g.id);
    if (m) { classifyClaim(g, m[1]); continue; }
    if (RT_GROUP_RE.test(g.id)) {
      const fc = R.flowCat(L.flow);
      if (!fc.known) unmapped(L, g);
      // inside an applied turf-inbox leg (a spill to a vault): Pepe-local -> the vault; any other keyed route leg: the players'
      if (inboxSub(g.id)) settleGroup(g, ["pepe", ""], fc.known ? fc.cat : "heists", L.flow);
      else settleGroup(g, ["players", ""], fc.cat, L.flow);
      continue;
    }
    if (/^charge:/.test(k)) { settleGroup(g, ["players", ""], R.flowCat(L.flow).cat, L.flow); if (!R.flowCat(L.flow).known) unmapped(L, g); continue; }
    if (/^fund:/.test(k)) { settleGroup(g, ["players", ""], R.flowCat(L.flow).cat, L.flow); if (!R.flowCat(L.flow).known) unmapped(L, g); continue; }
    if (/^spend:/.test(k)) {
      const dk = spends.get(k.slice(6));
      const pepeSide = dk === "none" && R.cpSide(R.flowCat(L.flow).cp) !== "players";
      settleGroup(g, dk === "pad" || dk === "launchpad" ? ["vault", "rooms"] : pepeSide ? ["pepe", ""] : ["players", ""], R.flowCat(L.flow).cat, L.flow);
      if (!R.flowCat(L.flow).known) unmapped(L, g);
      continue;
    }
    if (/^escrow-fee:/.test(k)) { settleGroup(g, ["escrow", "escrow"], R.flowCat(L.flow).cat, "escrow fees"); continue; }
    if (/^escrow-grant:/.test(k)) { settleGroup(g, ["players", ""], R.flowCat(L.flow).cat, "escrow payouts"); continue; }
    if (g.id.startsWith("g:")) { classifyGang(g, gangOps.get(g.id.slice(2)), L); continue; }
    if (g.id.startsWith("cap:")) { classifyCapital(g, L); continue; }
    if (/^acctdel-/.test(k)) { settleGroup(g, ["players", ""], "account", "account_deleted"); continue; }
    if (/^act-/.test(g.id)) { settleGroup(g, ["players", ""], "chat_bonus", "activity_rewards"); continue; }
    if (/^aex-/.test(k)) { settleGroup(g, ["escrow", "auto_escrow"], "chat_bonus", "auto_escrow_expired"); continue; }
    if (/^donret-.+-w$/.test(k)) { settleGroup(g, ["players", ""], "donations_comps", L.flow); continue; }
    if (/^hm:(fee|unfee):/.test(k)) { settleGroup(g, ["players", ""], "store_p2p", L.flow); continue; }
    if (/^hm:pawn:/.test(k)) { settleGroup(g, ["players", ""], "heists", L.flow); continue; }
    if (/^(chalhold|chalrel):/.test(k)) { settleGroup(g, null, "room_payouts", L.flow); continue; }
    // the two halves of a transfer (incl. the House's fed- / pol- legs, stash and lotto halves), the policy key families
    if (g.id.startsWith("half:") || g.id.startsWith("pol:") || g.id.startsWith("fed:") || PAIR_FAMILY_RE.test(k)) {
      const net = g.legs.reduce((s, l) => s + l.amount, 0);
      const fc = R.flowCat(L.flow);
      const famCat = /^(wf-|pol:wf-|half:wf-)/.test(g.id) || /^wf-/.test(k) || fc.cat === "treasury" ? "treasury"
        : fc.known ? fc.cat : PAIR_FAMILY_RE.test(k) || g.id.startsWith("fed:") ? "policy" : null;
      const nm = L.src === "house" ? (L.c && L.c.name) || L.flow : L.flow;
      if (net === 0) { settleGroup(g, null, famCat || "other", nm); continue; }
      const pt = partnerOf(g);
      if (pt) { settleGroup(g, null, famCat || fc.cat, nm, { partner: pt }); continue; }
      if (famCat && (PAIR_FAMILY_RE.test(k) || g.id.startsWith("pol:") || g.id.startsWith("fed:") || fc.cp === "vault")) {
        settleGroup(g, ["unknown", ""], famCat, "unpaired half");
        continue;
      }
      // a lone half that isn't one: its flow decides (a Pepe move keyed "<x>:in" with no other half)
    }
    if (L.src === "stash") { settleGroup(g, null, "other", "unpaired half"); continue; }
    if (L.src === "lotto") { settleGroup(g, ["unknown", ""], "policy", "unpaired half"); continue; }
    byFlow(g, L);
  }

  function classifyClaim(g, id) {
    const L = g.legs.find((l) => l.src === "pool") || g.legs[0];
    const undo = g.legs.filter((l) => /:undo$/.test(l.key));
    const main = g.legs.filter((l) => !/:undo$/.test(l.key));
    const sum = (ls) => ls.reduce((s, l) => s + l.amount, 0);
    if (undo.length && main.length && sum(undo) + sum(main) === 0) return;   // a claim and its undo: dropped
    const row = claims.get(id);
    if (!row) {
      const fc = R.flowCat(L.flow);
      if (!fc.known) unmapped(L, g);
      for (const l of g.legs) P(l, l.amount, "unknown", "", fc.cat, L.flow);
      return;
    }
    const cc = R.claimClass(row);
    if (cc.known === false) unmapped(Object.assign({}, L, { flow: row.flow }), g);
    const name = R.baseFlow(row.flow);
    for (const l of g.legs) {
      const a = l.amount;
      if (cc.cls === "players") P(l, a, "players", "", cc.cat, name);
      else if (cc.cls === "escrow") P(l, a, "escrow", "escrow", cc.cat, name);
      else if (cc.cls === "mint") P(l, a, "mint", "", cc.cat, name);
      else if (cc.cls === "house") P(l, a, "vault", "house", cc.cat, cc.cat === "wheel" ? "wheel reseeds" : row.flow === "house_adjust" ? "house_adjust" : "policy");
      else if (cc.cls === "lkreturn") {
        if (row.flow === "lkpay:return") {
          const sib = (lkSiblings.get(String(row.type || "")) || []).map((s) => [R.holderOfPool(R.lkretPool(s.flow) || ""), Math.abs(int(s.amount))]);
          const ws = sib.length ? sib : [["unknown", 1]];
          const shares = prorata(Math.abs(a), ws.map((x) => x[1]));
          ws.forEach(([h], i) => shares[i] && P(l, Math.sign(a) * shares[i], h === "unknown" ? "unknown" : "vault", h === "unknown" ? "" : h, "likeness", "lkpay:return"));
        } else P(l, a, "vault", "likeness", "likeness", "lkret");
      }
    }
  }
  function classifyGang(g, op, L) {
    const k = g.id.slice(2);
    const fl = String(L.flow || "");
    if (op === "deposit" || op === "create") return settleGroup(g, ["players", ""], "heists", op === "create" ? "gang_create" : "gang deposits");
    if (op === "withdraw" || op === "disband") return settleGroup(g, ["players", ""], "heists", fl || "gang_withdraw_cut");
    if (op === "spend") return settleGroup(g, null, "heists", fl);
    // Pepe's Room Wars moves are keyed gc-rw-<leg> (credits) / gd-rw-<leg> (debits) (pepe_gangstore._gs_move_once), and two of them
    // are the pads' business, so the room-payout and gang-upkeep rules see them before the Room Wars rule: the recipe's gang slice
    // (flow "room payout: gang") pairs with the pads' room payouts, a one-sided debit with flow "turf" (the Room Wars upkeep) with
    // the pad's room_upkeep. The rest of Room Wars (bonds, convoys, rehearsals) is Pepe-local (the Room Wars rule)
    const oneSided = g.legs.every((l) => Math.sign(l.amount) === Math.sign(g.legs[0].amount));
    if (fl === "room payout: gang" || (/^gd-rw-/.test(k) && fl === "turf" && oneSided)) return deferRule(g, { cat: "heists", cp: "p23" }, L);
    if (/^g[dc]-rw-/.test(k)) {
      if (g.legs.reduce((s, l) => s + l.amount, 0) === 0) return settleGroup(g, null, "heists", "room wars");
      return settleGroup(g, ["pepe", ""], "heists", "room wars");
    }
    if (g.legs.length > 1 && g.legs.reduce((s, l) => s + l.amount, 0) === 0) return settleGroup(g, null, "heists", fl);
    const f = R.flowCat(fl);
    if (f.cp === "p1" || f.cp === "p23" || fl === "turf" || fl === "room payout: gang") return deferRule(g, { cat: "heists", cp: "p23" }, L);
    if (f.cp === "in" || f.cp === "out" || f.cp === "keyfam") return settleGroup(g, ["players", ""], f.cat, fl);
    if (!f.known) unmapped(L, g);
    return settleGroup(g, ["pepe", ""], f.known ? f.cat : "heists", fl);
  }
  function classifyCapital(g, L) {
    const mk = g.id;
    if (/^cap:vt:/.test(mk)) {
      // a vaults transfer: its why names it (a protocol dividend / a Reserve top-up is the Treasury's)
      const pl = g.legs.find((l) => l.src === "pool");
      const hl = g.legs.find((l) => l.src === "house");
      const sl = g.legs.find((l) => l.src === "stash");
      const why = (pl && pl.why) || (hl && hl.why) || (sl && sl.why) || null;
      let vk = why ? JF.vaultsKind(why) : null;
      if (!vk && hl) vk = JF.legacyVaultsKind({ amount: hl.amount, jid: hl.key }, whyOf);
      if (!vk) vk = /^cap:vt:div-/.test(mk) ? { kind: "treasury", name: "treasury: protocol dividend" } : { kind: "staking", name: "vault rebalances" };
      return settleGroup(g, null, vk.kind, vk.name);
    }
    const fc = R.flowCat(L.flow);
    const cat = /^cap:(rloan|rpay|insure):/.test(mk) ? "loans" : /^cap:(mseed|buy|sell|resolve|resettle):/.test(mk) ? "markets" : fc.known ? fc.cat : "other";
    if (/^cap:(mseed|insure):/.test(mk)) return settleGroup(g, null, cat, L.flow);
    return settleGroup(g, ["players", ""], cat, L.flow);
  }

  // House rows that stand alone
  for (const L of houseStandalone) {
    const sid = L.spinId, jid = L.key, a = L.amount, c = L.c;
    const nm = c.kind === "site" ? c.name : null;
    if (L.mint) { P(L, a, "mint", "", "policy", L.flow); continue; }
    if (L.wsid) {
      if (c.name === "wheel reseeds") P(L, a, "vault", "reserve", "wheel", "wheel reseeds");
      else P(L, a, "players", "", "wheel", c.name);
      continue;
    }
    if (sid === null || /^bj:/.test(sid)) { P(L, a, "players", "", "casino_tables", nm || "web blackjack"); continue; }
    if (/^(cbj|chm):/.test(sid)) { P(L, a, "players", "", "casino_tables", "casino tables"); continue; }
    if (/^crl:/.test(sid)) { P(L, a, "players", "", "roulette", "roulette"); continue; }
    if (/^lotto:/.test(sid)) { P(L, a, "players", "", "lotto", nm); continue; }
    if (/^fund:/.test(sid)) {
      const f = sid.slice(5).split(":")[0];
      if (!R.flowCat(f).known) unmapped(Object.assign({}, L, { flow: f }), { legs: [L] });
      const dk = /^spend:/.test(String(jid)) ? spends.get(String(jid).slice(6)) : null;
      P(L, a, dk === "none" && R.cpSide(R.flowCat(f).cp) !== "players" ? "pepe" : "players", "", R.flowCat(f).cat, "funded: " + f);
      continue;
    }
    if (/^shop-order:/.test(sid)) { P(L, a, "players", "", "store_p2p", "store boosts"); continue; }
    if (/^admin:/.test(sid)) { P(L, a, "vault", "reserve", "policy", "admin (website)"); continue; }
    if (/^escrow:/.test(sid)) { P(L, a, "escrow", "escrow", R.escrowCat(sid.slice(7)), "escrow fees"); continue; }
    if (/^escrow-grant:/.test(sid)) { P(L, a, "players", "", R.escrowCat(sid.slice(13)), "escrow payouts"); continue; }
    if (/^acctdel:/.test(sid)) { P(L, a, "players", "", "account", "account_deleted"); continue; }
    if (/^autoescrow:/.test(sid)) { P(L, a, "escrow", "auto_escrow", "chat_bonus", "auto escrow"); continue; }
    if (/^bot:route:/.test(sid)) {
      const f = sid.slice(10);
      if (/^gr-/.test(jid)) P(L, a, "vault", "gangs", "heists", f);
      else if (/^hm:(un)?fee:/.test(jid)) P(L, a, "players", "", "store_p2p", f);
      else {
        if (!R.flowCat(f).known) unmapped(Object.assign({}, L, { flow: f }), { legs: [L] });
        P(L, a, "players", "", R.flowCat(f).cat, f);
      }
      continue;
    }
    if (/^bot:gang:/.test(sid)) { P(L, a, "pepe", "", "heists", sid.slice(9)); continue; }
    if (/^bot:/.test(sid)) {
      // Pepe's own House adjust: Pepe-local <-> the House, unless its logged source is a flow the site books a single leg of as the
      // players' (R.houseAdjustSide: cp in / out / keyfam / claim - "heist buy-ins" into the House / "heist loot" out of it,
      // "<x> refunds", a won Camfrog hand's "blackjack_payout" draw, and since Pepe 1.99apq EVERY routed charge's House leg, under its
      // flow: a Camfrog table's blackjack_losses / holdem_rake, a paid command routed to the House) - then the players' (their
      // wallet rows are on the vault side). A flow of PAT Pepe already held (fight_rake, dust, turf spill, a kept shout-out) stays
      // Pepe-local, as does an older bot's "pepe". Inside an applied turf-inbox leg (its ref) it stays Pepe-local: the inbox leg
      // already took the players' PAT to Pepe-local
      const hit = botHit.get(L);
      const srcFlow = hit ? String(hit.source || "") : "";
      const fc = hit ? R.flowCat(srcFlow) : null;
      const players = !!hit && R.houseAdjustSide(srcFlow) === "players";
      if (players && !inboxSub(hit.ref)) { P(L, a, "players", "", fc.cat, srcFlow); continue; }
      if (routeSib.has(L)) { const sf = routeSib.get(L); P(L, a, "players", "", R.flowCat(sf).cat, sf); continue; }
      P(L, a, "pepe", "", fc && fc.known ? fc.cat : "other", botName.get(L) || "pepe adjust");
      continue;
    }
    if (/^policy:/.test(sid)) { P(L, a, "unknown", "", "treasury", "unpaired half"); continue; }
    if (/^capital:/.test(sid)) { P(L, a, "players", "", "markets", c.name); continue; }
    if (/^fed:/.test(sid)) { P(L, a, "unknown", "", "policy", "unpaired half"); continue; }
    P(L, a, "unknown", "", "other", "other");
  }
  // the lotto pot's own rows
  for (const L of lottoStandalone) {
    const id = L.key, a = L.amount;
    if (/^import:/.test(id)) P(L, a, "book", "", "ops", "import");
    else if (/:pot$/.test(id)) P(L, a, "players", "", "lotto", "lotto pot");
    // a purchase voided with its draw (lotto/service.js voidCopy): the pot share goes back to the buyer with the "lotto-refund" wallet
    // credit (the House share leaves by <key>:house:refund, spinId lotto:T<d>, already the players')
    else if (/:pot:refund$/.test(id)) P(L, a, "players", "", "lotto", "lotto refunds");
    else if (/^lotto:T\d+:jp$/.test(id)) P(L, a, "players", "", "lotto", "lotto jackpot");
    // a jackpot share whose winner's credit was refused (the account is gone): lotto/service.js returns it to the pot, keyed
    // "<spin>:win:<uid>:lotto-jackpot:return" - the jackpot's draw above paid it out, so it comes back from the players' side
    else if (/^lotto:T\d+:win:.+:return$/.test(id)) P(L, a, "players", "", "lotto", "lotto jackpot");
    else if (/^bot:esc-/.test(id)) P(L, a, "escrow", "escrow", "lotto", "escrow fees");
    else if (/^bot:/.test(id)) P(L, a, "pepe", "", "lotto", "pepe adjust");
    else P(L, a, "unknown", "", "lotto", "other");
  }
  // stash deposits / withdrawals; a closed stash's credit passes through to its owner's wallet
  for (const s of stashPieces) piece(A[s.d], "stashes", null, s.amount, "players", "", "staking_stash", s.kind === "deposit" ? "stash deposits" : "stash withdrawals");
  for (const g of groups.values()) for (const l of g.legs) {
    if (l.src === "stash" && l.toWallet && l.amount > 0) piece(A[l.d], "stashes", null, -l.amount, "players", "", "staking_stash", "closed-stash credit");
  }
  // the stash import (balances written without moves) is book
  const stashImp = J(((await all(q, "SELECT value FROM stash_meta WHERE key = 'imported'"))[0] || {}).value);
  const stashImpAt = stashImp && Number(stashImp.at) > 0 ? Number(stashImp.at) : null;
  if (stashImpAt !== null && dayOf(stashImpAt) >= 0) piece(A[dayOf(stashImpAt)], "stashes", null, int(stashImp.total), "book", "", "ops", "import");

  // escrow holds: in when they start (an imported one from its import), out when they end (refunded / paid / fees / kept / returned)
  const importTs = new Map(escImports.map((m) => [String(m.key), Number(m.ts)]));
  const importList = escImports.map((m) => Number(m.ts));
  const holdStart = (h) => {
    if (h.via !== "import") return Number(h.created);
    const km = /^(import:.+):[^:]+$/.exec(String(h.key || ""));
    if (km && importTs.has(km[1])) return importTs.get(km[1]);
    // a re-imported id moved its old row aside (key NULL): the last import before it ended
    const endAt = h.done_at != null ? Number(h.done_at) : Infinity;
    let t = null;
    for (const x of importList) if (x <= endAt) t = x;
    return t !== null ? t : Number(h.created);
  };
  const settleRows = new Map();
  const doneKeys = [...new Set(holds.filter((h) => h.state === "spent" && h.done_at != null && dayOf(Number(h.done_at)) >= 0).map((h) => h.done_key))];
  for (const r of await byKeys(q, "escrow_moves", "key", doneKeys, "key, op, ref, ts, result")) settleRows.set(String(r.key), r);
  const settles = new Map();     // done_key -> {d, held, ref, kind}
  const escBal = (b) => holds.reduce((s, h) => s + (holdStart(h) < b && (h.done_at == null || Number(h.done_at) >= b) ? int(h.amount) : 0), 0);
  for (const h of holds) {
    const amt = int(h.amount);
    const cat = R.escrowCat(h.kind || h.ref);
    const st = holdStart(h);
    const ds = dayOf(st);
    if (ds >= 0) piece(A[ds], "escrow", null, amt, h.via === "import" ? "book" : "players", "", cat, h.via === "import" ? "escrow imports" : "escrow holds");
    if (h.done_at == null) continue;
    const de = dayOf(Number(h.done_at));
    if (de < 0) continue;
    if (h.state === "refunded") piece(A[de], "escrow", null, -amt, "players", "", cat, "escrow refunds");
    else if (h.state === "returned") piece(A[de], "escrow", null, -amt, "book", "", cat, "escrow returned");
    else if (h.state === "spent") {
      const s = settles.get(h.done_key) || { d: de, held: 0, ref: h.ref, kind: h.kind };
      s.held += amt;
      settles.set(h.done_key, s);
    } else piece(A[de], "escrow", null, -amt, "unknown", "", cat, "other");
  }
  // the fees the vault side saw per settle key (when the settle's own record is missing)
  const feesSeen = new Map();
  for (const g of groups.values()) for (const l of g.legs) {
    const m2 = /^escrow-fee:(.+)$/.exec(l.key);
    if (m2) { const f = feesSeen.get(m2[1]) || []; f.push([l.holder, l.amount]); feesSeen.set(m2[1], f); }
  }
  for (const L of houseStandalone) {
    const m2 = /^esc-(.+)-\d+$/.exec(L.key);
    if (m2) { const f = feesSeen.get(m2[1]) || []; f.push(["house", L.amount]); feesSeen.set(m2[1], f); }
  }
  for (const [key, s] of settles) {
    const D = A[s.d];
    const row = settleRows.get(String(key));
    const res = row ? J(row.result, {}) || {} : null;
    const cat = R.escrowCat((row && row.ref) || s.ref || s.kind);
    let fees = [];
    let paid, kept;
    if (res && Array.isArray(res.fees)) {
      fees = res.fees.map((f) => [R.holderOfPool(String(f[0]) === "casino" ? "jackpot" : String(f[0])), int(f[1])]);
      paid = (res.paid || []).reduce((t, p) => t + int(p.amount), 0);
      kept = int(res.kept);
    } else {
      fees = feesSeen.get(String(key)) || [];
      paid = s.held - fees.reduce((t, f) => t + f[1], 0);
      kept = 0;
    }
    const out = paid + kept + fees.reduce((t, f) => t + f[1], 0);
    if (out !== s.held) paid += s.held - out;                     // whatever the record doesn't explain went back to the wallets
    piece(D, "escrow", null, -paid, "players", "", cat, "escrow payouts");
    for (const [h, a] of fees) piece(D, "escrow", null, -a, "vault", h, cat, "escrow fees");
    if (kept) {
      piece(D, "escrow", null, -kept, "pepe", "", cat, "escrow kept");
      srcPiece(D, "pepe", kept, cat, "escrow kept", "escrow");
    }
  }
  // auto-account escrow (rows: earned -> held -> claimed / expired)
  for (const r of autoRows) {
    const amt = int(r.amount);
    const ds = dayOf(Number(r.earned_at));
    if (ds >= 0) piece(A[ds], "auto_escrow", null, amt, "vault", "incentives", "chat_bonus", "auto escrow");
    if (r.done_at == null) continue;
    const de = dayOf(Number(r.done_at));
    if (de < 0) continue;
    if (r.state === "expired") piece(A[de], "auto_escrow", null, -amt, "vault", "incentives", "chat_bonus", "auto escrow");
    else piece(A[de], "auto_escrow", null, -amt, "players", "", "chat_bonus", "auto escrow");
  }
  // turf inbox: an applied leg is the players' PAT going to Pepe-local (when he applied it); an older day takes its cached flows,
  // classified now (the flow name is a routing key: it stays in the server's cache, never in an answer)
  const inboxFlow = (d, flow, amount, k = 1) => {
    pepeWalletFlow(A[d], amount, R.flowCat(flow).cat, "turf inbox", "inbox", k);
    const fk = flow + "\t" + Math.sign(amount);
    const f = inboxUsed[d].perFlow.get(fk) || [flow, 0, 0];
    f[1] += amount; f[2] += k;
    inboxUsed[d].perFlow.set(fk, f);
  };
  for (const r of inbox) {
    if (r.applied_at == null) continue;
    const d = dayOf(Number(r.applied_at));
    if (d < 0 || keepInbox.has(d) || !int(r.amount)) continue;
    inboxFlow(d, r.flow == null ? "" : String(r.flow), int(r.amount));
  }
  for (const [d, v] of keepInbox) for (const [flow, amount, k] of v.perFlow) if (int(amount)) inboxFlow(d, String(flow == null ? "" : flow), int(amount), Math.max(1, int(k)));
  // the room-payout rule (p1) and the gang-upkeep rule (p2), per day
  for (let d = 0; d < n; d++) {
    const D = A[d], X = deferred[d];
    const sumAbs = (ls) => ls.reduce((s, l) => s + Math.abs(l.amount), 0);
    // gang upkeep (p2): gang turf - legs pair with room room_upkeep + legs (gangs -> rooms), up to the smaller; the rest is Pepe-local
    const p2 = Math.min(sumAbs(X.p2GangOut), sumAbs(X.p2RoomIn));
    splitPair(X.p2GangOut, X.p2RoomIn, p2, "heists", "turf", "room_upkeep");
    // room payouts (p1): the rooms' room payouts out: the players' share = the day's wallet room-payout credits (capped at the
    // out); the excess pairs with the gangs' "room payout: gang" + legs, then their turf + legs (rooms -> gangs); the rest is
    // cargo (Pepe-local)
    const out = sumAbs(X.p1Rooms);
    const share = Math.min(out, D.roomCredits);
    const rpGang = X.p1Gang.filter((l) => l.flow === "room payout: gang");
    const turfGang = X.p1Gang.filter((l) => l.flow !== "room payout: gang");
    let excess = out - share;
    const a1 = Math.min(excess, sumAbs(rpGang)); excess -= a1;
    const a2 = Math.min(excess, sumAbs(turfGang)); excess -= a2;
    // the rooms' legs: share -> players, a1 + a2 -> gangs, excess -> pepe (pro rata over the legs)
    const parts = [["players", "", share, "room payouts"], ["vault", "gangs", a1 + a2, "room payouts"], ["pepe", "", excess, "room payout cargo"]];
    allocate(X.p1Rooms, parts, "room_payouts");
    allocate(rpGang, [["vault", "rooms", a1, "room payout: gang"], ["pepe", "", sumAbs(rpGang) - a1, "room payout: gang"]], "room_payouts");
    allocate(turfGang, [["vault", "rooms", a2, "room payouts"], ["pepe", "", sumAbs(turfGang) - a2, "turf"]], "heists");
    if (D.roomCredits > out) pepeWalletFlow(D, -(D.roomCredits - out), "room_payouts", "cargo delivered", "p1");
  }
  function splitPair(negLs, posLs, amt, cat, nameNeg, namePos) {
    const nTot = negLs.reduce((s, l) => s - l.amount, 0), pTot = posLs.reduce((s, l) => s + l.amount, 0);
    allocate(negLs, [["vault", posLs[0] ? posLs[0].holder : "rooms", amt, nameNeg], ["pepe", "", nTot - amt, nameNeg]], cat);
    allocate(posLs, [["vault", negLs[0] ? negLs[0].holder : "gangs", amt, namePos], ["pepe", "", pTot - amt, namePos]], cat);
  }
  /** Spread `parts` ([cp, cpKey, amount, name]) over the legs `ls` (all one sign) pro rata to their amounts. */
  function allocate(ls, parts, cat) {
    if (!ls.length) return;
    const left = ls.map((l) => Math.abs(l.amount));
    for (const [cp, cpKey, amt, name] of parts) {
      if (!(amt > 0)) continue;
      const shares = prorata(amt, left);
      ls.forEach((l, i) => {
        if (!shares[i]) return;
        P(l, Math.sign(l.amount) * shares[i], cp, cpKey, cat, name);
        left[i] -= shares[i];
      });
    }
  }

  // ── 6. balances at the NY midnights ──
  const C = opts.carry || null;
  let endBal;
  if (C) endBal = C;
  else {
    stats.nowReads = (stats.nowReads || 0) + 1;
    counters.nowReads += 1;
    const t1 = JF.sqlTs(end);
    const wb = (await all(q, `SELECT (SELECT COALESCE(SUM(points_balance),0) FROM users) AS bal,
                                     (SELECT COALESCE(SUM(points),0) FROM transactions WHERE rowid >= ? AND timestamp >= ?) AS later`, [wal.lo, t1]))[0] || {};
    const hb = (await all(q, `SELECT (SELECT COALESCE(SUM(amount),0) FROM jackpot_rakes) AS bal,
                                     (SELECT COALESCE(SUM(amount),0) FROM jackpot_rakes WHERE rowid >= ? AND timestamp >= ?) AS later`, [house.lo, t1]))[0] || {};
    const sb = (await all(q, `SELECT (SELECT COALESCE(SUM(balance),0) FROM stashes) AS bal,
                                     (SELECT COALESCE(SUM(amount),0) FROM stash_moves WHERE ts >= ? AND kind <> 'refused'
                                        AND (result IS NULL OR result NOT LIKE '%"to_wallet":true%')) AS later`, [end]))[0] || {};
    const lb = (await all(q, "SELECT COALESCE(SUM(amount),0) AS t FROM lotto_pot WHERE created < ?", [end]))[0] || {};
    const pools = {};
    const poolKeys = (await all(q, "SELECT key FROM pools")).map((r) => r.key);
    for (let i = 0; i < poolKeys.length; i += 300) {
      const part = poolKeys.slice(i, i + 300);
      const b = await JF.poolBalances([days[n - 1]], JF.nyMidnight(days[n - 1]), end, part, q);
      for (const [k, v] of b) pools[k] = v[days[n - 1]].close;
    }
    // a pool with legs but no pools row any more (a disbanded gang's treasury, deleted at 0; a market pot dropped at an import):
    // 0 now, less its legs from `end` on - those in the span and those after it (a gang disbanded after the span held PAT in it).
    // With moves from `end` on (never for today's live span), the pools that ever had a leg come from the pool_move_legs_pool
    // (pool, ts) index one distinct key at a time (a recursive skip-scan: a seek per pool, never every leg since `end`), and only the
    // gone ones' legs from `end` on are summed
    const known = new Set(poolKeys);
    const gone = new Set(legs.filter((l) => !known.has(l.pool)).map((l) => l.pool));
    const later = (await all(q, "SELECT 1 AS x FROM pool_moves WHERE ts >= ? LIMIT 1", [end])).length > 0;
    const everPools = !later ? [] : (await all(q, `WITH RECURSIVE p(pool) AS (SELECT MIN(pool) FROM pool_move_legs
                                        UNION ALL SELECT (SELECT MIN(pool) FROM pool_move_legs WHERE pool > p.pool) FROM p WHERE p.pool IS NOT NULL)
                                      SELECT pool FROM p WHERE pool IS NOT NULL`)).map((r) => r.pool).filter((k) => !known.has(k));
    const after = new Map();
    for (let i = 0; i < everPools.length; i += BATCH) {
      const part = everPools.slice(i, i + BATCH);
      for (const r of await all(q, `SELECT pool, COALESCE(SUM(amount), 0) AS t FROM pool_move_legs WHERE pool IN (${part.map(() => "?").join(",")}) AND ts >= ?
                                     GROUP BY pool`, [...part, end])) {
        gone.add(r.pool);
        after.set(r.pool, int(r.t));
      }
    }
    for (const k of gone) pools[k] = -(after.get(k) || 0);
    endBal = { wallets: int(wb.bal) - int(wb.later), house: int(hb.bal) - int(hb.later),
               stashes: int(sb.bal) - int(sb.later) - (stashImpAt !== null && stashImpAt >= end ? int(stashImp.total) : 0),
               lotto_pot: int(lb.t), pools };
  }
  // walk backwards: each day's open = its close - its pieces' net (every balance change is a piece, book included)
  const bal = days.map(() => ({}));
  let cur = { wallets: endBal.wallets, house: endBal.house, stashes: endBal.stashes, lotto_pot: endBal.lotto_pot, pools: Object.assign({}, endBal.pools) };
  const lottoPotNet = days.map(() => 0);
  for (const L of lottoStandalone) lottoPotNet[L.d] += L.amount;
  for (const g of groups.values()) for (const l of g.legs) if (l.src === "lotto") lottoPotNet[l.d] += l.amount;
  const poolNet = days.map(() => new Map());
  for (const g of groups.values()) for (const l of g.legs) if (l.src === "pool") poolNet[l.d].set(l.pool, (poolNet[l.d].get(l.pool) || 0) + l.amount);
  for (let d = n - 1; d >= 0; d--) {
    const D = A[d];
    const close = { wallets: cur.wallets, house: cur.house, stashes: cur.stashes, lotto_pot: cur.lotto_pot, pools: Object.assign({}, cur.pools) };
    const open = { wallets: cur.wallets - D.W, house: cur.house - (D.net.get("house") || 0), stashes: cur.stashes - (D.net.get("stashes") || 0),
                   lotto_pot: cur.lotto_pot - lottoPotNet[d], pools: {} };
    for (const [k, v] of Object.entries(cur.pools)) open.pools[k] = v - (poolNet[d].get(k) || 0);
    for (const [k, v] of poolNet[d]) if (!(k in cur.pools)) open.pools[k] = -v;
    bal[d] = { open, close };
    cur = open;
  }
  const carryOut = bal[0].open;

  // ── 7. in-flight (site) at every bound, coverage ──
  const F = await inflightAt(q, bounds, start, end, inbox);
  const CT = await casinoInPlay(q, bounds, start, end, wal.rows, house.rows);
  CT.at.forEach((v, i) => { F[i].casino_tables = v; });
  const ev = await coverageEvents(q);

  // ── 8. the docs ──
  const docs = new Map();
  for (let d = 0; d < n; d++) {
    const D = A[d];
    const b = bal[d];
    const escOpen = escBal(bounds[d]), escClose = escBal(bounds[d + 1]);
    const autoBal = (t) => autoRows.reduce((s, r) => s + (Number(r.earned_at) < t && (r.done_at == null || Number(r.done_at) >= t) ? int(r.amount) : 0), 0);
    const autoOpen = autoBal(bounds[d]), autoClose = autoBal(bounds[d + 1]);
    const cov = coverageOf(ev, bounds[d], bounds[d + 1]);
    const doc = assemble(days[d], D, b, { escOpen, escClose, autoOpen, autoClose }, F[d], F[d + 1], cov);
    doc._inbox = { perFlow: [...inboxUsed[d].perFlow.values()], keys: [...inboxUsed[d].keys].sort() };
    if (CT.keys[d].length) doc._ct = CT.keys[d];     // the unsettled rounds this day's casino_tables decided on (casinoMoved)
    docs.set(days[d], doc);
  }
  return { docs, carry: carryOut };
}

// The casino tables' chips in play at each bound. A site-casino round (cbj:<table>:r<n> blackjack, crl:<table>:s<n> roulette) takes
// its stakes off the wallets when they are bet and books its House legs / payouts when it settles; a Hold'em table (chm:<table>)
// holds its seats' stacks from the buy-in to the cash-out. Every leg is keyed under that prefix (casino/money.js: the
// transactionId / the jackpotId; refunds, :copy, an owed :redirect / :writeoff too), so a round's legs net to 0 once it settled.
// PAT staked before a NY midnight and settled after it is at the table at that midnight - in flight, like a claim (a bet seconds
// before a NY midnight whose House leg lands just after it: R -stake / +stake, explained by this part). A round whose legs in the
// span don't net to 0 (across the span's edges, in play now, owed) and every Hold'em table are read whole by their key prefix (the
// primary keys' index), and count only when
//   (a) the whole round nets to 0: it settled later (a real straddle of a bound), or
//   (b) it is live: its newest leg is within 24 h of now - the module's clock now(), the wall clock (this module has no notion of a
//       database's own latest time, so the read-only CLI on an old copy uses the wall clock too) - or its table is still open in
//       casino_tables with this round its current one (a Hold'em table: open; on an old copy, the copy's state).
// Any other unbalanced round (a House leg that never landed, a payout booked twice, a stake no longer in play) is at the table only
// up to its newest leg, so its imbalance - not its stakes - shows in Unexplained on the day it ended. The verdict is the clock's, so a
// closed day's doc keeps the unsettled rounds it decided on (doc._ct: [round, counted]) and is recomputed when one's verdict changed
// (getDays / the backfill: casinoMoved) - a round live at the nightly compute that never settled turns Unexplained, a dropped one that
// settled later counts again.
// -> {at: [casino_tables] per bound: -(each counted round's legs before the bound), keys: per day [[round, counted]]}
const CASINO_KEY_RE = /^((?:cbj|crl):[^:]+:[rs]\d+|chm:[^:]+):/;
const CASINO_LIVE_MS = 24 * 3600 * 1000;
async function casinoInPlay(q, bounds, start, end, walRows, houseRows) {
  const rounds = new Map();
  const add = (key, ms, amount) => {
    const m = CASINO_KEY_RE.exec(String(key || ""));
    if (!m || !amount || !(ms >= start && ms < end)) return;
    let ls = rounds.get(m[1]);
    if (!ls) rounds.set(m[1], (ls = []));
    ls.push({ ms, amount });
  };
  for (const w of walRows) add(w.id, JF.tsMs(w.ts), int(w.points));
  for (const r of houseRows) add(r.jid, JF.tsMs(r.ts), int(r.amount));
  const keys = bounds.slice(1).map(() => []);       // per day: [round, counted] of each unsettled round it decided on
  const before = (ls, b) => ls.reduce((t, l) => t - (l.ms < b ? l.amount : 0), 0);
  const until = new Map();                          // a round no longer in play: at the table only up to its newest leg
  for (const [k, ls] of [...rounds]) {
    if (!k.startsWith("chm:") && !ls.reduce((s, l) => s + l.amount, 0)) continue;     // a Hold'em table lives long: always whole
    const v = await casinoVerdict(q, k);
    rounds.set(k, v.whole);
    if (!v.on) until.set(k, v.whole.reduce((t, l) => Math.max(t, l.ms), -Infinity));
    if (v.settled) continue;
    for (let d = 0; d < keys.length; d++) if (before(v.whole, bounds[d]) || before(v.whole, bounds[d + 1])) keys[d].push(v.on ? [k, true] : [k, false, until.get(k)]);
  }
  return { at: bounds.map((b) => { let t = 0; for (const [k, ls] of rounds) if (!(b > until.get(k))) t += before(ls, b); return t; }), keys };
}
/** Round / Hold'em table `k` read whole by its key prefix -> {whole, settled, on}: on = it counts in flight now (above: settled, or
 *  live by now(), or at an open table) */
async function casinoVerdict(q, k) {
  const whole = [];
  for (const r of await all(q, "SELECT timestamp AS ts, points AS a FROM transactions WHERE transactionId >= ? AND transactionId < ?", [k + ":", k + ";"])) whole.push({ ms: JF.tsMs(r.ts), amount: int(r.a) });
  for (const r of await all(q, "SELECT timestamp AS ts, amount AS a FROM jackpot_rakes WHERE jackpotId >= ? AND jackpotId < ?", [k + ":", k + ";"])) whole.push({ ms: JF.tsMs(r.ts), amount: int(r.a) });
  const settled = !whole.reduce((s, l) => s + l.amount, 0);
  const on = settled || whole.reduce((t, l) => Math.max(t, l.ms), -Infinity) >= now() - CASINO_LIVE_MS || await atOpenTable(q, k);
  return { whole, settled, on };
}
/** A cached day whose casino_tables decided on an unsettled round (doc._ct) is stale once that round's verdict changed (a live round
 *  that never settled, a dropped one that settled or was written off later): the caller recomputes it. */
async function casinoMoved(q, doc) {
  for (const [k, on, last] of (doc && doc._ct) || []) {
    const v = await casinoVerdict(q, k);
    if (v.on !== on || (!on && last !== undefined && v.whole.reduce((t, l) => Math.max(t, l.ms), -Infinity) !== last)) return true;   // a dropped round counts up to its newest leg
  }
  return false;
}
/** Is round `k` ("cbj:<table>:r<n>" / "crl:<table>:s<n>") or Hold'em table `k` ("chm:<table>") still in play at an open table?
 *  casino_tables holds one row per table (its primary key): open, and the round is its current one (round_no; a blackjack table
 *  betting / idle keys its bets under round_no + 1). Read only for an unbalanced round whose newest leg is over 24 h old (rare). */
async function atOpenTable(q, k) {
  const m = /^(cbj|crl|chm):([^:]+)(?::[rs](\d+))?$/.exec(k);
  if (!m) return false;
  // 1.99apt: a wheel's payout / refund owed to an account that is gone is held by the owed book (casino/owedbook.js, held 'book'; supply.js
  // counts it at the casino tables) under the spin's key prefix - in play until it is paid, redirected or written off (each keyed under
  // the spin, so the round nets to 0 then), whatever the wheel's own state. Keys only (no account column).
  if (m[1] === "crl" && (await all(q, "SELECT 1 FROM casino_owed WHERE key >= ? AND key < ? AND state = 'owed' AND held = 'book' LIMIT 1", [k + ":", k + ";"])).length) return true;
  const row = (await all(q, "SELECT status, state FROM casino_tables WHERE id = ?", [m[2]]))[0];
  if (!row || row.status !== "open") return false;
  if (m[1] === "chm") return true;
  const st = J(row.state, {}) || {};
  // a payout / refund of this round refused and kept owed at the table (casino/owed.js; supply.js counts it there) is in play until it
  // lands, or an owner redirects / writes it off (both keyed under the round)
  if (Object.keys(st.owed || {}).some((x) => x.startsWith(k + ":"))) return true;
  const eng = st.eng || {}, rn = Number(eng.round_no);
  if (!Number.isFinite(rn)) return false;
  // a blackjack table betting / idle keys its bets under round_no + 1: round_no itself is finished
  return Number(m[3]) >= rn + (m[1] === "cbj" && ["betting", "idle"].includes(eng.phase) ? 1 : 0);
}
/** The site's in-flight queues at each bound -> [{claims, unrouted, inbox, casino_tables}] (one per bound; casino_tables: casinoInPlay). */
async function inflightAt(q, bounds, start, end, inboxRows) {
  const out = bounds.map(() => ({ claims: 0, unrouted: 0, inbox: 0, casino_tables: 0 }));
  // claims: the ones a player was paid / charged for that no vault has settled yet
  const rows = new Map();
  const cols = "claimId, flow, type, amount, created, settled, queued, paid_at";
  for (const c of await all(q, `SELECT ${cols} FROM reserve_claims WHERE queued IN (0, 1, 2, 9) AND created >= ? AND created < ?`,
                            [JF.sqlTs(start - 86400000 * 2), JF.sqlTs(end)])) rows.set(String(c.claimId), c);
  for (const c of await all(q, `SELECT ${cols} FROM reserve_claims WHERE queued IN (0, 2) AND created < ? AND settled = 0`, [JF.sqlTs(end)])) rows.set(String(c.claimId), c);
  // when each was first settled (claim:<id>, rv-rvc-<id>:in | :ovf) from `start` on - and the claims settled since `start` that were
  // created before `end` (a long-queued one): ONE statement, the settle legs by the pool_moves_ts index and each claim by its key.
  // Claims created from `end` on never count here, so an old range no longer looks up every claim settled in the history after it
  const settledAt = new Map();
  for (const c of await all(q, `SELECT m.key AS mkey, m.ts AS mts, c.claimId AS claimId, c.flow AS flow, c.type AS type, c.amount AS amount,
                                       c.created AS created, c.settled AS settled, c.queued AS queued, c.paid_at AS paid_at
                                  FROM pool_moves m JOIN reserve_claims c ON c.claimId = (CASE
                                         WHEN m.key LIKE 'claim:%' THEN substr(m.key, 7)
                                         WHEN m.key LIKE 'rv-rvc-%:in' THEN substr(m.key, 8, length(m.key) - 10)
                                         WHEN m.key LIKE 'rv-rvc-%:ovf' THEN substr(m.key, 8, length(m.key) - 11) END)
                                 WHERE m.ts >= ? AND (m.key LIKE 'claim:%' OR m.key LIKE 'rv-rvc-%') AND c.created < ?`, [start, JF.sqlTs(end)])) {
    const k = String(c.mkey);
    const mm = /^claim:([^:]+)$/.exec(k) || /^rv-rvc-(.+):(in|ovf)$/.exec(k);
    if (!mm || mm[1] !== String(c.claimId)) continue;
    const t = Number(c.mts);
    if (!settledAt.has(mm[1]) || settledAt.get(mm[1]) > t) settledAt.set(mm[1], t);
    if (!rows.has(mm[1])) rows.set(mm[1], { claimId: c.claimId, flow: c.flow, type: c.type, amount: c.amount, created: c.created,
                                             settled: c.settled, queued: c.queued, paid_at: c.paid_at });
  }
  for (const c of rows.values()) {
    const qd = c.queued == null ? 0 : Number(c.queued);
    if (qd === 1 || qd === 9) continue;
    if (!R.claimClass(c).player) continue;
    const from = c.paid_at != null && Number(c.paid_at) > 0 ? Number(c.paid_at) : JF.tsMs(c.created);
    const id = String(c.claimId);
    const until = settledAt.has(id) ? settledAt.get(id) : Number(c.settled) ? -Infinity : Infinity;
    const amt = int(c.amount);
    bounds.forEach((b, i) => { if (from < b && until >= b) out[i].claims -= amt; });
  }
  // route intents not routed yet
  for (const r of await all(q, "SELECT amount, created, routed_at FROM pat_route_intents WHERE created < ? AND (routed_at IS NULL OR routed_at >= ?)", [end, start])) {
    bounds.forEach((b, i) => { if (Number(r.created) < b && (r.routed_at == null || Number(r.routed_at) >= b)) out[i].unrouted += int(r.amount); });
  }
  // turf-inbox legs not applied yet
  for (const r of inboxRows) {
    bounds.forEach((b, i) => { if (Number(r.created) < b && (r.applied_at == null || Number(r.applied_at) >= b)) out[i].inbox += int(r.amount); });
  }
  return out;
}

// ── one day's doc (internal: member keys raw; labels come per response) ──
const sortRows = (rows) => rows.sort((a, b) => (b[4] + b[5]) - (a[4] + a[5]) || String(a).localeCompare(String(b)));
function assemble(day, D, bal, x, F0, F1, cov) {
  // players
  const src = [...D.src].map(([k, v]) => { const [s, c] = k.split("\t"); return [s, c, v[0], v[1], v[2]]; })
    .sort((a, b) => Math.abs(b[2] - b[3]) - Math.abs(a[2] - a[3]) || (a[0] + a[1]).localeCompare(b[0] + b[1]));
  const within = [...D.within].map(([k, v]) => { const [c, band] = k.split("\t"); return [c, band, v[0], v[1], v[2]]; })
    .sort((a, b) => b[2] - a[2] || (a[0] + a[1]).localeCompare(b[0] + b[1]));
  const paid = src.reduce((s, r) => s + r[2], 0), taken = src.reduce((s, r) => s + r[3], 0);
  const stakingNet = D.staking.in - D.staking.out;
  const players = {
    src, staking: { in: D.staking.in, out: D.staking.out, by: D.staking.by }, treasury: { in: D.treasury.in, by: D.treasury.by }, within,
    tot: { paid, taken, net: paid - taken, staking: stakingNet, treasury: D.treasury.in,
           within_moved: within.reduce((s, r) => s + r[2], 0), minted_to_wallets: D.minted },
  };
  // vaults
  const vaults = {};
  const holderBal = new Map();
  const addBal = (h, o, c, member) => {
    let v = holderBal.get(h);
    if (!v) holderBal.set(h, (v = { open: 0, close: 0, members: new Map() }));
    v.open += o; v.close += c;
    if (member) v.members.set(member, { open: o, close: c });
  };
  addBal("wallets", bal.open.wallets, bal.close.wallets);
  addBal("stashes", bal.open.stashes, bal.close.stashes);
  addBal("escrow", x.escOpen, x.escClose);
  if (x.autoOpen || x.autoClose || D.rows.has("auto_escrow")) addBal("auto_escrow", x.autoOpen, x.autoClose);
  addBal("house", bal.open.house, bal.close.house);
  if (bal.open.lotto_pot || bal.close.lotto_pot || D.rows.has("lotto")) addBal("lotto", bal.open.lotto_pot, bal.close.lotto_pot);
  for (const k of new Set([...Object.keys(bal.open.pools), ...Object.keys(bal.close.pools)])) {
    const h = R.holderOfPool(k);
    const o = bal.open.pools[k] || 0, c = bal.close.pools[k] || 0;
    if (!o && !c && !D.memberNet.has(k)) continue;
    addBal(h, o, c, R.isGroup(h) ? k : null);
  }
  for (const h of D.rows.keys()) if (!holderBal.has(h)) addBal(h, 0, 0);
  for (const [h, v] of holderBal) {
    const rows = sortRows([...((D.rows.get(h) || new Map()).values())].map((r) => r.slice()));
    const out = { open: v.open, close: v.close, rows };
    if (R.PLAYER_SIDE.has(h)) out.side = "players";
    if (R.isGroup(h)) {
      const mem = {};
      const act = D.members.get(h) || new Map();
      for (const k of new Set([...v.members.keys(), ...act.keys()])) {
        const b = v.members.get(k) || { open: 0, close: 0 }, a = act.get(k) || { in: 0, out: 0, n: 0 };
        if (!b.open && !b.close && !a.n) continue;
        mem[k] = { open: b.open, close: b.close, in: a.in, out: a.out, n: a.n };
      }
      out.members = mem;
    }
    vaults[h] = out;
  }
  // the matrix
  const matrix = [...D.matrix].map(([k, v]) => { const [f, t] = k.split("\t"); return [f, t, v]; }).sort((a, b) => b[2] - a[2] || (a[0] + a[1]).localeCompare(b[0] + b[1]));
  // recon
  const dW = D.W;
  const dS = bal.close.stashes - bal.open.stashes, dE = x.escClose - x.escOpen, dA = x.autoClose - x.autoOpen;
  const pbook = D.book.wallets + D.book.stashes + D.book.escrow + D.book.auto_escrow;
  const dP = dW + dS + dE + dA - pbook;
  const S = paid - taken + stakingNet + D.treasury.in;
  const resid = dP - S;
  const fOpen = fSum(F0), fClose = fSum(F1);
  const catAll = [...D.byCat].map(([c, v]) => [c, v[0], v[1], v[2]]).filter((r) => r[1] || r[2] || r[3]).sort((a, b) => a[0].localeCompare(b[0]));
  const byCat = byCatRows(catAll);
  let siteDelta = 0;
  for (const v of Object.values(vaults)) siteDelta += v.close - v.open;
  const expected = D.mints - D.burns + D.pepeOut - D.pepeIn + D.unknownNet + D.bookNet + resid;
  const recon = {
    player_side: { wallets: dW, stashes: dS, escrow: dE, auto_escrow: dA, book: pbook, total: dP },
    sources: S, residual: cov.full ? resid : null,
    by_cat: byCat,
    inflight_site: { open: fOpen, close: fClose, delta: fClose - fOpen, parts: fParts(F0, F1) },
    unexplained_site: cov.full ? resid + (fClose - fOpen) : null,
    unclassified: Object.assign({}, D.unclassified), unmapped_flows: Object.assign({}, D.unmapped),
    mints: D.mints, burns: D.burns, pepe_in: D.pepeIn, pepe_out: D.pepeOut,
    supply: { site_delta: siteDelta, expected, gap: siteDelta - expected },
  };
  // the raw residual and in-flight levels stay in the cache (a day older than 29 days keeps them on a recompute)
  return { day, coverage: cov, players, vaults, matrix, recon, _r: resid, _f: { open: F0, close: F1 }, _bal: bal.open, _close: bal.close, _cats: catAll };
}
/** The in-flight parts (a doc cached before casino tables counted has no casino_tables: 0). Pepe's card names a part by its key
 *  (k.replace(/_/g, " ")): "casino tables". */
const F_PARTS = ["claims", "unrouted", "inbox", "casino_tables"];
const fSum = (f) => F_PARTS.reduce((s, k) => s + (f[k] || 0), 0);
const fParts = (f0, f1) => Object.fromEntries(F_PARTS.map((k) => [k, (f1[k] || 0) - (f0[k] || 0)]));
/** [[cat, wallet, holders, vault]] -> the by_cat rows: diff = wallet + holders - vault, only the nonzero ones, largest first. */
const byCatRows = (all3) => all3.map(([c, w, h, v]) => [c, w, h, v, w + h - v]).filter((r) => r[4] !== 0)
  .sort((a, b) => Math.abs(b[4]) - Math.abs(a[4]) || a[0].localeCompare(b[0]));

// ── the response ──
const PARTS = ["players", "vaults", "matrix", "recon"];
const h6 = (s, n) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex").slice(0, n);
/** Member ids and labels: pads by registry title else "Unlisted pad #<6 hex>", gangs by name else "Gang <8 hex>", markets "Market #n". */
async function memberLabels(q, keys) {
  const ids = new Map(), labels = {};
  const rooms = keys.filter((k) => k.startsWith("room:") && !k.startsWith("room:user:"));
  const gangs = keys.filter((k) => k.startsWith("gang:"));
  const titles = new Map();
  for (const r of await byKeys(q, "rooms_registry", "room_id", rooms.map((k) => k.slice(5)), "room_id, title")) titles.set("room:" + r.room_id, r.title);
  const names = new Map();
  for (const r of await byKeys(q, "gangs", "gid", gangs.map((k) => k.slice(5)), "gid, name")) names.set("gang:" + r.gid, r.name);
  for (const k of keys) {
    let id, label;
    if (k.startsWith("market:")) { id = "m:" + k.slice(7).replace(/[^0-9A-Za-z]/g, "").slice(0, 12); label = "Market #" + k.slice(7).replace(/[^0-9A-Za-z]/g, "").slice(0, 12); }
    else if (k.startsWith("gang:")) { id = "g:" + h6(k, 8); const nm = names.get(k); label = nm ? String(nm).slice(0, 40) : "Gang " + h6(k, 8); }
    else { id = "p:" + h6(k, 6); const t = titles.get(k); label = t ? String(t).slice(0, 60) : "Unlisted pad #" + h6(k, 6); }
    ids.set(k, id);
    labels[id] = label;
  }
  return { ids, labels };
}
/** An internal doc -> the public DAY (the parts asked for; members only with members:1, as hashed ids). */
function publicDay(doc, parts, memberIds, today) {
  const out = { day: doc.day, partial: doc.day === today, coverage: doc.coverage };
  for (const p of parts) {
    if (p === "vaults") {
      const v = {};
      for (const [h, x] of Object.entries(doc.vaults)) {
        const y = { open: x.open, close: x.close, rows: x.rows };
        if (x.side) y.side = x.side;
        if (memberIds && x.members && !(R.HOLDERS[h] && R.HOLDERS[h].noMembers)) {
          y.members = {};
          for (const [k, m] of Object.entries(x.members)) y.members[memberIds.get(k)] = m;
        }
        v[h] = y;
      }
      out.vaults = v;
    } else out[p] = doc[p];
  }
  return out;
}
/** The range block: the days summed (opens from the first day, closes from the last; residual null unless every day is full).
 *  `docs`: the internal docs; `memberIds` (members:1) maps member keys to their ids, else no members. */
function rangeOf(docs, parts, memberIds = null) {
  const out = { days: docs.length, full_days: docs.filter((d) => d.coverage.full).length,
                coverage: { full: docs.every((d) => d.coverage.full), missing: [...new Set(docs.flatMap((d) => d.coverage.missing))] } };
  if (!docs.length) return out;
  const add2 = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
  if (parts.includes("players")) {
    const src = new Map(), within = new Map();
    const st = { in: 0, out: 0, by: {} }, tr = { in: 0, by: {} };
    const tot = { paid: 0, taken: 0, net: 0, staking: 0, treasury: 0, within_moved: 0, minted_to_wallets: 0 };
    for (const d of docs) {
      const p = d.players;
      for (const r of p.src) { const k = r[0] + "\t" + r[1]; const v = src.get(k) || [0, 0, 0]; v[0] += r[2]; v[1] += r[3]; v[2] += r[4]; src.set(k, v); }
      for (const r of p.within) { const k = r[0] + "\t" + r[1]; const v = within.get(k) || [0, 0, 0]; v[0] += r[2]; v[1] += r[3]; v[2] += r[4]; within.set(k, v); }
      st.in += p.staking.in; st.out += p.staking.out; tr.in += p.treasury.in;
      for (const [k, v] of Object.entries(p.staking.by)) st.by[k] = (st.by[k] || 0) + v;
      for (const [k, v] of Object.entries(p.treasury.by)) tr.by[k] = (tr.by[k] || 0) + v;
      for (const k of Object.keys(tot)) tot[k] += p.tot[k];
    }
    out.players = {
      src: [...src].map(([k, v]) => [...k.split("\t"), ...v]).sort((a, b) => Math.abs(b[2] - b[3]) - Math.abs(a[2] - a[3]) || (a[0] + a[1]).localeCompare(b[0] + b[1])),
      staking: st, treasury: tr,
      within: [...within].map(([k, v]) => [...k.split("\t"), ...v]).sort((a, b) => b[2] - a[2] || (a[0] + a[1]).localeCompare(b[0] + b[1])), tot,
    };
  }
  if (parts.includes("vaults")) {
    const v = {};
    docs.forEach((d, i) => {
      for (const [h, x] of Object.entries(d.vaults)) {
        let y = v[h];
        if (!y) {
          v[h] = y = { open: null, close: 0, rows: new Map() };
          if (x.side) y.side = x.side;
        }
        if (y.open === null) y.open = i === 0 ? x.open : x.open;
        y.close = x.close;
        for (const r of x.rows) {
          const k = r.slice(0, 4).join("\t");
          const z = y.rows.get(k) || [...r.slice(0, 4), 0, 0, 0];
          z[4] += r[4]; z[5] += r[5]; z[6] += r[6];
          y.rows.set(k, z);
        }
        if (x.members && memberIds && !(R.HOLDERS[h] && R.HOLDERS[h].noMembers)) {
          y.members = y.members || {};
          for (const [mk0, m] of Object.entries(x.members)) {
            const mk = memberIds.get(mk0);
            if (!mk) continue;                 // never the raw pad / gang key: a member without an id is left out
            const z = y.members[mk] || (y.members[mk] = { open: m.open, close: m.close, in: 0, out: 0, n: 0 });
            z.close = m.close; z.in += m.in; z.out += m.out; z.n += m.n;
          }
        }
      }
    });
    for (const y of Object.values(v)) y.rows = sortRows([...y.rows.values()]);
    out.vaults = v;
  }
  if (parts.includes("matrix")) {
    const m = new Map();
    for (const d of docs) for (const [f, t, a] of d.matrix) add2(m, f + "\t" + t, a);
    out.matrix = [...m].map(([k, a]) => [...k.split("\t"), a]).sort((a, b) => b[2] - a[2] || (a[0] + a[1]).localeCompare(b[0] + b[1]));
  }
  if (parts.includes("recon")) {
    const r0 = docs.map((d) => d.recon);
    const sum = (f) => r0.reduce((s, r) => s + f(r), 0);
    const byCat = new Map();
    for (const d of docs) for (const [c, w, h, v] of d._cats || []) { const z = byCat.get(c) || [0, 0, 0]; z[0] += w; z[1] += h; z[2] += v; byCat.set(c, z); }
    const full = out.coverage.full;
    out.recon = {
      player_side: Object.fromEntries(["wallets", "stashes", "escrow", "auto_escrow", "book", "total"].map((k) => [k, sum((r) => r.player_side[k])])),
      sources: sum((r) => r.sources), residual: full ? sum((r) => r.residual) : null,
      by_cat: byCatRows([...byCat].map(([c, v]) => [c, ...v])),
      inflight_site: { open: r0[0].inflight_site.open, close: r0[r0.length - 1].inflight_site.close, delta: sum((r) => r.inflight_site.delta),
                       parts: Object.fromEntries(F_PARTS.map((k) => [k, sum((r) => r.inflight_site.parts[k] || 0)])) },
      unexplained_site: full ? sum((r) => r.unexplained_site) : null,
      unclassified: { n: sum((r) => r.unclassified.n), cr: sum((r) => r.unclassified.cr), dr: sum((r) => r.unclassified.dr) },
      unmapped_flows: { n: sum((r) => r.unmapped_flows.n), amount: sum((r) => r.unmapped_flows.amount) },
      mints: sum((r) => r.mints), burns: sum((r) => r.burns), pepe_in: sum((r) => r.pepe_in), pepe_out: sum((r) => r.pepe_out),
      supply: { site_delta: sum((r) => r.supply.site_delta), expected: sum((r) => r.supply.expected), gap: sum((r) => r.supply.gap) },
    };
  }
  return out;
}

// ── the cache ──
let ready = null;
let now = () => Date.now();
const cfg = { q: null };
function init() {
  if (!ready) {
    ready = (async () => {
      const { runQuery } = require("./dbUtils");
      await runQuery("CREATE TABLE IF NOT EXISTS econ_flow_days (day TEXT PRIMARY KEY, rev INTEGER NOT NULL, computed_at INTEGER NOT NULL, doc TEXT NOT NULL)");
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
const Q = () => cfg.q || defaultQ;
const flight = new Map();       // day -> promise (requests and the job share it)
const live = new Map();          // the live days' list ("<day>,<day>") -> {at, docs, p}: one memo per list
const counters = { computed: 0, spans: 0, nowReads: 0 };
const isClosed = (day, t) => t >= JF.nyMidnight(JF.nextDay(day)) + GRACE_MS;

async function cached(days) {
  await init();
  const out = new Map();
  for (let i = 0; i < days.length; i += BATCH) {
    const part = days.slice(i, i + BATCH);
    for (const r of await Q()(`SELECT day, rev, doc FROM econ_flow_days WHERE day IN (${part.map(() => "?").join(",")})`, part)) {
      out.set(r.day, { rev: Number(r.rev), doc: J(r.doc) });
    }
  }
  return out;
}
async function store(doc) {
  const { runQuery } = require("./dbUtils");
  await runQuery("INSERT OR REPLACE INTO econ_flow_days (day, rev, computed_at, doc) VALUES (?, ?, ?, ?)", [doc.day, R.REV, now(), JSON.stringify(doc)]);
}
/** A day older than 29 days computes its turf-inbox flows (players -> Pepe-local) and the inbox keys that made its spills
 *  Pepe-local from its cached doc - the inbox rows behind them are pruned 30 days after they were applied. -> Map day -> _inbox */
function oldInbox(run, old, t) {
  const m = new Map();
  for (const d of run) {
    const o = (old.get(d) || {}).doc;
    if (o && o._inbox && daysBetween(d, JF.nyDay(t)) > F_KEEP_DAYS) m.set(d, o._inbox);
  }
  return m;
}
/** A day older than 29 days keeps its cached in-flight values (the claims / intents / inbox rows behind them are pruned at 30). */
function keepOldF(doc, old, t) {
  if (!old || !old._f || daysBetween(doc.day, JF.nyDay(t)) <= F_KEEP_DAYS) return doc;
  // the claims / intents / inbox from the cache (a doc cached before the casino tables counted has none: only F_PARTS' keys are
  // kept); the casino tables as computed now (the casino's rows are never pruned)
  const keep = (f, tables) => Object.assign(Object.fromEntries(F_PARTS.map((k) => [k, Number(f[k]) || 0])), { casino_tables: tables || 0 });
  const F0 = keep(old._f.open || {}, doc._f.open.casino_tables), F1 = keep(old._f.close || {}, doc._f.close.casino_tables);
  const fo = fSum(F0), fc = fSum(F1);
  doc._f = { open: F0, close: F1 };
  doc.recon.inflight_site = { open: fo, close: fc, delta: fc - fo, parts: fParts(F0, F1) };
  doc.recon.unexplained_site = doc.recon.residual === null ? null : doc._r + (fc - fo);
  return doc;
}
/** Compute and store closed days (contiguous runs, newest first), single-flight per day. -> Map day -> doc */
async function computeClosed(list, opts = {}) {
  const out = new Map();
  const todo = [];
  const waits = [];
  for (const d of list) {
    if (flight.has(d)) waits.push(flight.get(d).then((doc) => out.set(d, doc)));
    else todo.push(d);
  }
  todo.sort();
  const asked = [...list].sort();
  const runs = [];
  for (const d of todo) {
    const last = runs[runs.length - 1];
    if (last && JF.nextDay(last[last.length - 1]) === d) last.push(d); else runs.push([d]);
  }
  runs.reverse();
  // every run's days are in flight before the first one computes: a request for a later run's day waits for it, never computes it
  const plan = runs.map((run) => {
    let resolve, reject;
    const p = new Promise((a, b) => { resolve = a; reject = b; });
    p.catch(() => {});
    const per = new Map();
    for (const d of run) {
      const dp = p.then((m) => m.get(d));
      dp.catch(() => {});
      per.set(d, dp);
      flight.set(d, dp);
    }
    return { run, resolve, reject, per };
  });
  const land = (x) => { for (const d of x.run) if (flight.get(d) === x.per.get(d)) flight.delete(d); };
  let failed = null;
  for (const x of plan) {
    const run = x.run;
    if (failed) { x.reject(failed); land(x); continue; }    // a run before it failed: its waiters hear the same error
    try {
      // the run's days as cached (the kept inputs and in-flight values) and the day after it: when that one is cached at this REV, its
      // opening balances are this run's closing ones (as the backfill carries them) - no "balance now" read, whose statements grow
      // with all the history after an old range
      const after = JF.nextDay(run[run.length - 1]);
      const old = await cached([...run, after]);
      const useCarry = opts.carry && run[run.length - 1] === asked[asked.length - 1];
      const nx = old.get(after);
      const carry = useCarry ? opts.carry : nx && nx.rev === R.REV && nx.doc && nx.doc._bal ? nx.doc._bal : null;
      const r = await computeSpan(run, { q: Q(), carry, stats: opts.stats, keepInbox: oldInbox(run, old, now()) });
      counters.spans += 1;
      for (const d of run) {
        const doc = keepOldF(r.docs.get(d), (old.get(d) || {}).doc, now());
        r.docs.set(d, doc);
        if (opts.store !== false) await store(doc);
        counters.computed += 1;
        out.set(d, doc);
      }
      if (run[0] === asked[0]) opts.carryOut = r.carry;
      x.resolve(r.docs);
    } catch (e) {
      x.reject(e);
      failed = e;
    } finally {
      land(x);
    }
  }
  if (failed) { Promise.all(waits).catch(() => {}); throw failed; }
  await Promise.all(waits);
  return out;
}
/** Today (and yesterday in the grace): computed live, memoised 60 s - per list of days, so overlapping requests for different
 *  lists (to = yesterday / yesterday..today in the grace) never answer each other's (and a finished compute never clears another
 *  list's compute in flight). */
async function liveDays(list) {
  const key = list.join(",");
  const t = now();
  for (const [k, x] of live) if (!x.p && t - x.at >= LIVE_MEMO_MS) live.delete(k);
  let e = live.get(key);
  if (e && e.docs && t - e.at < LIVE_MEMO_MS) return e.docs;
  if (e && e.p) return e.p;
  if (!e) live.set(key, (e = { at: 0, docs: null, p: null }));
  const p = (async () => {
    const r = await computeSpan(list, { q: Q() });
    counters.spans += 1;
    e.docs = r.docs; e.at = now();
    return r.docs;
  })();
  e.p = p;
  p.then(() => { if (e.p === p) e.p = null; }, () => { if (e.p === p) e.p = null; });
  return p;
}
/** Days from..to (all NY days) -> {docs: [doc], pending: [day]}. */
async function getDays(days) {
  const t = now();
  const closed = days.filter((d) => isClosed(d, t));
  const open = days.filter((d) => !isClosed(d, t));
  const have = closed.length ? await cached(closed) : new Map();
  const docs = new Map();
  const missing = [];
  for (const d of closed) {
    const c = have.get(d);
    if (c && c.rev === R.REV && c.doc && !(await casinoMoved(Q(), c.doc))) docs.set(d, c.doc); else missing.push(d);
  }
  missing.sort().reverse();
  const now14 = missing.slice(0, SYNC_MAX), later = missing.slice(SYNC_MAX).sort();
  if (now14.length) for (const [d, doc] of await computeClosed(now14)) docs.set(d, doc);
  if (later.length) kickJob();
  if (open.length) for (const [d, doc] of await liveDays(open)) docs.set(d, doc);
  return { docs: days.filter((d) => docs.has(d)).map((d) => docs.get(d)), pending: later };
}

/** The handler both routes share. params: {from, to, parts, members}. -> the response body (throws "bad range" / "range too long"). */
async function serve(params = {}) {
  const t = now();
  const today = JF.nyDay(t);
  const p = params || {};
  let to = JF.DAY_RE.test(String(p.to || "")) ? String(p.to) : today;
  if (to > today) to = today;
  const from = JF.DAY_RE.test(String(p.from || "")) ? String(p.from) : addDays(to, -13);
  if (p.from !== undefined && p.from !== null && p.from !== "" && !JF.DAY_RE.test(String(p.from))) throw new Error("bad range");
  if (p.to !== undefined && p.to !== null && p.to !== "" && !JF.DAY_RE.test(String(p.to))) throw new Error("bad range");
  const asked = (Array.isArray(p.parts) ? p.parts : typeof p.parts === "string" ? p.parts.split(",") : []).filter((x) => PARTS.includes(x));
  const parts = asked.length ? PARTS.filter((x) => asked.includes(x)) : PARTS.slice();
  const members = p.members === 1 || p.members === "1" || p.members === true;
  const labels = { src: {}, cat: R.CATS, cp: R.CP_LABELS, band: R.BANDS, meaning: R.DIFF_MEANING, members: {} };
  const base = { ok: true, rev: R.REV, tz: TZ, from, to, generated_at: t, pending: [], labels };
  if (from > today) return Object.assign(base, { days: [], range: rangeOf([], parts) });
  const { days } = JF.range(from, to);
  const got = await getDays(days);
  let memberIds = null;
  if (members && parts.includes("vaults")) {
    const keys = new Set();
    for (const d of got.docs) for (const [h, x] of Object.entries(d.vaults)) if (x.members && !(R.HOLDERS[h] && R.HOLDERS[h].noMembers)) for (const k of Object.keys(x.members)) keys.add(k);
    const ml = await memberLabels(Q(), [...keys]);
    memberIds = ml.ids;
    labels.members = ml.labels;
  }
  const pub = got.docs.map((d) => publicDay(d, parts, memberIds, today));
  // source labels: every holder the answer names ("Pad vaults (N)" with N = the pools seen)
  const counts = {};
  for (const d of got.docs) for (const [h, x] of Object.entries(d.vaults)) if (x.members) { counts[h] = counts[h] || new Set(); for (const k of Object.keys(x.members)) counts[h].add(k); }
  const named = new Set(["mint", "burn_out", "pepe", "unknown"]);
  for (const d of got.docs) {
    for (const h of Object.keys(d.vaults)) named.add(h);
    for (const r of d.players.src) named.add(r[0]);
    for (const r of d.matrix) { named.add(r[0]); named.add(r[1]); }
  }
  for (const h of named) labels.src[h] = R.holderLabel(h) + (counts[h] ? ` (${counts[h].size})` : "");
  return Object.assign(base, { pending: got.pending, days: pub, range: rangeOf(got.docs, parts, memberIds) });
}

// ── the background job ──
let job = { timer: null, running: null, boot: null, nightly: null };
const quietUTC = (t) => { const d = new Date(t); const m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= 220 && m < 260; };   // 03:40-04:20
const sleep = (ms) => new Promise((r) => { const x = setTimeout(r, ms); if (x.unref) x.unref(); });
/**
 * Fill the closed days of the last `n` days that aren't cached at this REV: newest first, 7-day chunks, a pause between chunks, the
 * balances carried backwards (one "balance now" read per run). -> {computed, chunks}
 */
async function backfill(n = 92, { pauseMs = 2000, stats = null } = {}) {
  const t = now();
  let last = JF.nyDay(t);
  while (!isClosed(last, t)) last = addDays(last, -1);
  const days = [];
  for (let i = n - 1; i >= 0; i--) days.push(addDays(last, -i));
  const have = await cached(days);
  let carry = null, computed = 0, chunks = 0;
  for (let hi = days.length; hi > 0; hi -= 7) {
    const chunk = days.slice(Math.max(0, hi - 7), hi);
    const need = [];
    for (const d of chunk) if (!(have.get(d) && have.get(d).rev === R.REV && have.get(d).doc) || await casinoMoved(Q(), have.get(d).doc)) need.push(d);
    if (!need.length) { const c = have.get(chunk[0]); carry = c && c.doc && c.doc._bal ? c.doc._bal : null; continue; }
    if (quietUTC(now())) await sleep(Math.max(0, 40 * 60 * 1000));
    // the chunk computes whole: the carry (the balances at its end) is the newer chunk's opening balances
    const o = { carry, stats };
    const got = await computeClosed(chunk, o);
    computed += got.size;
    chunks += 1;
    carry = o.carryOut || null;
    if (pauseMs) await sleep(pauseMs);
  }
  return { computed, chunks };
}
function kickJob() {
  if (job.running || !job.enabled) return;
  job.running = backfill(92).catch((e) => console.error("[econflows] backfill:", e.message)).finally(() => { job.running = null; });
}
function startJob() {
  job.enabled = true;
  const boot = setTimeout(kickJob, 3 * 60 * 1000);
  if (boot.unref) boot.unref();
  // nightly: from 00:30 New York, yesterday (once closed); prune days older than KEEP_DAYS
  const tick = setInterval(async () => {
    const t = now();
    if (quietUTC(t) || job.running) return;
    const y = addDays(JF.nyDay(t), -1);
    if (!isClosed(y, t)) return;
    try {
      const c = await cached([y]);
      if (!(c.get(y) && c.get(y).rev === R.REV)) await computeClosed([y]);
      const { runQuery } = require("./dbUtils");
      await runQuery("DELETE FROM econ_flow_days WHERE day < ?", [addDays(JF.nyDay(t), -KEEP_DAYS)]);
    } catch (e) { console.error("[econflows] nightly:", e.message); }
  }, 10 * 60 * 1000);
  if (tick.unref) tick.unref();
  job.timer = tick; job.boot = boot;
}

// ── routes ──
function register(app, { isBotToken, addUser, job: runJob = true }) {
  init().catch((e) => console.error("[econflows] init:", e.message));
  ro.on = process.env.ECONFLOWS_RO !== "0";        // the server reads through its own read-only connection (above)
  if (!ro.hooked) {                                // ...closed last on a graceful stop (chatlogdb.js's pattern), hooked once
    ro.hooked = true;
    try { require("./shutdown").onExit((done) => { closeRead().then(() => done(), () => done()); }); } catch (e) { /* no graceful stop (tools) */ }
  }
  const answer = async (res, params) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(await serve(params));
    } catch (e) {
      if (/range/.test(String(e.message))) return res.status(400).json({ ok: false, error: e.message });
      console.error("[econflows]", e.message);
      res.status(500).json({ ok: false, error: "failed" });
    }
  };
  app.post("/api/g/econ/flows", async (req, res) => {
    const b = req.body || {};
    res.set("Cache-Control", "no-store");
    if (!isBotToken(b.password)) return res.status(403).json({ ok: false, error: "unauthorized" });
    return answer(res, { from: b.from, to: b.to, parts: b.parts, members: 0 });     // members: never for the bot
  });
  app.get("/api/admin/econ/flows", addUser, async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex");
    try {
      if (!req.user || !req.user.userId) return res.status(401).json({ ok: false, error: "Sign in first." });
      const me = (await require("./dbUtils").getQuery("SELECT class FROM users WHERE userId = ?", [req.user.userId]))[0];
      if (!require("./siteperms").can(me, "econ.telemetry_policy")) return res.status(403).json({ ok: false, error: "Admins only." });
    } catch (e) {
      return res.status(500).json({ ok: false, error: "failed" });
    }
    const qy = req.query || {};
    const parts = typeof qy.parts === "string" ? qy.parts.split(",") : Array.isArray(qy.parts) ? qy.parts : undefined;
    return answer(res, { from: qy.from, to: qy.to, parts, members: qy.members });
  });
  // The page: /admin/economy/flows - the admin area's gate first (admin.area: Admins and Staff; anyone else -> /login, as on
  // /admin/economy), then econ.telemetry_policy by the account's class in the database: Staff without it see "Admins only." and the
  // page never asks for the data. The page draws GET /api/admin/econ/flows (public/js/admin-econflows.js).
  const SP = require("./siteperms");
  app.get("/admin/economy/flows", addUser, SP.gate(), async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex");
    try {
      const me = (await require("./dbUtils").getQuery("SELECT userId, username, class FROM users WHERE userId = ?", [req.user.userId]))[0] || null;
      res.render("admin/economy-flows", { user: req.user.username, title: "Admin · Daily PAT flows", section: "economy", me,
                                          isAdmin: SP.can(me, "admin.sensitive_overview"), allowed: SP.can(me, "econ.telemetry_policy"),
                                          today: JF.nyDay(now()), maxDays: JF.MAX_DAYS });
    } catch (e) {
      console.error("[econflows] page:", e.message);
      res.status(500).send("Couldn't load the admin page.");
    }
  });
  if (runJob && process.env.ECONFLOWS_JOB !== "0") startJob();
}

module.exports = {
  init, register, serve, computeSpan, getDays, backfill, rangeOf, publicDay, memberLabels, coverageEvents, coverageOf, inflightAt,
  windowRows, firstRowidAtOrAfter, prorata, pairs, pairBotLog, oldInbox, keepOldF, F_KEEP_DAYS, FLOOR, PARTS, isClosed,
  _forgetCoverage: () => { covMemo.ev = null; }, _readConn: (on) => { ro.on = !!on; }, _roConn: roConn, closeRead,
  _setClock: (fn) => { now = fn || (() => Date.now()); }, _setQuery: (fn) => { cfg.q = fn || null; }, _setWarn: (fn) => { warn = fn || ((m) => console.warn(m)); },
  _counters: counters, _flight: flight, _resetLive: () => live.clear(),
  _job: job, _kickJob: kickJob,
};
