// Offline tests for jackpotflows.js (1.99gx): the House's site-side flows per America/New_York day for
// Pepe's vault flow table.
//   * classification: wheel stake / reseed / prize / refund, web blackjack, funded rewards, store boosts,
//     admin + Pepe's own (bot) adjustments, untagged legacy rows
//   * NY day boundaries (EDT 04:00 UTC, EST 05:00 UTC)
//   * open/close are the balance at the NY midnights; conservation: close - open == every row of the day
//   * a reseed whose spin was staked before the range is still a reseed (lookback)
//   * funding.takeFunds tags its House rows "fund:<flow>"
//   * the bot route needs the bot token
//   1.99app vault flows (the split report, {split: 1}):
//   * the staking cut-off's House rows (capital/vaults.js -> capital/core.js legs) leave in / out for staking: the rows
//     before 1.99app (spinId "capital:vaults", the kind from jackpotId + pool_moves) and the new "capital:vaults:<why>" ones
//   * the markets' capital rows stay income ("capital: <flow>"); the waterfall's "policy:" rows go to treasury; "fed:" rows
//     are site flows named by their tag; untagged.by groups what is left by spinId prefix (escrow:* stays untagged)
//   * without split the answer is the 1.99gx one, value for value (the same fixture, deep-equal)
//   * pools: staking / treasury from pool_move_legs per NY day, key validation, unknown keys left out
//   * pools: open / close = each pool's balance at the NY midnights (review VF-1 / R3-1), so in summer a cut-off leg at
//     04:00:05 UTC (00:00:05 New York) lands on the same day in the balance change and in the staking column
//   * 1.99app econ flows (A1): a capital "vaults" move whose why is the v1 "protocol dividend" or a "vault top-up" (the Reserve
//     topping a vault up) is the Treasury's - "treasury: protocol dividend" / "treasury: vault top-up" - in the House rows (old
//     and new) and in the pools section, never staking
//   NODE_PATH=G:/PATV/node_modules node --test test/jackpot-flows.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jackpot-flows-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.SECRET_KEY = "test-secret";
process.env.TWITCH_BOT_TOKEN = "bot-token";
const express = require("express");
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const JF = require(path.join(repo, "jackpotflows"));
const F = require(path.join(repo, "funding"));

let n = 0;
async function rake(spinId, amount, ts) {
  await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount, timestamp) VALUES (?, ?, ?, ?, ?)",
                 ["j" + (++n), spinId, "u1", amount, ts]);
}
async function spin(id, result = "SETTLED", type = "public") {
  await runQuery("INSERT INTO wheel_spins (spinId, userId, type, result) VALUES (?, 'u1', ?, ?)", [id, type, result]);
}
const sum = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);

