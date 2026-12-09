// Tests for econflows.js (1.99app econ flows): casino chips in play across a New York midnight are in flight (F.tables), not
// unexplained. A blackjack bet at 23:59:40 New York whose round's House leg lands at 00:00:39 the next day gave R -stake / +stake
// with nothing in flight. A tiny read-only-shaped database (users, transactions, jackpot_rakes, wheel_spins; every other table missing
// reads as empty), computeSpan called directly.
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-tables.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const sqlite3 = require("sqlite3");
const repo = path.resolve(__dirname, "..");
const EF = require(path.join(repo, "econflows"));
const JF = require(path.join(repo, "jackpotflows"));

async function db(rows) {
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
  return (sql, p = []) => new Promise((res, rej) => d.all(sql, p, (e, x) => (e ? rej(e) : res(x))));
}
const M = JF.nyMidnight("2026-12-07");          // 2026-12-07T05:00:00Z
const rows = () => [
  // the straddling round: bet 23:59:40 on 12-06, lost, the House leg 00:00:39 on 12-07
  ["W", "cbj:t9:r1:u1:bet:1", "u1", "blackjack bet", M - 20000, -100000],
  ["H", "cbj:t9:r1:house+", "cbj:t9:r1", "", M + 39000, 100000],
  // a round settled inside 12-06 (bet 50,000, paid 100,000): nothing in flight
  ["W", "cbj:t9:r0:u2:bet:1", "u2", "blackjack bet", M - 3600000, -50000],
  ["W", "cbj:t9:r0:u2:pay", "u2", "blackjack payout", M - 3590000, 100000],
  ["H", "cbj:t9:r0:house-", "cbj:t9:r0", "", M - 3590000, -50000],
  // a Hold'em seat across midnight: buy-in 12-06 22:00, a hand's rake 12-07 00:30, cash-out 01:00
  ["W", "chm:h1:u2:buy:1", "u2", "holdem buy-in", M - 7200000, -40000],
  ["H", "chm:h1:h1:rake", "chm:h1:h1", "", M + 1800000, 1000],
  ["W", "chm:h1:u2:out:2", "u2", "holdem cash-out", M + 3600000, 39000],
];
const fx = (doc) => [doc._r, doc._f.open.tables, doc._f.close.tables, doc.recon.inflight_site.parts.tables, doc._r + doc.recon.inflight_site.delta];

test("a round across a NY midnight: its stake is in flight at the midnight (F.tables), R + ΔF = 0 each side", async () => {
  const q = await db(rows());
  const r = await EF.computeSpan(["2026-12-06", "2026-12-07"], { q });
  // 12-06: R = -100,000 (the bet) - 40,000 (the seat); at its close 140,000 at the tables
  assert.deepEqual(fx(r.docs.get("2026-12-06")), [-140000, 0, 140000, 140000, 0]);
  // 12-07: R = +100,000 (the House leg) + 40,000 (rake 1,000 + cash-out 39,000)
  assert.deepEqual(fx(r.docs.get("2026-12-07")), [140000, 140000, 0, -140000, 0]);
});

test("the midnight at a span's edge: the round read whole by its key prefix", async () => {
  const q = await db(rows());
  const a = await EF.computeSpan(["2026-12-06"], { q });
  assert.deepEqual(fx(a.docs.get("2026-12-06")), [-140000, 0, 140000, 140000, 0]);
  const b = await EF.computeSpan(["2026-12-07"], { q });
  assert.deepEqual(fx(b.docs.get("2026-12-07")), [140000, 140000, 0, -140000, 0]);
});

test("a stake never settled stays at the table (the casino's owed / in play), every leg of a settled round nets out", async () => {
  const q = await db([["W", "cbj:t9:r5:u1:bet:1", "u1", "blackjack bet", M - 20000, -7000]]);
  const r = await EF.computeSpan(["2026-12-06", "2026-12-07"], { q });
  assert.deepEqual(fx(r.docs.get("2026-12-06")), [-7000, 0, 7000, 7000, 0]);
  assert.deepEqual(fx(r.docs.get("2026-12-07")), [0, 7000, 7000, 0, 0]);
});
