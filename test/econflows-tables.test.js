// Tests for econflows.js (1.99app econ flows): casino chips in play across a New York midnight are in flight (F.casino_tables),
// not unexplained. A bet seconds before a NY midnight whose House leg lands just after it gave R -stake / +stake with nothing in
// flight. A round counts in flight only while it is a real straddle (its whole legs net to 0: it settled later) or live (its newest
// leg within 24 h of now, or its table still open on that round); any other unbalanced round - a House leg that never landed, a
// stake no longer in play - stays out, so Unexplained shows it on its own day. A tiny read-only-shaped database (users,
// transactions, jackpot_rakes, wheel_spins, optionally casino_tables; every other table missing reads as empty), computeSpan called
// directly, the module's clock set per case.
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-tables.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const sqlite3 = require("sqlite3");
const repo = path.resolve(__dirname, "..");
const EF = require(path.join(repo, "econflows"));
const JF = require(path.join(repo, "jackpotflows"));

/** rows: [W|H, key, uid | spinId, type, ms, amount]; tables: [[id, status, state]] for casino_tables (none: no such table) */
async function db(rows, tables = null) {
  const d = new sqlite3.Database(":memory:");
  const run = (sql, p = []) => new Promise((res, rej) => d.run(sql, p, (e) => (e ? rej(e) : res())));
  await run("CREATE TABLE users (userId TEXT PRIMARY KEY, points_balance INTEGER DEFAULT 0)");
  await run("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL, timestamp DATETIME)");
  await run("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL, timestamp DATETIME)");
  await run("CREATE TABLE wheel_spins (spinId TEXT PRIMARY KEY, result TEXT)");             // the House read joins it
  await run("INSERT INTO users (userId, points_balance) VALUES ('u1', 1000000), ('u2', 1000000)");
  for (const r of rows.sort((a, b) => a[4] - b[4])) {
    if (r[0] === "W") await run("INSERT INTO transactions VALUES (?, ?, ?, ?, ?)", [r[1], r[2], r[3], r[5], JF.sqlTs(r[4])]);
    else await run("INSERT INTO jackpot_rakes VALUES (?, ?, NULL, ?, ?)", [r[1], r[2], r[5], JF.sqlTs(r[4])]);
  }
  if (tables) {
    await run("CREATE TABLE casino_tables (id TEXT PRIMARY KEY, game TEXT NOT NULL, status TEXT NOT NULL, room TEXT, host TEXT, state TEXT NOT NULL, rev INTEGER DEFAULT 0, created INTEGER, updated INTEGER)");
    for (const [id, status, state] of tables) await run("INSERT INTO casino_tables (id, game, status, state) VALUES (?, 'bj', ?, ?)", [id, status, JSON.stringify(state)]);
  }
  return (sql, p = []) => new Promise((res, rej) => d.all(sql, p, (e, x) => (e ? rej(e) : res(x))));
}
const H = 3600000;
const M = JF.nyMidnight("2027-03-10");          // a New York midnight: DAY1 ends, DAY2 starts
const DAY1 = "2027-03-09", DAY2 = "2027-03-10";
const at = (ms) => EF._setClock(() => ms);
test.after(() => EF._setClock(null));

const rows = () => [
  // the straddling round: a 70,000 bet 15 s before the midnight, lost, its House leg 45 s after it
  ["W", "cbj:t9:r1:u1:bet:1", "u1", "blackjack bet", M - 15000, -70000],
  ["H", "cbj:t9:r1:house+", "cbj:t9:r1", "", M + 45000, 70000],
  // a round settled inside DAY1 (bet 30,000, paid 60,000): nothing in flight
  ["W", "cbj:t9:r0:u2:bet:1", "u2", "blackjack bet", M - H, -30000],
  ["W", "cbj:t9:r0:u2:pay", "u2", "blackjack payout", M - H + 10000, 60000],
  ["H", "cbj:t9:r0:house-", "cbj:t9:r0", "", M - H + 10000, -30000],
  // a Hold'em seat across the midnight: buy-in 2 h before it, a hand's rake 30 min after it, cash-out 1 h after it
  ["W", "chm:h1:u2:buy:1", "u2", "holdem buy-in", M - 2 * H, -40000],
  ["H", "chm:h1:h1:rake", "chm:h1:h1", "", M + H / 2, 1000],
  ["W", "chm:h1:u2:out:2", "u2", "holdem cash-out", M + H, 39000],
];
// [R, tables at the open, tables at the close, the part, Unexplained = R + ΔF] (these days have no cutover: recon.residual is
// n/a, the raw _r is R)
const fx = (doc) => [doc._r, doc._f.open.casino_tables, doc._f.close.casino_tables, doc.recon.inflight_site.parts.casino_tables,
                     doc._r + doc.recon.inflight_site.delta];

test("a round across a NY midnight: its stake is in flight at the midnight (F.casino_tables), R + ΔF = 0 each side", async () => {
  at(M + 30 * 24 * H);           // long after: a settled straddle counts whatever the clock
  const q = await db(rows());
  const r = await EF.computeSpan([DAY1, DAY2], { q });
  // DAY1: R = -70,000 (the bet) - 40,000 (the seat); at its close 110,000 at the tables
  assert.deepEqual(fx(r.docs.get(DAY1)), [-110000, 0, 110000, 110000, 0]);
  // DAY2: R = +70,000 (the House leg) + 40,000 (rake 1,000 + cash-out 39,000)
  assert.deepEqual(fx(r.docs.get(DAY2)), [110000, 110000, 0, -110000, 0]);
  assert.deepEqual(Object.keys(r.docs.get(DAY1).recon.inflight_site.parts), ["claims", "unrouted", "inbox", "casino_tables"]);
});