let base, server;
test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, points_balance INTEGER DEFAULT 0)`);
  await runQuery(`CREATE TABLE wheel_spins (spinId TEXT PRIMARY KEY, userId TEXT, type TEXT, result TEXT, payout INTEGER,
                  segment_index INTEGER, jackpot_pct INTEGER, transactionId TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await runQuery(`CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL,
                  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  // before the range: the opening balance (and a stake whose reseed lands on 10-07)
  await rake("bot:seed", 10000000, "2026-10-01 12:00:00");
  await spin("s0");
  await rake("s0", 5000, "2026-10-07 03:30:00");            // 10-06 23:30 NY: the stake (in the lookback)
  // 10-07 (NY) = 2026-10-07 04:00 .. 2026-10-08 04:00 UTC
  await rake("s0", -400000, "2026-10-07 04:00:05");         // its jackpot prize, after midnight
  await rake("s0", 120000, "2026-10-07 04:00:06");          // v1 reseed back to the floor
  await spin("s1"); await rake("s1", 5000, "2026-10-07 10:00:00"); await rake("s1", -2700, "2026-10-07 10:00:30");
  await spin("s2", "SETTLED", "gold"); await rake("s2", 5000, "2026-10-07 11:00:00"); await rake("s2", -46000, "2026-10-07 11:00:20");
  await spin("s3", "FAILED"); await rake("s3", 5000, "2026-10-07 12:00:00"); await rake("s3", -5000, "2026-10-07 12:05:00");
  await rake("bj:t1", 2000, "2026-10-07 13:00:00");
  await rake("bj:t2", -4000, "2026-10-07 13:01:00");
  await rake(null, 1000, "2026-10-07 13:02:00");            // a pre-1.99gx blackjack wager
  await rake("fund:levelup", -300, "2026-10-07 14:00:00");
  await rake("shop-order:7", 25000, "2026-10-07 15:00:00");
  await rake("admin:x", 50000, "2026-10-07 16:00:00");
  await rake("bot:y", 77777, "2026-10-07 17:00:00");        // Pepe's own: he logs it himself
  await rake("bot:z", -11111, "2026-10-07 18:00:00");
  await rake("0b7c-legacy-uuid", 999, "2026-10-07 19:00:00");
  await spin("s4"); await rake("s4", 5000, "2026-10-08 03:59:59");    // still 10-07 in New York
  // 10-08 (NY)
  await rake("s4", -5350, "2026-10-08 04:00:00");           // its prize: 10-08
  await rake("bot:w", 1, "2026-10-08 20:00:00");
  // 10-09: nothing at all
  const app = express();
  app.use(express.json());
  JF.register(app, { isBotToken: (t) => t === "bot-token" });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server && server.close());
const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json() }));

test("NY day boundaries: EDT midnight is 04:00 UTC, EST midnight 05:00 UTC", () => {
  assert.equal(new Date(JF.nyMidnight("2026-10-07")).toISOString(), "2026-10-07T04:00:00.000Z");
  assert.equal(new Date(JF.nyMidnight("2027-01-15")).toISOString(), "2027-01-15T05:00:00.000Z");
  assert.equal(new Date(JF.nyMidnight("2026-11-01")).toISOString(), "2026-11-01T04:00:00.000Z");   // DST ends at 02:00 that day
  assert.equal(new Date(JF.nyMidnight("2026-11-02")).toISOString(), "2026-11-02T05:00:00.000Z");
  assert.equal(JF.nyDay(Date.UTC(2026, 9, 8, 3, 59, 59)), "2026-10-07");
  assert.equal(JF.nyDay(Date.UTC(2026, 9, 8, 4, 0, 0)), "2026-10-08");
  assert.equal(JF.nextDay("2026-12-31"), "2027-01-01");
});

test("each row is named by what made it; Pepe's own rows are kept apart", async () => {
  const [d7, d8, d9] = await JF.summary("2026-10-07", "2026-10-09");
  assert.equal(d7.day, "2026-10-07");
  assert.equal(d7.spins, 4, "s1, s2, s3, s4 staked on 10-07 (s0 was staked the day before)");
  assert.deepEqual(d7.in, { "wheel reseeds": 120000, "wheel spins": 20000, "web blackjack": 3000, "store boosts": 25000,
                            "admin (website)": 50000 });
  assert.deepEqual(d7.out, { "wheel prizes": 400000 + 2700 + 46000, "wheel refunds": 5000, "web blackjack": 4000,
                             "funded: levelup": 300 });
  assert.deepEqual(d7.bot, { in: 77777, out: 11111 });
  assert.deepEqual(d7.untagged, { in: 999, out: 0 });
  assert.equal(d8.spins, 0);
  assert.deepEqual(d8.out, { "wheel prizes": 5350 });
  assert.deepEqual(d8.bot, { in: 1, out: 0 });
  assert.deepEqual(d9.in, {}); assert.deepEqual(d9.out, {});
});

test("open/close are the balance at the NY midnights, and every day conserves", async () => {
  const days = await JF.summary("2026-10-07", "2026-10-09");
  assert.equal(days[0].open, 10000000 + 5000, "everything before 10-07 00:00 NY");
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    const net = sum(d.in) - sum(d.out) + d.bot.in - d.bot.out + d.untagged.in - d.untagged.out;
    assert.equal(d.close - d.open, net, `${d.day} conserves`);
    if (i) assert.equal(d.open, days[i - 1].close, "a day opens where the last closed");
  }
  const total = (await getQuery("SELECT SUM(amount) AS t FROM jackpot_rakes"))[0].t;
  assert.equal(days[2].close, total);
  const one = await JF.summary("2026-10-08", "2026-10-08");
  assert.equal(one[0].open, days[1].open);
  assert.equal(one[0].close, days[1].close);
});

test("ranges are checked", async () => {
  await assert.rejects(JF.summary("2026-10-09", "2026-10-07"), /range/);
  await assert.rejects(JF.summary("2026-01-01", "2026-12-31"), /range/);
  await assert.rejects(JF.summary("yesterday", "2026-10-07"), /range/);
});

test("the route needs the bot token and answers the range", async () => {
  assert.equal((await post("/api/g/vault/jackpot-flows", { password: "nope", from: "2026-10-07", to: "2026-10-08" })).status, 403);
  assert.equal((await post("/api/g/vault/jackpot-flows", { from: "2026-10-07", to: "2026-10-08" })).status, 403);
  const r = await post("/api/g/vault/jackpot-flows", { password: "bot-token", from: "2026-10-07", to: "2026-10-08" });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.tz, "America/New_York");
  assert.deepEqual(r.body.days.map((d) => d.day), ["2026-10-07", "2026-10-08"]);
  assert.equal(r.body.days[0].in["wheel spins"], 20000);
  const bad = await post("/api/g/vault/jackpot-flows", { password: "bot-token", from: "2026-10-09", to: "2026-10-01" });
  assert.equal(bad.status, 400);
});

test("funding.takeFunds tags a House-paid reward fund:<flow>", async () => {
  F.sync({ reserve: 0, flows: { levelup: "jackpot" } });
  assert.equal(await F.takeFunds("levelup", 123, "u1", "level up"), true);
  const r = await getQuery("SELECT spinId, amount FROM jackpot_rakes WHERE amount = -123");
  assert.deepEqual(r.map((x) => [x.spinId, x.amount]), [["fund:levelup", -123]]);
});

// ── 1.99app vault flows: the split report ──
// The prod evidence (amounts only). NY day 2026-11-22 = 2026-11-22 05:00 .. 2026-11-23 05:00 UTC (EST): the 04:00 UTC cut-off
// and the weekly waterfall land on the NY day before.
const C = require(path.join(repo, "capital", "core"));
const P = require(path.join(repo, "pools"));
const rakeId = (jackpotId, spinId, amount, ts) =>
  runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount, timestamp) VALUES (?, ?, NULL, ?, ?)", [jackpotId, spinId, amount, ts]);
// a pool move as pools.js / policy/apply.js record it: one pool_moves row + its pool_move_legs (ts = ms)
async function poolMove(key, { flow, why, via = "capital", kind = "capital" }, legs, iso) {
  const ts = Date.parse(iso);
  await runQuery(`INSERT INTO pool_moves (key, kind, flow, why, via, ts, net, legs, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}')`,
                 [key, kind, flow, why, via, ts, legs.reduce((s, l) => s + l[1], 0), JSON.stringify(legs)]);
  for (let i = 0; i < legs.length; i++) {
    await runQuery("INSERT INTO pool_move_legs (move_key, i, pool, amount, after, ts) VALUES (?, ?, ?, ?, 0, ?)", [key, i, legs[i][0], legs[i][1], ts]);
  }
}
// capital/core.js legs() for real (a House leg -> jackpot_rakes, the rest -> pools), then moved onto a fixture instant
async function capLegs(mk, list, flow, why, sqlTime) {
  await C.tx(() => C.legs(mk, list, { kind: "capital", flow, why }));
  await runQuery("UPDATE jackpot_rakes SET timestamp = ? WHERE jackpotId LIKE ?", [sqlTime, `cap-${mk}-%`]);
  await runQuery("UPDATE pool_move_legs SET ts = ? WHERE move_key = ?", [Date.parse(sqlTime.replace(" ", "T") + "Z"), mk]);
}
let seeded = null;
const seedNov = () => seeded || (seeded = (async () => {
  await P.init();
  for (const [k, b] of [["bank", 5000000], ["mm", 1000000], ["reserve", 10000000], ["vaultfloat", 10000000], ["incentives", 0], ["fortknox", 1000000]]) {
    await runQuery("INSERT INTO pools (key, label, balance, updated) VALUES (?, NULL, ?, 0)", [k, b]);
  }
  // ── 11-22 (NY): the House ──
  await spin("s10"); await rake("s10", 5000, "2026-11-22 15:00:00"); await rake("s10", -2000, "2026-11-22 15:00:30");
  await rakeId("cap-cap:buy:k1-0", "capital:market_buy", 1200, "2026-11-22 18:00:00");          // markets fee (before 1.99app)
  await rakeId("fed-vl1:in", "fed:vault fed loan", 500000, "2026-11-22 19:00:00");              // fed/service.js leg
  await rakeId("esc-w12-0", "escrow:W12", 3000, "2026-11-22 20:00:00");                         // Pepe logs his escrow fees
  await rakeId("esc-w12-1", "escrow:W12", -1000, "2026-11-22 20:05:00");
  await rakeId("dl-1:house", "acctdel:inactive", 700, "2026-11-22 20:10:00");
  await rakeId("legacy-2", "0b7c-legacy-uuid-2", 999, "2026-11-22 20:20:00");
  await rakeId("ba-1", "bot:adj", 10000, "2026-11-22 21:00:00");
  // the 04:00 UTC staking cut-off (pre-1.99app rows: spinId exactly "capital:vaults")
  await rakeId("cap-cap:vt:q146-house-0", "capital:vaults", -4067409, "2026-11-23 04:00:01");    // auto-vault withdraw -> a stash
  await rakeId("cap-cap:vt:q147-house-0", "capital:vaults", 3150000, "2026-11-23 04:00:02");     // auto deposits from vaultfloat
  await rakeId("cap-cap:vt:q148-house-0", "capital:vaults", 1050000, "2026-11-23 04:00:03");
  await rakeId("cap-cap:vt:vt149-0", "capital:vaults", -1329650, "2026-11-23 04:00:04");         // House -> bank, auto rebalance
  await rakeId("cap-cap:vt:vt150-0", "capital:vaults", 63393, "2026-11-23 04:00:05");            // bank -> House
  await rakeId("pol-wf-2026-11-23-house-inc:out", "policy:waterfall incentives", -327077, "2026-11-23 04:00:13");   // the waterfall
  // ── 11-23 (NY): more pre-1.99app staking rows ──
  await rakeId("cap-cap:vt:vt151-0", "capital:vaults", 25000, "2026-11-24 04:00:01");            // the floor top-up (pool_moves why)
  await rakeId("cap-cap:vt:vt154-0", "capital:vaults", -5000, "2026-11-24 04:00:02");            // no pool_moves row: a rebalance
  await rakeId("cap-cap:vt:div-house-1795000000-0", "capital:vaults", -30000, "2026-11-24 04:00:03");   // v1 protocol dividend
  // ── the pools' side (pool_moves + pool_move_legs) ──
  await poolMove("cap:vt:q147-hold", { flow: "vaults", why: "vault deposit" }, [["vaultfloat", 3150000]], "2026-11-22T14:00:00Z");
  await poolMove("cap:vt:q147-house", { flow: "vaults", why: "vault deposit" }, [["vaultfloat", -3150000]], "2026-11-23T04:00:02Z");
  await poolMove("cap:vt:q148-house", { flow: "vaults", why: "vault deposit" }, [["vaultfloat", -1050000]], "2026-11-23T04:00:03Z");
  await poolMove("cap:vt:vt149", { flow: "vaults", why: "auto rebalance" }, [["bank", 1329650]], "2026-11-23T04:00:04Z");
  await poolMove("cap:vt:vt150", { flow: "vaults", why: "auto rebalance" }, [["bank", -63393]], "2026-11-23T04:00:05Z");
  await poolMove("cap:vt:q152-bank", { flow: "vaults", why: "vault deposit" }, [["vaultfloat", -200000], ["bank", 200000]], "2026-11-23T04:00:06Z");
  await poolMove("cap:vt:q153-bank", { flow: "vaults", why: "vault withdrawal" }, [["bank", -50000]], "2026-11-23T04:00:07Z");
  const W = { via: "policy", kind: "move" };
  await poolMove("wf-2026-11-23-bank-stk-40:out", Object.assign({ flow: "waterfall stakers", why: "waterfall stakers" }, W), [["bank", -90000]], "2026-11-23T04:00:12Z");
  await poolMove("wf-2026-11-23-bank-loan:out", Object.assign({ flow: "vault fed loan repaid", why: "vault fed loan repaid" }, W), [["bank", -40000]], "2026-11-23T04:00:12Z");
  await poolMove("wf-2026-11-23-bank-loan:in", Object.assign({ flow: "vault fed loan repaid", why: "vault fed loan repaid" }, W), [["reserve", 40000]], "2026-11-23T04:00:12Z");
  await poolMove("wf-2026-11-23-bank-fed:out", Object.assign({ flow: "waterfall fed", why: "waterfall fed" }, W), [["bank", -250000]], "2026-11-23T04:00:13Z");
  await poolMove("wf-2026-11-23-bank-fed:in", Object.assign({ flow: "waterfall fed", why: "waterfall fed" }, W), [["reserve", 250000]], "2026-11-23T04:00:13Z");
  await poolMove("wf-2026-11-23-house-inc:in", Object.assign({ flow: "waterfall incentives", why: "waterfall incentives" }, W), [["incentives", 327077]], "2026-11-23T04:00:13Z");
  // not staking, not the weekly waterfall: the daily release's loan repayment, Pepe's own move, a market fee, an import leg
  await poolMove("tr-2026-11-23-fkover-loan:out", Object.assign({ flow: "vault fed loan repaid", why: "vault fed loan repaid" }, W), [["fortknox", -1000]], "2026-11-23T04:00:20Z");
  await poolMove("pepe-move-1", { flow: "waterfall fed", why: "waterfall fed", via: "pepe", kind: "move" }, [["bank", -7]], "2026-11-22T12:00:00Z");
  await poolMove("cap:buy:k1", { flow: "market_buy", why: "markets fees (M12)" }, [["mm", 300]], "2026-11-22T18:00:00Z");
  await runQuery("INSERT INTO pool_move_legs (move_key, i, pool, amount, after, ts) VALUES ('import:x', 0, 'bank', 999, 999, ?)", [Date.parse("2026-11-22T12:00:00Z")]);
  // NY midnight (EST 05:00 UTC) on the pools' side
  await poolMove("cap:vt:vt156", { flow: "vaults", why: "auto rebalance" }, [["bank", 11]], "2026-11-23T04:59:59.999Z");   // still 11-22
  await poolMove("cap:vt:vt155", { flow: "vaults", why: "vault top-up" }, [["reserve", -13], ["bank", 13]], "2026-11-23T05:00:00.000Z");   // 11-23
  await poolMove("cap:vt:vt151", { flow: "vaults", why: "vault top-up" }, [["reserve", -25000]], "2026-11-24T04:00:01Z");
  await poolMove("cap:vt:div-house-1795000000", { flow: "vaults", why: "protocol dividend" }, [["reserve", 30000]], "2026-11-24T04:00:03Z");
  // ── 11-29 (NY): rows written by capital/core.js legs() itself (1.99app: "capital:<flow>:<why>") ──
  await capLegs("cap:vt:q160-house", [{ pool: "vaultfloat", amount: -600000 }, { pool: "jackpot", amount: 600000 }], "vaults", "vault deposit", "2026-11-30 04:00:01");
  await capLegs("cap:vt:q161-house", [{ pool: "jackpot", amount: -75000 }], "vaults", "vault withdrawal", "2026-11-30 04:00:02");
  await capLegs("cap:vt:vt162", [{ pool: "reserve", amount: -25000 }, { pool: "jackpot", amount: 25000 }], "vaults", "vault top-up", "2026-11-30 04:00:03");
  await capLegs("cap:vt:vt163", [{ pool: "jackpot", amount: -40000 }, { pool: "mm", amount: 40000 }], "vaults", "auto rebalance", "2026-11-30 04:00:04");
  await capLegs("cap:sell:k2", [{ pool: "mm", amount: -800 }, { pool: "jackpot", amount: 800 }], "market_sell", "markets fees (M12)", "2026-11-30 03:00:00");
  await rakeId("pol-wf-2026-11-30-house-fed:out", "policy:waterfall fed", -1168908, "2026-11-30 04:00:11");
  await rakeId("fed-mint-x:in", "fed:fed-mint", 2000000, "2026-11-29 12:00:00");
})());
const net = (o) => sum((o || {}).in) - sum((o || {}).out);
// a pool's days with the staking / treasury columns alone (open / close have their own tests)
const colsDay = (x) => ({ staking: x.staking, treasury: x.treasury });
const cols = (per) => Object.fromEntries(Object.entries(per).map(([d, x]) => [d, colsDay(x)]));


