// Tests for econflows.js (1.99app econ flows) on the lotto service's own write paths (lotto/service.js on the temp site of
// test/fixtures/budget-harness.js): each change is measured as the change it makes to today's New York day (and the next).
//   * a purchase: the wallet's "lotto-tickets" debit is Taken by the House (<key>:house, spinId lotto:T<d>) and the pot (<key>:pot)
//   * a draw copied from another database (a staging refresh: deploy/keep-staging-tables.js DRAW_SCRUB), voided by the tick
//     (retireCopies -> voidCopy): each purchase's "lotto-refund" credit is Paid by the House (<key>:house:refund) and the pot
//     (<key>:pot:refund, "lotto refunds") - R does not move, nothing goes to "unknown", no supply gap (the pot's refund legs were
//     booked to ("unknown", "lotto", "other"): R = the voided purchases' pot shares)
// lotto_pot rows take the service's clock (the wall clock here) and jackpot_rakes rows CURRENT_TIMESTAMP, so the day measured is the real today.
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-lotto.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const H = require("./fixtures/budget-harness");

H.setProcess("econflows-lotto-test");
process.env.ECONFLOWS_JOB = "0";
const repo = path.resolve(__dirname, "..");
let X, EF, JF, LS, K;

test.before(async () => {
  X = await H.boot(repo);
  // econflows reads bonus_winners by its timestamp and joins the House rows to wheel_spins: the tables as dbUtils.js creates them
  await X.runQuery("DROP TABLE bonus_winners");
  await X.runQuery(`CREATE TABLE bonus_winners (bonusId TEXT PRIMARY KEY, type TEXT NOT NULL, userId TEXT NOT NULL, transactionId TEXT NOT NULL,
                    amount INTEGER NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await X.runQuery(`CREATE TABLE IF NOT EXISTS wheel_spins (spinId TEXT PRIMARY KEY, userId TEXT, type TEXT, result TEXT, payout INTEGER,
                    transactionId TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  EF = X.R("econflows");
  JF = X.R("jackpotflows");
  LS = X.R("lotto", "service");
  K = X.R("deploy", "keep-staging-tables");
  EF._setWarn(() => {});
  LS._S.hooks.updateLevel = async () => {};
  await X.runQuery("UPDATE users SET points_balance = 10000000");
  await LS.boot({ tick: false });
  await LS.setSetting("lotto_backend", "1", "test");
  await LS.tick();                                         // opens draw #1
});
test.after(() => LS.stop());

const FIELDS = ["R", "paid", "taken", "gap", "unknown", "unclassified", "unmapped"];
const unknownOut = (d) => Object.values(d.vaults).reduce((s, v) => s + (v.rows || []).filter((r) => r[0] === "unknown").reduce((t, r) => t + r[4] + r[5], 0), 0);
const figures = (d) => ({ R: d._r, paid: d.players.tot.paid, taken: d.players.tot.taken, gap: d.recon.supply.gap, unknown: unknownOut(d),
                          unclassified: d.recon.unclassified.n, unmapped: d.recon.unmapped_flows.n });
/** run() ONCE between two computes of today's New York day and the next -> {res, docs (after: today, the next day), d: the change
 *  in each figure over the two days}. If New York midnight falls while it runs, its rows land on either day and the two days'
 *  sum is still the change - nothing runs twice. */
async function measure(run) {
  const day = JF.nyDay(Date.now()), days = [day, JF.nextDay(day)];
  const both = async () => { const r = (await EF.computeSpan(days)).docs; return days.map((d) => r.get(d)); };
  const total = (docs) => Object.fromEntries(FIELDS.map((k) => [k, docs.reduce((s, x) => s + figures(x)[k], 0)]));
  const before = total(await both());
  const res = await run();
  const docs = await both();
  const after = total(docs);
  return { res, docs, d: Object.fromEntries(FIELDS.map((k) => [k, after[k] - before[k]])) };
}
/** the vault's rows ([cp, cpKey, cat, name, in, out, n]) that match, over the measured days -> {in, out} */
const row = (docs, holder, pred) => docs.flatMap((doc) => doc.vaults[holder] ? doc.vaults[holder].rows : [])
  .filter((r) => pred({ cp: r[0], cat: r[2], name: r[3] })).reduce((s, r) => ({ in: s.in + r[4], out: s.out + r[5] }), { in: 0, out: 0 });
const PURCHASES = [["u1", 3, "lt:t-a"], ["u2", 1, "lt:t-b"], ["u3", 50, "lt:t-c"]];       // 54 tickets: 54,000 = 21,600 pot + 32,400 House

test("a lotto purchase is Taken by the House and the pot: R 0, no unknown", async () => {
  const m = await measure(async () => {
    for (const [uid, n, key] of PURCHASES) assert.equal((await LS.buy({ uid, name: uid, via: "web" }, { quick: n }, key)).ok, true);
  });
  assert.deepEqual(m.d, { R: 0, paid: 0, taken: 54000, gap: 0, unknown: 0, unclassified: 0, unmapped: 0 });
  assert.deepEqual(row(m.docs, "lotto", (r) => r.cp === "players" && r.name === "lotto pot"), { in: 21600, out: 0 });
});

test("a copied draw voided (staging refresh -> retireCopies -> voidCopy): the pot shares back are Paid to players, R 0, nothing unknown", async () => {
  const D = (await X.getQuery("SELECT draw FROM lotto_draws WHERE state = 'selling'"))[0].draw;
  const m = await measure(async () => {
    await X.runQuery(K.DRAW_SCRUB.find((s) => s.table === "lotto_draws").sql.replace(/\bmain\./g, "") + " AND draw = ?", [D]);
    return LS.retireCopies();
  });
  assert.equal(m.res.voided, 1, JSON.stringify(m.res));
  // the three keyed rows per purchase voidCopy writes
  const n = async (sql) => (await X.getQuery(sql))[0];
  assert.deepEqual(await n("SELECT COUNT(*) AS n, SUM(points) AS s FROM transactions WHERE type = 'lotto-refund'"), { n: 3, s: 54000 });
  assert.deepEqual(await n("SELECT COUNT(*) AS n, SUM(amount) AS s FROM lotto_pot WHERE moveId LIKE '%:pot:refund'"), { n: 3, s: -21600 });
  assert.deepEqual(await n("SELECT COUNT(*) AS n, SUM(amount) AS s FROM jackpot_rakes WHERE jackpotId LIKE '%:house:refund'"), { n: 3, s: -32400 });
  assert.deepEqual(m.d, { R: 0, paid: 54000, taken: 0, gap: 0, unknown: 0, unclassified: 0, unmapped: 0 }, "the void");
  assert.deepEqual(row(m.docs, "lotto", (r) => r.cp === "players" && r.name === "lotto refunds"), { in: 0, out: 21600 }, "the pot's refund leg");
  assert.deepEqual(row(m.docs, "house", (r) => r.cp === "players" && r.cat === "lotto"), { in: 32400, out: 32400 }, "the House: the purchases' shares in, the refunds out");
  assert.deepEqual(m.docs.flatMap((doc) => doc.recon.by_cat).filter((x) => x[0] === "lotto"), [], "lotto reconciles");
});

test("a jackpot share whose winner's account is gone goes back to the pot: Taken back from the players' side, R 0, nothing unknown", async () => {
  // the rows lotto/service.js pay() writes: the pot pays the whole jackpot (<spin>:jp), one winner is credited, the other's credit is
  // refused and its share returns to the pot ("<spin>:win:<uid>:lotto-jackpot:return")
  const m = await measure(async () => {
    const t = Date.now();
    await X.runQuery("INSERT INTO lotto_pot (moveId, draw, amount, why, created) VALUES ('lotto:T99:jp', 99, -10000, 'jackpot', ?)", [t]);
    await X.runQuery(`INSERT INTO transactions (transactionId, userId, type, points, timestamp)
                      VALUES ('lotto:T99:win:u1:lotto-jackpot', 'u1', 'lotto-jackpot', 6000, CURRENT_TIMESTAMP)`);
    await X.runQuery("UPDATE users SET points_balance = points_balance + 6000 WHERE userId = 'u1'");
    await X.runQuery("INSERT INTO lotto_pot (moveId, draw, amount, why, created) VALUES ('lotto:T99:win:u2:lotto-jackpot:return', 99, 4000, 'unpaid jackpot returned', ?)", [t + 1]);
  });
  assert.deepEqual(m.d, { R: 0, paid: 10000, taken: 4000, gap: 0, unknown: 0, unclassified: 0, unmapped: 0 });
  assert.deepEqual(row(m.docs, "lotto", (r) => r.cp === "players" && r.name === "lotto jackpot"), { in: 4000, out: 10000 });
});