test("the midnight at a span's edge: the round read whole by its key prefix", async () => {
  at(M + 30 * 24 * H);
  const q = await db(rows());
  const a = await EF.computeSpan([DAY1], { q });
  assert.deepEqual(fx(a.docs.get(DAY1)), [-110000, 0, 110000, 110000, 0]);
  const b = await EF.computeSpan([DAY2], { q });
  assert.deepEqual(fx(b.docs.get(DAY2)), [110000, 110000, 0, -110000, 0]);
});

test("a stake never settled: at the table while live (newest leg within 24 h, or its table open on that round), else Unexplained", async () => {
  const bet = [["W", "cbj:t9:r5:u1:bet:1", "u1", "blackjack bet", M - 15000, -7000]];
  const q = await db(bet.map((x) => x.slice()));
  at(M + H);                     // live: in play at the tables
  let r = await EF.computeSpan([DAY1, DAY2], { q });
  assert.deepEqual(fx(r.docs.get(DAY1)), [-7000, 0, 7000, 7000, 0]);
  assert.deepEqual(fx(r.docs.get(DAY2)), [0, 7000, 7000, 0, 0]);
  at(M + 3 * 24 * H);            // stale, no open table: its imbalance is Unexplained on its own day
  r = await EF.computeSpan([DAY1, DAY2], { q });
  assert.deepEqual(fx(r.docs.get(DAY1)), [-7000, 0, 0, 0, -7000]);
  assert.deepEqual(fx(r.docs.get(DAY2)), [0, 0, 0, 0, 0]);
  // still the current round of an open table (casino_tables): in play, however old its newest leg
  const open = await db(bet.map((x) => x.slice()), [["t9", "open", { eng: { round_no: 5, phase: "player" } }]]);
  r = await EF.computeSpan([DAY1, DAY2], { q: open });
  assert.deepEqual(fx(r.docs.get(DAY1)), [-7000, 0, 7000, 7000, 0]);
  // the table moved on to a later round, or closed: out
  for (const t of [["t9", "open", { eng: { round_no: 6, phase: "player" } }], ["t9", "closed", { eng: { round_no: 5 } }]]) {
    r = await EF.computeSpan([DAY1, DAY2], { q: await db(bet.map((x) => x.slice()), [t]) });
    assert.deepEqual(fx(r.docs.get(DAY1)), [-7000, 0, 0, 0, -7000], JSON.stringify(t));
  }
});

test("a round whose payout landed and whose House leg never did: Unexplained once it is no longer live", async () => {
  // bet 60,000, paid 120,000, no "house-" leg (-60,000): 60,000 created
  const q = await db([["W", "cbj:t9:r4:u1:bet:1", "u1", "blackjack bet", M - 2 * H, -60000],
                      ["W", "cbj:t9:r4:u1:pay", "u1", "blackjack payout", M - 2 * H + 10000, 120000]]);
  at(M + 3 * 24 * H);
  const r = await EF.computeSpan([DAY1, DAY2], { q });
  const un = fx(r.docs.get(DAY1));
  assert.notEqual(un[4], 0, "Unexplained (R + ΔF) is not 0");
  assert.deepEqual(un, [60000, 0, 0, 0, 60000]);
  assert.deepEqual(fx(r.docs.get(DAY2)), [0, 0, 0, 0, 0]);
});

test("an old day recomputed from a cache doc made before the casino tables counted: the cached queues kept, the tables as computed now", async () => {
  at(M + 60 * 24 * H);
  const q = await db(rows());
  const t = M + 60 * 24 * H;     // DAY1 is over 29 days old: keepOldF keeps its cached claims / intents / inbox
  const fresh = async () => {
    const doc = (await EF.computeSpan([DAY1], { q })).docs.get(DAY1);
    doc.recon.residual = doc._r;  // as on a full day (this database has no cutovers)
    return doc;
  };
  // the cached _f has no casino_tables key (and a stray key of no part is dropped)
  const old = { _f: { open: { claims: 2000, unrouted: 0, inbox: 0 }, close: { claims: 500, unrouted: 300, inbox: 0, tables: 999 } } };
  const doc = EF.keepOldF(await fresh(), old, t);
  assert.deepEqual(doc._f, { open: { claims: 2000, unrouted: 0, inbox: 0, casino_tables: 0 },
                             close: { claims: 500, unrouted: 300, inbox: 0, casino_tables: 110000 } });
  // open 2,000, close 500 + 300 + 110,000: ΔF 108,800; Unexplained = R -110,000 + 108,800
  assert.deepEqual(doc.recon.inflight_site, { open: 2000, close: 110800, delta: 108800,
                                              parts: { claims: -1500, unrouted: 300, inbox: 0, casino_tables: 110000 } });
  assert.equal(doc.recon.unexplained_site, -1200);
  // a cache doc with every part (casino_tables cached 0) still takes the tables as computed now
  const cur = EF.keepOldF(await fresh(), { _f: { open: { claims: 0, unrouted: 0, inbox: 0, casino_tables: 0 },
                                                  close: { claims: 0, unrouted: 0, inbox: 0, casino_tables: 0 } } }, t);
  assert.deepEqual([cur.recon.inflight_site.delta, cur.recon.unexplained_site], [110000, 0]);
});