test("capital/core.js legs(): a House leg's spinId is capital:<flow>:<why>, at most 80 characters", async () => {
  assert.equal(C.houseSpinId("vaults", "vault deposit"), "capital:vaults:vault deposit");
  assert.equal(C.houseSpinId("vaults", null), "capital:vaults");
  assert.equal(C.houseSpinId(null, "market seed"), "capital:market seed");
  assert.equal(C.houseSpinId(null, null), "capital:move");
  const long = C.houseSpinId("vaults", "x".repeat(200));
  assert.equal(long.length, 80);
  assert.ok(long.startsWith("capital:vaults:xxx"));
  await seedNov();
  const r = await getQuery("SELECT jackpotId, spinId, amount FROM jackpot_rakes WHERE jackpotId LIKE 'cap-cap:vt:q16%' OR jackpotId LIKE 'cap-cap:vt:vt16%' OR jackpotId = 'cap-cap:sell:k2-0' ORDER BY rowid");
  assert.deepEqual(r.map((x) => [x.jackpotId, x.spinId, x.amount]), [
    ["cap-cap:vt:q160-house-0", "capital:vaults:vault deposit", 600000],
    ["cap-cap:vt:q161-house-0", "capital:vaults:vault withdrawal", -75000],
    ["cap-cap:vt:vt162-0", "capital:vaults:vault top-up", 25000],
    ["cap-cap:vt:vt163-0", "capital:vaults:auto rebalance", -40000],
    ["cap-cap:sell:k2-0", "capital:market_sell:markets fees (M12)", 800]]);
  // a House-only leg (a withdrawal paid to a stash) records no pool move; one with a pool leg does
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM pool_moves WHERE key = 'cap:vt:q161-house'"))[0].n, 0);
  assert.deepEqual(await getQuery("SELECT flow, why, via FROM pool_moves WHERE key = 'cap:vt:vt163'"), [{ flow: "vaults", why: "auto rebalance", via: "capital" }]);
});

