// Tests for econflows.js (1.99app econ flows) on two shapes an older Pepe wrote before the site ran them (the prod-shape fixture,
// then a few rows of each on days after its window):
//   * an UNKEYED routed charge (before Pepe 1.99apq): its House leg's jackpot-adjust source is "pepe", its pad leg
//     ("rv-<pad>-<seq>:in", via pepe) names the flow. A Camfrog blackjack loss routed House / pad reconciles (R = 0); a "pepe" House
//     credit with no sibling (or one more than 1 s away) stays Pepe-local, and so does one beside a paid command's pad leg (only a
//     key-family route's leg is a sibling) or beside a route that named its own House leg (a 1.99apq route keeps its leg)
//   * Pepe's weekly waterfall (pepe_vaults._vault_leg, before policy/apply.js): the House's share of each "wf-<eid>-house-<x>" transfer
//     is his own jackpot-adjust (bot:<uuid>, logged "waterfall stakers" / "waterfall fed" / "waterfall incentives") whose other half
//     is the keyed "wf-…:in" leg of a stash / the Reserve / the incentive pool. Paired by the ref "vl:<key>:out", else (a "ja-<hex>"
//     ref) by kind, amount and time - booked like the site's own waterfall (House -> stashes "treasury: waterfall stakers"): R 0,
//     no unknown, no supply gap. A "waterfall stakers" adjust with no stash half stays Pepe-local
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-pepe-era.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "econflows-pepe-era-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.ECONFLOWS_JOB = "0";
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const FX = require(path.join(__dirname, "fixtures", "econflows-prod-shape"));
const EF = require(path.join(repo, "econflows"));
const at = FX.at, sqlTs = FX.sqlTs;

let n = 0, uid = 0;
async function T(user, type, points, ms) {
  await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES (?, ?, ?, ?, ?)", [`zo-${++n}`, user, type, points, sqlTs(ms)]);
  await runQuery("UPDATE users SET points_balance = points_balance + ? WHERE userId = ?", [points, user]);
}
async function MV(key, flow, legs, ms) {
  await runQuery("INSERT INTO pool_moves (key, kind, flow, why, via, ts, net, legs, result) VALUES (?, 'move', ?, ?, 'pepe', ?, ?, ?, NULL)",
                 [key, flow, flow, ms, legs.reduce((s, l) => s + l[1], 0), JSON.stringify(legs)]);
  for (let i = 0; i < legs.length; i++) {
    const [p, a] = legs[i];
    const cur = (await getQuery("SELECT balance FROM pools WHERE key = ?", [p]))[0];
    const after = (cur ? cur.balance : 0) + a;
    await runQuery("INSERT INTO pool_move_legs (move_key, i, pool, amount, after, ts) VALUES (?, ?, ?, ?, ?, ?)", [key, i, p, a, after, ms]);
    await runQuery("INSERT INTO pools (key, label, balance, updated) VALUES (?, NULL, ?, 0) ON CONFLICT(key) DO UPDATE SET balance = excluded.balance", [p, after]);
  }
}
/** a stash's vault leg (Pepe's waterfall credit) */
async function SM(key, sid, amount, ms) {
  await runQuery("INSERT INTO stash_moves (key, stash_id, kind, amount, txid, via, ts, result) VALUES (?, ?, 'vault', ?, NULL, 'waterfall stakers', ?, ?)",
                 [key, sid, amount, ms, JSON.stringify({ ok: true })]);
  await runQuery("UPDATE stashes SET balance = balance + ? WHERE id = ?", [amount, sid]);
}
/** the House row (bot:<uuid>) and its bot_credit_log row 300 ms later, as botcredits.js writes them (ref: Pepe's, else a "ja-<hex>") */
async function HOUSE(amount, source, ms, ref) {
  const sid = `bot:5f0c2d9e-0000-4000-8000-${String(++uid).padStart(12, "0")}`;
  await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount, timestamp) VALUES (?, ?, NULL, ?, ?)", [`zo-j${uid}`, sid, amount, sqlTs(ms)]);
  await runQuery(`INSERT INTO bot_credit_log (ref, ts, endpoint, userId, type, amount, source, outcome) VALUES (?, ?, 'jackpot-adjust', NULL, 'house', ?, ?, 'ok')`,
                 [ref || `ja-${"0".repeat(28)}${String(uid).padStart(4, "0")}`, ms + 300, amount, source]);
}
/** one Pepe-run waterfall week: the House's stakers (stash 1, 2, ...), Fed and incentive shares, and the bank's stakers' share */
async function WEEK(eid, t, { stk, fed, inc, bank = 0, vl }) {
  const ref = (k) => (vl ? `vl:wf-${eid}-${k}:out` : null);
  for (let i = 0; i < stk.length; i++) {
    await HOUSE(-stk[i], "waterfall stakers", t + 1000 * i, ref(`house-stk-${i + 1}`));
    await SM(`wf-${eid}-house-stk-${i + 1}:in`, String(i % 2 + 1), stk[i], t + 1000 * i + 400);
  }
  await HOUSE(-fed, "waterfall fed", t + 5000, ref("house-fed"));
  await MV(`wf-${eid}-house-fed:in`, "waterfall fed", [["reserve", fed]], t + 5400);
  await HOUSE(-inc, "waterfall incentives", t + 6000, ref("house-inc"));
  await MV(`wf-${eid}-house-inc:in`, "waterfall incentives", [["incentives", inc]], t + 6400);
  if (bank) {
    await MV(`wf-${eid}-bank-stk-1:out`, "waterfall stakers", [["bank", -bank]], t + 7000);
    await SM(`wf-${eid}-bank-stk-1:in`, "1", bank, t + 7100);
  }
}
const D1 = "2027-02-01", D2 = "2027-02-02", D3 = "2027-02-03", D4 = "2027-02-04";
// a "vl:" week run at Monday 04:00Z = Sunday 23:00 New York (EST): its New York day is the Sunday; a "ja-" week on the Monday
const WA = "2027-02-07", WB = "2027-02-15", WC = "2027-02-10";

