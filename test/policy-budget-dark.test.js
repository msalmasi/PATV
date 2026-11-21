// While Pepe owns the incentive week the budget service must be invisible: POST /spend records nothing, the sync adds no database write, and one
// fixed stretch of economy (the engines' Monday, website grants, a gang tick, the claim sweep) leaves every table exactly as it does without the
// budget code. PATV_BASE_DIR=<a checkout of the release before it> also compares with that real tree.
//   NODE_PATH=G:/PATV/node_modules node --test test/policy-budget-dark.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const H = require("./fixtures/budget-harness");

H.setProcess("policy-budget-dark");
const repo = path.resolve(__dirname, "..");
const scenario = path.join(__dirname, "fixtures", "budget-dark-scenario.js");
function run(dir, mode) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dark-out-")), "o.json");
  const r = spawnSync(process.execPath, [scenario, dir, out].concat(mode ? [mode] : []), { encoding: "utf8", env: process.env, timeout: 90000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(fs.readFileSync(out, "utf8"));
}

test("the same economy with and without the budget code: identical tables, identical engine results", () => {
  const real = run(repo), without = run(repo, "stub");
  assert.ok(real.tables.moves.length > 5, "the scenario moved points");
  assert.ok(real.tables.effects.some((e) => e.includes("week_share")), "the epoch left its share for Pepe");
  assert.ok(real.tables.claims.some((c) => c.includes("incentives:levelup")), "grants are claims for Pepe");
  assert.ok(real.tables.legs.some((l) => l.includes("turf-tick")), "the gang tick ran");
  assert.deepEqual(real.tables, without.tables);
  assert.deepEqual(real.results, without.results);
  if (process.env.PATV_BASE_DIR) {
    const base = run(process.env.PATV_BASE_DIR);
    assert.deepEqual(real.tables, base.tables);
    assert.deepEqual(real.results, base.results);
  }
});

let booted = null;
const bootOnce = async () => booted || (booted = await H.boot(repo));          // one temp site per process (its tables are created once)
test("with Pepe as the owner: /spend answers not_owner and writes nothing, /spend-status 'unknown', /week the shadow; the sync writes nothing", async () => {
  const X = await bootOnce();
  const B = X.R("policy", "budget");
  await B.init();
  const express = require("express");
  const app = express();
  app.use(express.json());
  B.register(app, { isBotToken: (t) => t === "bot", addUser: (req, res, next) => { const u = req.get("x-test-user"); if (u) req.user = { userId: u }; next(); } });
  await X.runQuery("UPDATE users SET class = 'Admin' WHERE userId = 'u3'");
  const server = app.listen(0);
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const post = (p, b) => fetch(url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.assign({ password: "bot" }, b)) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const snap = async () => JSON.stringify([await H.pointTables(X.db), await X.getQuery("SELECT COUNT(*) AS n FROM incentive_spends"), await X.getQuery("SELECT COUNT(*) AS n FROM incentive_settled"),
                                             await X.getQuery("SELECT COUNT(*) AS n FROM incentive_weeks"), await X.getQuery("SELECT COUNT(*) AS n FROM policy_sims")]);
    const before = await snap();
    const r = await post("/api/policy/bot/spend", H.spendBody());
    assert.equal(r.status, 409);
    assert.equal(r.body.state, "not_owner");
    assert.equal((await post("/api/policy/bot/spend-status", { key: "beg:u1:aaaaaa" })).body.state, "unknown");
    const w = (await post("/api/policy/bot/week", {})).body;
    assert.equal(w.owner, "pepe");
    assert.equal(w.week, null);
    assert.equal(before, await snap());
    assert.equal(await B.isSite(), false);
    await assert.rejects(() => X.tx(() => B.spendInTx({ key: "mtt:9:guar", group: "misc", flow: "casino_mtt", legs: [{ userId: "u1", amount: 5 }] })), (e) => e.state === "not_owner");
    assert.equal(before, await snap(), "spendInTx throws before writing");
    // the admin card: admins only, read-only
    const card = (u) => fetch(url + "/api/admin/policy/budget", { headers: u ? { "x-test-user": u } : {} }).then(async (r) => ({ status: r.status, body: await r.json() }));
    assert.equal((await card(null)).status, 401);
    assert.equal((await card("u1")).status, 403);
    const v = await card("u3");
    assert.equal(v.status, 200); assert.equal(v.body.owner, "pepe"); assert.deepEqual(v.body.days, []);
    assert.equal(before, await snap());
    // the noted sample stays in memory: only the funding state row (written today too) changes
    B.noteSync(H.syncBody().incentives);
    assert.equal(before, await snap());
  } finally { server.close(); }
});

// 1.99apm: the hand-over's routes and registrations change nothing while Pepe owns the week, and the legacy sweep's owner checks hold a
// live Fed's flash claim (both checks removed, the sweep would open a Fed loan and settle it - 3 extra Fed records)
test("dark with the hand-over code: its routes registered, the existing answers and every points table unchanged; the sweep settles nothing", async () => {
  const X = await bootOnce();
  const B = X.R("policy", "budget"), BH = X.R("policy", "budgethandover"), HO = X.R("policy", "handover");
  await B.init();
  const express = require("express");
  const app = express();
  app.use(express.json());
  const deps = { isBotToken: (t) => t === "bot", addUser: (req, res, next) => next() };
  B.register(app, deps); HO.register(app, deps); BH.register(app, deps);
  const server = app.listen(0);
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const post = (p, b) => fetch(url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.assign({ password: "bot" }, b)) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    await X.runQuery("INSERT INTO reserve_claims (claimId, flow, userId, type, amount) VALUES ('dark-fl-1', 'flash:house:wheel', 'u1', 'x', 50000), ('dark-inc-1', 'incentives:levelup', 'u1', 'x', 25000)");
    assert.equal(await X.F.live(), true, "the Fed's books are live here");
    const snap = async () => JSON.stringify([await H.pointTables(X.db), await X.getQuery("SELECT COUNT(*) AS n FROM incentive_spends"), await X.getQuery("SELECT COUNT(*) AS n FROM incentive_settled"),
                                             await X.getQuery("SELECT COUNT(*) AS n FROM incentive_weeks"), await X.getQuery("SELECT COUNT(*) AS n FROM policy_handovers"),
                                             await X.getQuery("SELECT key FROM policy_meta WHERE key LIKE 'budget%' ORDER BY key")]);
    const before = await snap();
    const r = await post("/api/policy/bot/spend", H.spendBody());
    assert.deepEqual([r.status, r.body.state], [409, "not_owner"]);
    assert.equal((await post("/api/policy/bot/spend-status", { key: "beg:u1:aaaaaa" })).body.state, "unknown");
    assert.equal((await post("/api/policy/bot/week", {})).body.week, null);
    assert.deepEqual((await B.sweepLegacyClaims()), { settled: 0 });
    assert.equal(before, await snap(), "nothing written: no Fed loan, no settle, no hand-over row");
    assert.equal((await X.getQuery("SELECT COUNT(*) AS n FROM fed_records WHERE key LIKE '%dark-fl-1%'"))[0].n, 0);
    assert.equal((await X.getQuery("SELECT settled FROM reserve_claims WHERE claimId = 'dark-fl-1'"))[0].settled, 0);
    // the read-only views of the hand-over answer without writing
    const v = await B.adminView();
    assert.equal(v.handover.owner, "pepe"); assert.equal(v.handover.flip_ready, false);
    assert.equal((await BH.drain()).ok, false);
    assert.equal(before, await snap());
  } finally { server.close(); }
});