test("split: the staking cut-off leaves in / out (pre-1.99app rows), the waterfall is treasury, fed rows are named", async () => {
  await seedNov();
  const [d22, d23] = await JF.summary("2026-11-22", "2026-11-23", { split: 1 });
  assert.equal(d22.day, "2026-11-22");
  assert.equal(d22.spins, 1);
  assert.deepEqual(d22.in, { "wheel spins": 5000, "capital: market_buy": 1200, "vault fed loan": 500000 });
  assert.deepEqual(d22.out, { "wheel prizes": 2000 });
  assert.deepEqual(d22.bot, { in: 10000, out: 0 });
  // the five prod amounts: q146-house -4,067,409, q147-house +3,150,000, q148-house +1,050,000, vt149 -1,329,650, vt150 +63,393
  assert.deepEqual(d22.staking, { in: { "vault deposits": 3150000 + 1050000, "vault rebalances": 63393 },
                                  out: { "vault withdrawals": 4067409, "vault rebalances": 1329650 } });
  assert.equal(net(d22.staking), -4067409 + 3150000 + 1050000 - 1329650 + 63393);
  assert.deepEqual(d22.treasury, { in: {}, out: { "treasury: waterfall incentives": 327077 } });
  // never untagged: what's left is escrow (Pepe logs those fees), an account deletion and a row with no prefix
  assert.deepEqual(d22.untagged, { in: 3000 + 700 + 999, out: 1000, by: { escrow: 2000, acctdel: 700, noprefix: 999 } });
  // the vt<n> kind comes from its pool_moves row: a top-up (1.99app A1: the Treasury's); none at all = a rebalance; the v1
  // dividend (cap:vt:div-*) is the Treasury's too
  assert.deepEqual(d23.staking, { in: {}, out: { "vault rebalances": 5000 } });
  assert.deepEqual(d23.untagged, { in: 0, out: 0, by: {} });
  assert.deepEqual([d23.in, d23.out, d23.treasury], [{}, {}, { in: { "treasury: vault top-up": 25000 }, out: { "treasury: protocol dividend": 30000 } }]);
});

