// Tests for econflows.js (1.99app econ flows): the casino tables' in-flight verdict against the server's per-day cache and the tables'
// own state. A closed day is computed once, shortly after its New York midnight, when every unsettled round of it is still live - its
// doc keeps the unsettled rounds it decided on (doc._ct) and is recomputed once one's verdict changed: a round that never settled turns
// Unexplained, a dropped one that settled later counts again. A payout kept owed at the table is in play; a blackjack table betting /
// idle has finished its round_no. A temp database (dbUtils), getDays / serve and computeSpan, the module's clock set per step.
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-tables-cache.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "econflows-tables-cache-test-")));
delete process.env.STAGING;
process.env.ECONFLOWS_JOB = "0";
const { runQuery } = require(path.join(repo, "dbUtils"));
const EF = require(path.join(repo, "econflows"));
const JF = require(path.join(repo, "jackpotflows"));

const H = 3600000, DAY = 24 * H;
const at = (ms) => { EF._setClock(() => ms); EF._resetLive(); };
/** rows: [W|H, key, uid | spinId, ms, amount] */
async function put(rows) {
  for (const r of rows) {
    if (r[0] === "W") {
      await runQuery("INSERT INTO transactions VALUES (?, ?, 'casino', ?, ?)", [r[1], r[2], r[4], JF.sqlTs(r[3])]);
      await runQuery("UPDATE users SET points_balance = points_balance + ? WHERE userId = ?", [r[4], r[2]]);
    } else await runQuery("INSERT INTO jackpot_rakes VALUES (?, ?, NULL, ?, ?)", [r[1], r[2], r[4], JF.sqlTs(r[3])]);
  }
}
const table = (id, state) => runQuery("INSERT OR REPLACE INTO casino_tables (id, game, status, state) VALUES (?, 'bj', 'open', ?)", [id, JSON.stringify(state)]);
const RU = (x) => [x.recon.residual, x.recon.unexplained_site, x.recon.inflight_site.parts.casino_tables];

test.before(async () => {
  await runQuery("CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT, class TEXT, points_balance INTEGER DEFAULT 0)");
  await runQuery("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL, timestamp DATETIME)");
  await runQuery("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL, timestamp DATETIME)");
  await runQuery("CREATE TABLE wheel_spins (spinId TEXT PRIMARY KEY, result TEXT)");
  await runQuery("CREATE TABLE casino_tables (id TEXT PRIMARY KEY, game TEXT NOT NULL, status TEXT NOT NULL, room TEXT, host TEXT, state TEXT NOT NULL, rev INTEGER DEFAULT 0, created INTEGER, updated INTEGER)");
  await runQuery("INSERT INTO users (userId, username, class, points_balance) VALUES ('u1', 'test-one', 'pleb', 1000000), ('u2', 'test-two', 'pleb', 1000000)");
  // every family cut over before the test days: full days, so the residual and Unexplained are numbers
  for (const t of ["pools_meta", "escrow_meta", "stash_meta", "gangs_meta", "capital_meta"]) {
    await runQuery(`CREATE TABLE ${t} (key TEXT PRIMARY KEY, value TEXT)`);
    await runQuery(`INSERT INTO ${t} (key, value) VALUES ('imported', ?)`, [JSON.stringify({ at: Date.parse("2027-01-01T00:00:00Z") })]);
  }
  await EF.init();
});
test.after(() => EF._setClock(null));

test("a round live at the nightly compute that never settles: the cached day turns Unexplained once it is no longer live", async () => {
  const D1 = "2027-05-03", D2 = "2027-05-04", M = JF.nyMidnight(D2);
  // a 70,000 stake whose House leg never lands; on D2 a payout with no House leg (60,000 created)
  await put([["W", "cbj:t1:r5:u1:bet:1", "u1", M - 9 * H, -70000]]);
  await put([["W", "cbj:t1:r6:u2:bet:1", "u2", M + 22 * H, -60000], ["W", "cbj:t1:r6:u2:pay", "u2", M + 22 * H + 10000, 120000]]);
  at(M + 31 * 60000);
  assert.deepEqual(RU((await EF.getDays([D1])).docs[0]), [-70000, 0, 70000], "live at the nightly compute: in flight");
  at(JF.nyMidnight(JF.nextDay(D2)) + 31 * 60000);
  assert.deepEqual(RU((await EF.getDays([D2])).docs[0]), [60000, 0, -60000]);
  at(M + 3 * DAY);
  const s = await EF.serve({ from: D1, to: D2 });
  assert.deepEqual(s.days.map(RU), [[-70000, -70000, 0], [60000, 60000, 0]], "no longer live: Unexplained on its own day");
  assert.deepEqual([s.range.recon.residual, s.range.recon.unexplained_site], [-10000, -10000]);
});

test("a round dropped while stale that settles later: the cached day counts it again, the range sums to 0", async () => {
  const D1 = "2027-05-10", D4 = "2027-05-13", M = JF.nyMidnight("2027-05-11");
  await put([["W", "cbj:t2:r2:u1:bet:1", "u1", M - 2 * H, -45000]]);
  at(M + 2 * DAY);
  assert.deepEqual(RU((await EF.getDays([D1])).docs[0]), [-45000, -45000, 0]);
  await put([["H", "cbj:t2:r2:house+", "cbj:t2:r2", JF.nyMidnight(D4) + 3 * H, 45000]]);
  at(JF.nyMidnight(D4) + 3 * DAY);
  const s = await EF.serve({ from: D1, to: D4 });
  assert.deepEqual(RU(s.days[0]), [-45000, 0, 45000]);
  assert.deepEqual(RU(s.days[3]), [45000, 0, -45000]);
  assert.deepEqual([s.range.recon.residual, s.range.recon.unexplained_site], [0, 0]);
});