test.before(async () => {
  await FX.build({ runQuery, getQuery });
  await EF.init();
  EF._setWarn(() => {});
  EF._setClock(() => Date.parse("2027-02-20T20:00:00Z"));
  // D1: an older bot's Camfrog blackjack round - u1 bets 1,000 and wins 2,000 (profit drawn: "blackjack_payout"), u2 loses 5,000 and
  // 10,000 (two routed losses, the House legs unsourced "pepe": 4,940 / 9,880, the pad legs 60 / 120 within 500 ms)
  let ms = at(D1, 21);
  for (const [u, type, pts] of [["u1", "blackjack-bet", -1000], ["u2", "blackjack-bet", -5000], ["u2", "blackjack-bet", -10000],
                                ["u1", "blackjack-payout", 2000]]) { await T(u, type, pts, ms); ms += 1000; }
  await HOUSE(4940, "pepe", ms);
  await MV(`rv-pad-a-9801:in`, "blackjack_losses", [["room:pad-a", 60]], ms + 500);
  ms += 5000;
  await HOUSE(9880, "pepe", ms);
  await MV(`rv-pad-a-9802:in`, "blackjack_losses", [["room:pad-a", 120]], ms + 200);
  await HOUSE(-1000, "blackjack_payout", ms + 5000);
  // D2: a Pepe-local "pepe" House credit (no route sibling) and one whose only candidate pad leg is 5 s away: both Pepe-local
  ms = at(D2, 12);
  await HOUSE(3000, "pepe", ms);
  await HOUSE(1000, "pepe", ms + 60000);
  await MV(`rv-pad-a-9803:in`, "blackjack_losses", [["room:pad-a", 12]], ms + 65300);
  // D3: a Pepe-local "pepe" House credit 300 ms from a paid command's pad leg ("ask", not a key-family flow): no sibling
  ms = at(D3, 12);
  await HOUSE(2500, "pepe", ms);
  await MV(`rv-pad-a-9804:in`, "ask", [["room:pad-a", 25]], ms + 600);
  // D4: a 1.99apq route (u2 loses 5,000: its House leg named "blackjack_losses", its pad leg beside it) and a Pepe-local "pepe"
  // House credit 400 ms later: the route's own leg is never the "pepe" credit's sibling
  ms = at(D4, 12);
  await T("u2", "blackjack-bet", -5000, ms - 1000);
  await HOUSE(4940, "blackjack_losses", ms);
  await MV(`rv-pad-a-9805:in`, "blackjack_losses", [["room:pad-a", 60]], ms + 200);
  await HOUSE(3000, "pepe", ms + 400);
  // the waterfall weeks
  await WEEK("W2027-02-08", Date.parse("2027-02-08T04:00:20Z"), { stk: [12000, 3000], fed: 20000, inc: 20001, bank: 500, vl: true });
  await WEEK("W2027-02-15", Date.parse("2027-02-15T05:00:20Z"), { stk: [5000, 5000], fed: 8000, inc: 8000, vl: false });
  // WC: a "waterfall stakers" adjust with no stash half
  await HOUSE(-700, "waterfall stakers", at(WC, 12));
});

const day = async (d) => (await EF.serve({ from: d, to: d })).days[0];
const recon = (d) => [d.recon.residual, d.recon.unexplained_site, d.recon.supply.gap, d.recon.by_cat];
const unknownRows = (d) => Object.values(d.vaults).flatMap((v) => (v.rows || []).filter((r) => r[0] === "unknown"));
const edges = (d) => d.matrix.filter((m) => m[0] === "house" || m[0] === "unknown");