test("split: rows written by capital/core.js legs() (capital:vaults:<why>); market fees stay income", async () => {
  await seedNov();
  const [d29] = await JF.summary("2026-11-29", "2026-11-29", { split: true });
  assert.deepEqual(d29.staking, { in: { "vault deposits": 600000 }, out: { "vault withdrawals": 75000, "vault rebalances": 40000 } });
  assert.deepEqual(d29.in, { "capital: market_sell": 800, "fed-mint": 2000000 });
  assert.deepEqual(d29.out, {});
  assert.deepEqual(d29.treasury, { in: { "treasury: vault top-up": 25000 }, out: { "treasury: waterfall fed": 1168908 } }, "A1: a Reserve top-up is the Treasury's");
  assert.deepEqual(d29.untagged, { in: 0, out: 0, by: {} });
});

test("split: every day still conserves, and the untagged prefixes add up", async () => {
  await seedNov();
  const days = await JF.summary("2026-11-20", "2026-11-30", { split: 1 });
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    const all = net(d) + d.bot.in - d.bot.out + d.untagged.in - d.untagged.out + net(d.staking) + net(d.treasury);
    assert.equal(d.close - d.open, all, `${d.day} conserves`);
    assert.equal(sum(d.untagged.by), d.untagged.in - d.untagged.out, `${d.day} untagged.by`);
    if (i) assert.equal(d.open, days[i - 1].close);
  }
  // Pepe's Website for the House (change - every itemised flow - staking - treasury) is only the untagged rows now
  const d = days.find((x) => x.day === "2026-11-22");
  const website = (d.close - d.open) - (net(d) + d.bot.in - d.bot.out) - net(d.staking) - net(d.treasury);
  assert.equal(website, 3000 - 1000 + 700 + 999);
});