test("a dropped round whose newest leg moves later without settling it: the cached day is recomputed, served = fresh", async () => {
  const D1 = "2027-06-01", D5 = "2027-06-05";
  await put([["W", "cbj:t5:r4:u1:bet:1", "u1", JF.nyMidnight(D1) + 15 * H, -1000]]);
  at(JF.nyMidnight(D1) + 3 * DAY);                                    // D1 cached while the round is stale: dropped
  await EF.getDays([D1]);
  await put([["H", "cbj:t5:r4:house+", "cbj:t5:r4", JF.nyMidnight(D5) + 10 * H, 400]]);   // a partial House leg, days later
  at(JF.nyMidnight(JF.nextDay(D5)) + 31 * 60000);                     // the nightly compute: D5 only
  await EF.getDays([D5]);
  at(JF.nyMidnight(D5) + 5 * DAY);
  const s = await EF.serve({ from: D1, to: D5 });
  const fresh = await EF.computeSpan(s.days.map((x) => x.day));
  const fu = [...fresh.docs.values()].map((v) => v.recon.unexplained_site);
  assert.deepEqual(s.days.map((x) => x.recon.unexplained_site), fu, "every served day equals a fresh compute");
  assert.equal(s.range.recon.unexplained_site, -600, "the imbalance (-1,000 + 400) counts once");
});

test("the table's state: a payout kept owed is in play; a blackjack table betting / idle has finished its round_no", async () => {
  const D = "2027-05-20", M = JF.nyMidnight("2027-05-21");
  // round 3 at t3: the player won (House -60,000), the 120,000 payout refused and owed; the table plays on (round 9)
  await put([["W", "cbj:t3:r3:u1:bet:1", "u1", M - 2 * H, -60000], ["H", "cbj:t3:r3:house-", "cbj:t3:r3", M - 2 * H + 10000, -60000]]);
  await table("t3", { eng: { round_no: 9, phase: "player" }, owed: { "cbj:t3:r3:u1:pay": { uid: "u1", amount: 120000, round: 3, kind: "payout" } } });
  at(M + 5 * DAY);
  assert.deepEqual(RU((await EF.computeSpan([D])).docs.get(D)), [-120000, 0, 120000], "owed at the table: in flight");
  await table("t3", { eng: { round_no: 9, phase: "player" }, owed: {} });
  assert.deepEqual(RU((await EF.computeSpan([D])).docs.get(D)), [-120000, -120000, 0], "nothing owed any more and never settled: Unexplained");
  // round 5 at t4, finished unbalanced (bet 40,000, paid 80,000, no House leg); the table idle / betting on round_no 5 (next bets: r6)
  const E = "2027-05-25", N = JF.nyMidnight("2027-05-26");
  await put([["W", "cbj:t4:r5:u2:bet:1", "u2", N - 2 * H, -40000], ["W", "cbj:t4:r5:u2:pay", "u2", N - 2 * H + 10000, 80000]]);
  at(N + 5 * DAY);
  for (const [phase, rn, inPlay] of [["idle", 5, false], ["betting", 5, false], ["player", 5, true], ["betting", 4, true]]) {
    await table("t4", { eng: { round_no: rn, phase } });
    assert.deepEqual(RU((await EF.computeSpan([E])).docs.get(E)), inPlay ? [40000, 0, -40000] : [40000, 40000, 0], `${phase} on round_no ${rn}`);
  }
});

test("an unbalanced round across a midnight, a Hold'em table closed unbalanced: Unexplained is the imbalance, on the day it ended", async () => {
  const D1 = "2027-06-07", D2 = "2027-06-08", M = JF.nyMidnight(D2);
  // bet 70,000 20 s before the midnight, paid 140,000 30 s after it, its House leg never lands: 70,000 created
  await put([["W", "cbj:t6:r8:u1:bet:1", "u1", M - 20000, -70000], ["W", "cbj:t6:r8:u1:pay", "u1", M + 30000, 140000]]);
  at(M + 5 * DAY);
  let r = (await EF.computeSpan([D1, D2])).docs;
  assert.deepEqual([RU(r.get(D1)), RU(r.get(D2))], [[-70000, 0, 70000], [140000, 70000, -70000]]);
  // a Hold'em table over 3 days: buy-in 40,000, a rake of 500 each day, a cash-out of 38,700 (200 too many), closed
  const E1 = "2027-06-14", E2 = "2027-06-15", E3 = "2027-06-16", m2 = JF.nyMidnight(E2), m3 = JF.nyMidnight(E3);
  await put([["W", "chm:h5:u2:buy:1", "u2", m2 - 3 * H, -40000], ["H", "chm:h5:h1:rake", "chm:h5:h1", m2 - 2 * H, 500],
             ["H", "chm:h5:h2:rake", "chm:h5:h2", m2 + 10 * H, 500], ["H", "chm:h5:h3:rake", "chm:h5:h3", m3 + 8 * H, 500],
             ["W", "chm:h5:u2:out:2", "u2", m3 + 9 * H, 38700]]);
  await runQuery("INSERT INTO casino_tables (id, game, status, state) VALUES ('h5', 'holdem', 'closed', '{}')");
  at(m3 + 5 * DAY);
  r = (await EF.computeSpan([E1, E2, E3])).docs;
  assert.deepEqual([E1, E2, E3].map((d) => RU(r.get(d))), [[-39500, 0, 39500], [500, 0, -500], [39200, 200, -39000]]);
});