test("an older bot's unsourced routed House legs pair with their pad leg: R = 0, booked as the players' blackjack_losses", async () => {
  const d = await day(D1);
  assert.deepEqual(d.vaults.house.rows, [["players", "", "casino_tables", "blackjack_losses", 14820, 0, 2],
                                         ["players", "", "casino_tables", "blackjack_payout", 0, 1000, 1]]);
  assert.deepEqual([d.recon.residual, d.recon.by_cat, d.recon.pepe_in, d.recon.pepe_out, d.recon.supply.gap], [0, [], 0, 0, 0]);
  assert.equal(d.players.tot.net, -14000, "u1 won 1,000, u2 lost 15,000");
});

test("a \"pepe\" House credit with no route sibling within 1 s stays Pepe-local", async () => {
  const d = await day(D2);
  assert.deepEqual(d.vaults.house.rows, [["pepe", "", "other", "pepe adjust: pepe", 4000, 0, 2]]);
  assert.equal(d.recon.pepe_out, 4000);
  assert.equal(d.recon.supply.gap, 0);
});

test("a \"pepe\" House credit beside a paid command's pad leg stays Pepe-local (only a key-family route's leg is a sibling)", async () => {
  const d = await day(D3);
  assert.deepEqual(d.vaults.house.rows, [["pepe", "", "other", "pepe adjust: pepe", 2500, 0, 1]]);
  assert.equal(d.recon.pepe_out, 2500);
  assert.equal(d.recon.supply.gap, 0);
});

test("a \"pepe\" House credit beside a route that named its own House leg stays Pepe-local; the route keeps its leg (R = 0)", async () => {
  const d = await day(D4);
  assert.deepEqual(d.vaults.house.rows, [["players", "", "casino_tables", "blackjack_losses", 4940, 0, 1],
                                         ["pepe", "", "other", "pepe adjust: pepe", 3000, 0, 1]]);
  assert.deepEqual([d.recon.residual, d.recon.by_cat, d.recon.pepe_out, d.recon.supply.gap], [0, [], 3000, 0]);
});

// the waterfall rows of the House's table, as [cp, cpKey, cat, name, in, out, n] sorted by name
const wfRows = (d) => d.vaults.house.rows.filter((r) => /waterfall/.test(r[3])).sort((a, b) => a[3].localeCompare(b[3]));
const POLICY_WEEK = "2026-11-22";      // the fixture's waterfall week the site ran (policy/apply.js)

test("Pepe's waterfall week (\"vl:\" refs): the House pays the stakers, the Fed and the incentives like the site's own - R 0, no unknown", async () => {
  const d = await day(WA);
  assert.deepEqual(recon(d), [0, 0, 0, []]);
  assert.deepEqual(unknownRows(d), []);
  assert.deepEqual(wfRows(d), [["stashes", "", "treasury", "treasury: waterfall stakers", 0, 15000, 2],
                               ["vault", "reserve", "treasury", "waterfall fed", 0, 20000, 1],
                               ["vault", "incentives", "treasury", "waterfall incentives", 0, 20001, 1]]);
  assert.deepEqual(wfRows(d).map((r) => r.slice(0, 4)), wfRows(await day(POLICY_WEEK)).map((r) => r.slice(0, 4)), "the site's own week's rows");
  assert.deepEqual(edges(d), [["house", "incentives", 20001], ["house", "reserve", 20000], ["house", "stashes", 15000]]);
  assert.deepEqual(d.players.treasury, { in: 15500, by: { "waterfall stakers": 500, "treasury: waterfall stakers": 15000 } },
                   "the House's 15,000 and the bank's keyed 500");
  assert.deepEqual([d.recon.pepe_in, d.recon.pepe_out], [0, 0], "none of it is Pepe-local");
});

test("Pepe's older waterfall week (\"ja-\" refs, equal shares): paired by kind, amount and time - R 0, no unknown", async () => {
  const d = await day(WB);
  assert.deepEqual(recon(d), [0, 0, 0, []]);
  assert.deepEqual(unknownRows(d), []);
  assert.deepEqual(wfRows(d), [["stashes", "", "treasury", "treasury: waterfall stakers", 0, 10000, 2],
                               ["vault", "reserve", "treasury", "waterfall fed", 0, 8000, 1],
                               ["vault", "incentives", "treasury", "waterfall incentives", 0, 8000, 1]]);
  assert.deepEqual(edges(d), [["house", "stashes", 10000], ["house", "incentives", 8000], ["house", "reserve", 8000]]);
  assert.deepEqual(d.players.treasury, { in: 10000, by: { "treasury: waterfall stakers": 10000 } });
  assert.deepEqual([d.recon.pepe_in, d.recon.pepe_out], [0, 0]);
});

test("a \"waterfall stakers\" House adjust with no stash half stays Pepe-local", async () => {
  const d = await day(WC);
  assert.deepEqual(recon(d), [0, 0, 0, []]);
  assert.deepEqual(d.vaults.house.rows, [["pepe", "", "treasury", "pepe adjust: waterfall stakers", 0, 700, 1]]);
  assert.deepEqual(edges(d), [["house", "pepe", 700]]);
  assert.equal(d.recon.pepe_in, 700);
  assert.equal(d.players.treasury.in, 0);
});