test("A1: protocol dividends and Reserve top-ups of the vaults are the Treasury's, never staking", () => {
  assert.equal(JF.stakingName("vault deposit"), "vault deposits");
  assert.equal(JF.stakingName("auto rebalance"), "vault rebalances");
  assert.deepEqual(JF.vaultsKind("protocol dividend"), { kind: "treasury", name: "treasury: protocol dividend" });
  assert.deepEqual(JF.vaultsKind("vault top-up"), { kind: "treasury", name: "treasury: vault top-up" });
  assert.deepEqual(JF.vaultsKind("vault withdrawal"), { kind: "staking", name: "vault withdrawals" });
  assert.deepEqual(JF.vaultsKind("vault deposit refund"), { kind: "staking", name: "vault: vault deposit refund" });
  const kind = (spinId, jid, amount = -5) => { const c = JF.classify({ spinId, jid, amount }, new Set(), { split: true, whyOf: new Map() }); return [c.kind, c.name]; };
  assert.deepEqual(kind("capital:vaults:protocol dividend"), ["treasury", "treasury: protocol dividend"]);
  assert.deepEqual(kind("capital:vaults:vault top-up", "cap-cap:vt:vt9-0", 5), ["treasury", "treasury: vault top-up"]);
  assert.deepEqual(kind("capital:vaults", "cap-cap:vt:div-house-1795000000-0"), ["treasury", "treasury: protocol dividend"], "a v1 dividend row with no pool_moves row");
  assert.deepEqual(kind("capital:vaults", "cap-cap:vt:vt9-0"), ["staking", "vault rebalances"]);
  assert.deepEqual(kind("capital:vaults:auto rebalance"), ["staking", "vault rebalances"]);
});

// what 1.99gx (before the split) answered for this fixture - the no-split answer must not change by a single value
const NOSPLIT_1122 = [
  { day: "2026-11-22", open: 9827316, close: 8884472, spins: 1, in: { "wheel spins": 5000 },
    out: { "wheel prizes": 2000, "treasury: waterfall incentives": 327077 }, bot: { in: 10000, out: 0 }, untagged: { in: 4769292, out: 5398059 } },
  { day: "2026-11-23", open: 8884472, close: 8874472, spins: 0, in: {}, out: {}, bot: { in: 0, out: 0 }, untagged: { in: 25000, out: 35000 } }];
const NOSPLIT_1129 = [
  { day: "2026-11-29", open: 8874472, close: 10216364, spins: 0, in: {}, out: { "treasury: waterfall fed": 1168908 }, bot: { in: 0, out: 0 },
    untagged: { in: 2625800, out: 115000 } }];

test("without split the answer is exactly the 1.99gx one", async () => {
  await seedNov();
  assert.deepEqual(await JF.summary("2026-11-22", "2026-11-23"), NOSPLIT_1122);
  assert.deepEqual(await JF.summary("2026-11-29", "2026-11-29"), NOSPLIT_1129);
  assert.deepEqual(await JF.summary("2026-11-29", "2026-11-29", { split: false }), NOSPLIT_1129);
  // and over the HTTP route, byte for byte (pools are ignored without split)
  for (const extra of [{}, { split: 0 }, { pools: ["bank"] }]) {
    const r = await fetch(base + "/api/g/vault/jackpot-flows", { method: "POST", headers: { "content-type": "application/json" },
                                                               body: JSON.stringify(Object.assign({ password: "bot-token", from: "2026-11-22", to: "2026-11-23" }, extra)) });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), JSON.stringify({ ok: true, tz: "America/New_York", from: "2026-11-22", to: "2026-11-23", days: NOSPLIT_1122 }));
  }
});

test("pools: staking and the weekly waterfall from pool_move_legs, per NY day", async () => {
  await seedNov();
  const p = await JF.poolFlows("2026-11-22", "2026-11-23", ["bank", "vaultfloat", "reserve", "incentives", "mm", "fortknox", "jackpot", "nope"]);
  assert.deepEqual(Object.keys(p), ["bank", "vaultfloat", "reserve", "incentives", "mm", "fortknox"], "known site pools only, never the House");
  const E = { staking: { in: {}, out: {} }, treasury: { in: {}, out: {} } };
  assert.deepEqual(cols(p.bank), {
    // vt149's counter-leg + a rebalance at 04:59:59.999 UTC (still 11-22 in New York); not Pepe's own move or an import leg
    "2026-11-22": { staking: { in: { "vault rebalances": 1329650 + 11, "vault deposits": 200000 }, out: { "vault rebalances": 63393, "vault withdrawals": 50000 } },
                    treasury: { in: {}, out: { "treasury: waterfall stakers": 90000, "treasury: vault fed loan repaid": 40000, "treasury: waterfall fed": 250000 } } },
    "2026-11-23": { staking: { in: {}, out: {} }, treasury: { in: { "treasury: vault top-up": 13 }, out: {} } } });     // 05:00:00.000 UTC = 11-23
  assert.deepEqual(colsDay(p.vaultfloat["2026-11-22"]), { staking: { in: { "vault deposits": 3150000 }, out: { "vault deposits": 3150000 + 1050000 + 200000 } },
                                                          treasury: { in: {}, out: {} } });
  assert.deepEqual(colsDay(p.vaultfloat["2026-11-23"]), E);
  assert.deepEqual(cols(p.reserve), {
    "2026-11-22": { staking: { in: {}, out: {} }, treasury: { in: { "treasury: vault fed loan repaid": 40000, "treasury: waterfall fed": 250000 }, out: {} } },
    "2026-11-23": { staking: { in: {}, out: {} }, treasury: { in: { "treasury: protocol dividend": 30000 }, out: { "treasury: vault top-up": 25000 + 13 } } } });
  assert.deepEqual(p.incentives["2026-11-22"].treasury, { in: { "treasury: waterfall incentives": 327077 }, out: {} });
  assert.deepEqual(cols(p.mm), { "2026-11-22": E, "2026-11-23": E }, "a market fee is not staking");
  assert.deepEqual(cols(p.fortknox), { "2026-11-22": E, "2026-11-23": E }, "the daily release is not the weekly waterfall");
  const q = await JF.poolFlows("2026-11-29", "2026-11-29", ["vaultfloat", "reserve", "mm"]);
  assert.deepEqual(q.vaultfloat["2026-11-29"].staking, { in: {}, out: { "vault deposits": 600000 } });
  assert.deepEqual(q.reserve["2026-11-29"].staking, { in: {}, out: {} });
  assert.deepEqual(q.reserve["2026-11-29"].treasury, { in: {}, out: { "treasury: vault top-up": 25000 } }, "A1: the Reserve top-up's Reserve leg");
  assert.deepEqual(q.mm["2026-11-29"].staking, { in: { "vault rebalances": 40000 }, out: {} });
});

