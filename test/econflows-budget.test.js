// Tests for econflows.js (1.99app econ flows) on the incentive budget's own write paths (policy/budget.js with the site owning the
// budget, booted by test/fixtures/budget-harness.js): each payout is measured as the change it makes to today's New York day.
//   * a spend with no destination (turf_income: the turf tips Pepe adds to a business till) paid from the incentive pool, and the
//     same spend routed to the House: Pepe-local, never Paid to players - R does not move and Pepe-local in grows by the amount;
//     a no-destination spend whose flow is paid to players (the launchpad welcome) stays Paid to players
//   * a casino tournament's guarantee payout (casino/mttbudget.js payInTx -> budget legs, wallet type "tournament guarantee"): the
//     incentive pool's casino_tables reward - no unclassified row, no supply gap
// pools.js stamps legs with the wall clock and jackpot_rakes rows take CURRENT_TIMESTAMP, so the day measured is the real today.
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-budget.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const H = require("./fixtures/budget-harness");

H.setProcess("econflows-budget-test");
process.env.ECONFLOWS_JOB = "0";
const repo = path.resolve(__dirname, "..");
let X, B, EF, JF, R, MB;

test.before(async () => {
  X = await H.boot(repo);
  // econflows reads bonus_winners by its timestamp and joins the House rows to wheel_spins: the tables as dbUtils.js creates them
  await X.runQuery("DROP TABLE bonus_winners");
  await X.runQuery(`CREATE TABLE bonus_winners (bonusId TEXT PRIMARY KEY, type TEXT NOT NULL, userId TEXT NOT NULL, transactionId TEXT NOT NULL,
                    amount INTEGER NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await X.runQuery(`CREATE TABLE IF NOT EXISTS wheel_spins (spinId TEXT PRIMARY KEY, userId TEXT, type TEXT, result TEXT, payout INTEGER,
                    transactionId TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  B = X.R("policy", "budget");
  EF = X.R("econflows");
  JF = X.R("jackpotflows");
  R = X.R("econflows-rules");
  MB = X.R("casino", "mttbudget");
  EF._setWarn(() => {});
  await B.init();
  await X.owner("site");
});

const FIELDS = ["R", "pepeIn", "pepeOut", "paid", "gap", "unclassified", "unmapped"];
const figures = (d) => ({ R: d._r, pepeIn: d.recon.pepe_in, pepeOut: d.recon.pepe_out, paid: d.players.tot.paid, gap: d.recon.supply.gap,
                          unclassified: d.recon.unclassified.n, unmapped: d.recon.unmapped_flows.n });
/** run() between two computes of today's New York day -> {res, doc (after), d: the change in each figure}. */
async function measure(run) {
  for (let i = 0; ; i++) {
    const day = JF.nyDay(Date.now());
    const before = figures((await EF.computeSpan([day])).docs.get(day));
    const res = await run();
    const doc = (await EF.computeSpan([day])).docs.get(day);
    if (JF.nyDay(Date.now()) !== day && i === 0) continue;       // New York midnight fell in between: once more on the new day
    const after = figures(doc);
    return { res, doc, day, d: Object.fromEntries(FIELDS.map((k) => [k, after[k] - before[k]])) };
  }
}
const tip = (key) => B.spend(H.spendBody({ key, flow: "turf_income", amount: 7000, why: "turf tips", dest: { kind: "none", tag: "turf tips" } }));
/** a vault's rows ([cp, cpKey, cat, name, in, out, n]) that match -> {in, out} */
const row = (doc, holder, pred) => doc.vaults[holder].rows.filter((r) => pred({ cp: r[0], cat: r[2], name: r[3] }))
  .reduce((s, r) => ({ in: s.in + r[4], out: s.out + r[5] }), { in: 0, out: 0 });

test("a spend with no destination (turf tips), from the incentive pool and from the House, is Pepe-local: R 0, Pepe-local in = the amount", async () => {
  assert.notEqual(R.cpSide(R.flowCat("turf_income").cp), "players", "turf_income is not a flow paid to players");
  const inc = await measure(() => tip("turf-tip:test-incentives"));
  assert.deepEqual([inc.res.status, inc.res.json.state, inc.res.json.vault], [200, "paid", "incentives"], JSON.stringify(inc.res.json));
  assert.deepEqual(inc.d, { R: 0, pepeIn: 7000, pepeOut: 0, paid: 0, gap: 0, unclassified: 0, unmapped: 0 }, "from the incentive pool");
  assert.deepEqual(row(inc.doc, "incentives", (r) => r.cp === "pepe" && r.name === "turf_income"), { in: 0, out: 7000 }, "the pool's leg goes to Pepe-local");

  await X.ES.putSettings({ pat_routes: { turf_income: [["jackpot", 100]] } });
  const house = await measure(() => tip("turf-tip:test-house"));
  assert.deepEqual([house.res.status, house.res.json.state, house.res.json.vault], [200, "paid", "jackpot"], JSON.stringify(house.res.json));
  assert.deepEqual(house.d, { R: 0, pepeIn: 7000, pepeOut: 0, paid: 0, gap: 0, unclassified: 0, unmapped: 0 }, "from the House");
  assert.deepEqual(row(house.doc, "house", (r) => r.cp === "pepe" && r.name === "funded: turf_income"), { in: 0, out: 7000 }, "the House row goes to Pepe-local");

  // a no-destination spend whose flow is paid to players (the wallet credit is the caller's): still Paid to players
  assert.equal(R.cpSide(R.flowCat("launchpad_welcome").cp), "players");
  const lpw = await measure(() => X.tx(async () => {
    await X.R("ledger").postOrThrow("u2", 1500, "🚀 Pad welcome: p/padone", { transactionId: "lpw-u2", source: "launchpad" });
    return B.spendInTx({ key: "lpw-u2", flow: "launchpad_welcome", group: "launchpad", amount: 1500, debitOnly: true, why: "launchpad welcome", via: "launchpad" });
  }));
  assert.equal(lpw.res.ok, true, JSON.stringify(lpw.res));
  assert.deepEqual(lpw.d, { R: 0, pepeIn: 0, pepeOut: 0, paid: 1500, gap: 0, unclassified: 0, unmapped: 0 }, "the launchpad welcome");
});

test("a casino tournament's guarantee payout is the incentive pool's casino_tables reward: no unclassified row, no supply gap", async () => {
  assert.deepEqual(R.walletClass("tournament guarantee", 6000, {}), { cat: "casino_tables", side: "vault" });
  const m = await measure(() => X.tx(() => MB.payInTx({ key: "tny:t-test:overlay", group: "roomgames", legs: [{ userId: "u1", amount: 6000 }],
                                                        ref: "t-test", why: "tournament #1 guarantee", no: 1, now: Date.now() })));
  assert.deepEqual(m.res, { ok: true });
  assert.deepEqual(m.d, { R: 0, pepeIn: 0, pepeOut: 0, paid: 6000, gap: 0, unclassified: 0, unmapped: 0 });
  assert.deepEqual(row(m.doc, "incentives", (r) => r.cp === "players" && r.cat === "casino_tables"), { in: 0, out: 6000 }, "paid to players out of the incentive pool");
  assert.deepEqual(m.doc.players.src.filter((x) => x[1] === "casino_tables").map((x) => x.slice(0, 4)), [["incentives", "casino_tables", 6000, 0]],
                   "players by source: the incentive pool's casino tables");
});