test("pools: open / close are each pool's balance at the NY midnights (review VF-1 / R3-1)", async () => {
  await seedNov();
  const ks = ["bank", "vaultfloat", "reserve", "incentives", "mm", "fortknox"];
  const p = await JF.poolFlows("2026-11-22", "2026-11-23", ks);
  // bank: vt149's counter-leg (+1,329,650 at 04:00:04 UTC = 23:00:04 New York in winter) is in 11-22's balance change AND in
  // its staking column - and so is every other leg of that NY day (Pepe's own move, the import leg, the waterfall)
  assert.deepEqual([p.bank["2026-11-22"].open, p.bank["2026-11-22"].close, p.bank["2026-11-23"].open, p.bank["2026-11-23"].close],
                   [5000000 - 13 - (-7 + 999 + 1329650 - 63393 + 200000 - 50000 - 90000 - 40000 - 250000 + 11), 5000000 - 13, 5000000 - 13, 5000000]);
  // every pool: the balance now less every later leg; each day's change is that NY day's legs, whatever made them
  const legs = await getQuery("SELECT pool, amount, ts FROM pool_move_legs");
  const legSum = (f) => legs.filter(f).reduce((s, l) => s + l.amount, 0);
  const end = JF.nyMidnight("2026-11-24");
  for (const k of ks) {
    const per = p[k];
    const days = Object.keys(per);
    assert.deepEqual(days, ["2026-11-22", "2026-11-23"]);
    assert.equal(per["2026-11-23"].close, (await P.balance(k)) - legSum((l) => l.pool === k && l.ts >= end), `${k} closes at its balance less what came later`);
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      assert.equal(per[d].close - per[d].open, legSum((l) => l.pool === k && JF.nyDay(l.ts) === d), `${k} ${d}: the change is the day's legs`);
      if (i) assert.equal(per[d].open, per[days[i - 1]].close, `${k} ${d} opens where the day before closed`);
    }
  }
  // a shorter range reads the same balances, and so does the longest one (92 days: 92 NY-midnight buckets in one statement)
  const one = await JF.poolFlows("2026-11-23", "2026-11-23", ["bank"]);
  assert.deepEqual([one.bank["2026-11-23"].open, one.bank["2026-11-23"].close], [p.bank["2026-11-23"].open, p.bank["2026-11-23"].close]);
  const long = await JF.poolFlows("2026-08-24", "2026-11-23", ks);
  assert.equal(Object.keys(long.bank).length, 92);
  for (const k of ks) for (const d of ["2026-11-22", "2026-11-23"]) assert.deepEqual(long[k][d], p[k][d], `${k} ${d} over 92 days`);
  assert.equal(long.bank["2026-08-24"].open, long.bank["2026-11-22"].open, "nothing moved the bank before 11-22");
});

// a real pool move (capital/core.js legs -> pools.js applyLegs: the balance AND the legs), moved onto a fixture instant
async function realMove(mk, list, opts, iso) {
  await C.tx(() => C.legs(mk, list, Object.assign({ kind: "capital" }, opts)));
  const t = Date.parse(iso);
  await runQuery("UPDATE pool_move_legs SET ts = ? WHERE move_key = ?", [t, mk]);
  await runQuery("UPDATE pool_moves SET ts = ? WHERE key = ?", [t, mk]);
}

test("pools in summer: a 04:00:05 UTC cut-off leg is New York's new day in the balance AND in the staking / treasury columns", async () => {
  await seedNov();
  // EDT: 04:00 UTC is New York midnight (in winter it was 23:00 the day before)
  assert.equal(JF.nyDay(Date.parse("2027-07-15T04:00:05Z")), "2027-07-15");
  assert.equal(JF.nyDay(Date.parse("2026-11-23T04:00:04Z")), "2026-11-22");
  await realMove("cap:seed:sum1", [{ pool: "stakers", amount: 5000000 }], { flow: "fund", why: "seed" }, "2027-07-01T12:00:00Z");
  await realMove("pepe-move-sum2", [{ pool: "stakers", amount: -1000 }], { flow: "staking rewards", why: "payout", via: "pepe", kind: "move" }, "2027-07-15T03:59:59Z");
  await realMove("cap:vt:vt201", [{ pool: "stakers", amount: 1329650 }], { flow: "vaults", why: "auto rebalance" }, "2027-07-15T04:00:05Z");
  await realMove("wf-2027-07-15-stakers:in", [{ pool: "stakers", amount: 327077 }],
                 { flow: "waterfall stakers", why: "waterfall stakers", via: "policy", kind: "move" }, "2027-07-15T04:00:11Z");
  await realMove("pepe-move-sum3", [{ pool: "stakers", amount: 2500 }], { flow: "staking rewards", why: "refund", via: "pepe", kind: "move" }, "2027-07-16T15:00:00Z");
  await realMove("pepe-move-sum4", [{ pool: "stakers", amount: 7 }], { flow: "staking rewards", why: "refund", via: "pepe", kind: "move" }, "2027-07-20T12:00:00Z");
  assert.equal(await P.balance("stakers"), 5000000 - 1000 + 1329650 + 327077 + 2500 + 7);
  const p = await JF.poolFlows("2027-07-14", "2027-07-16", ["stakers"]);
  assert.deepEqual(p.stakers, {
    "2027-07-14": { open: 5000000, close: 4999000, staking: { in: {}, out: {} }, treasury: { in: {}, out: {} } },
    "2027-07-15": { open: 4999000, close: 4999000 + 1329650 + 327077,
                    staking: { in: { "vault rebalances": 1329650 }, out: {} }, treasury: { in: { "treasury: waterfall stakers": 327077 }, out: {} } },
    "2027-07-16": { open: 4999000 + 1329650 + 327077, close: 4999000 + 1329650 + 327077 + 2500,
                    staking: { in: {}, out: {} }, treasury: { in: {}, out: {} } } });
  // Pepe's organic net for the pool (change - staking - treasury): the cut-off and the waterfall cancel on the SAME day - no false
  // income on 07-14, no false shortfall on 07-15
  const organic = (d) => (d.close - d.open) - net(d.staking) - net(d.treasury);
  assert.deepEqual(Object.values(p.stakers).map(organic), [-1000, 0, 2500]);
  // a one-day range reads the same balances (the later legs come off the close)
  const one = await JF.poolFlows("2027-07-15", "2027-07-15", ["stakers"]);
  assert.deepEqual(one.stakers["2027-07-15"], p.stakers["2027-07-15"]);
});

test("pools on the DST start day (2027-03-14, 23 hours): the buckets follow New York's midnights", async () => {
  await seedNov();
  assert.equal(new Date(JF.nyMidnight("2027-03-14")).toISOString(), "2027-03-14T05:00:00.000Z");
  assert.equal(new Date(JF.nyMidnight("2027-03-15")).toISOString(), "2027-03-15T04:00:00.000Z");
  await realMove("cap:seed:dst1", [{ pool: "bingo", amount: 1000 }], { flow: "fund", why: "seed" }, "2027-03-14T04:30:00Z");      // 03-13 23:30 EST
  await realMove("pepe-move-dst2", [{ pool: "bingo", amount: 50 }], { flow: "bingo", why: "pot", via: "pepe", kind: "move" }, "2027-03-15T03:59:59Z");   // 03-14 23:59:59 EDT
  await realMove("cap:vt:q202-bingo", [{ pool: "bingo", amount: 20 }], { flow: "vaults", why: "vault deposit" }, "2027-03-15T04:00:05Z");   // 03-15 00:00:05 EDT
  const p = await JF.poolFlows("2027-03-14", "2027-03-15", ["bingo"]);
  assert.deepEqual(p.bingo, {
    "2027-03-14": { open: 1000, close: 1050, staking: { in: {}, out: {} }, treasury: { in: {}, out: {} } },
    "2027-03-15": { open: 1050, close: 1070, staking: { in: { "vault deposits": 20 }, out: {} }, treasury: { in: {}, out: {} } } });
});

test("pools: keys are checked, repeats dropped, at most 12", async () => {
  assert.deepEqual(JF.poolKeys(["bank", "Bank", "bank", "jackpot", "house", "casino", "a b", "", 7, null, "x".repeat(41), "room:abc", "x".repeat(40)]),
                   ["bank", "room:abc", "x".repeat(40)]);
  assert.equal(JF.poolKeys(Array.from({ length: 20 }, (_, i) => `p${i}`)).length, 12);
  assert.equal(JF.poolKeys("bank"), null);
  assert.deepEqual(await JF.poolFlows("2026-11-22", "2026-11-22", []), {});
  assert.deepEqual(await JF.poolFlows("2026-11-22", "2026-11-22", ["nope", "BANK"]), {});
  await assert.rejects(JF.poolFlows("2026-11-23", "2026-11-22", ["bank"]), /range/);
});

test("the route: split + pools", async () => {
  await seedNov();
  const r = await post("/api/g/vault/jackpot-flows", { password: "bot-token", from: "2026-11-22", to: "2026-11-22", split: 1,
                                                       pools: ["bank", "reserve", "jackpot", "nope", "NOT OK"] });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ["ok", "tz", "from", "to", "days", "pools"]);
  assert.deepEqual(Object.keys(r.body.pools), ["bank", "reserve"]);
  assert.equal(r.body.pools.bank["2026-11-22"].staking.in["vault rebalances"], 1329661);
  assert.deepEqual(Object.keys(r.body.pools.bank["2026-11-22"]), ["open", "close", "staking", "treasury"]);
  assert.deepEqual([r.body.pools.bank["2026-11-22"].open, r.body.pools.bank["2026-11-22"].close], [3962727, 4999987]);
  assert.deepEqual(r.body.days[0].staking.out, { "vault withdrawals": 4067409, "vault rebalances": 1329650 });
  assert.deepEqual(r.body.days[0].treasury.out, { "treasury: waterfall incentives": 327077 });
  const nop = await post("/api/g/vault/jackpot-flows", { password: "bot-token", from: "2026-11-22", to: "2026-11-22", split: true });
  assert.deepEqual(Object.keys(nop.body), ["ok", "tz", "from", "to", "days"], "split without pools: no pools section");
  assert.deepEqual(nop.body.days, r.body.days);
  assert.equal((await post("/api/g/vault/jackpot-flows", { password: "nope", split: 1, pools: ["bank"] })).status, 403);
});
