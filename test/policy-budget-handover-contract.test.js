// The incentive week's hand-over fixtures shared byte-for-byte with camfrog-bot:
//   test/fixtures/budget-return-contract.json  written HERE (tools/gen-budget-return-fixture.js): the site's real hand-back of a seeded
//                                              week - the bot applies return.text with his real absolute import and must get `expect`
//   test/fixtures/budget-export-contract.json  written by the bot (tools/gen_budget_vectors.py --handover): Pepe's real export of a fixed
//                                              state - imported here on a temp database seeded from its state, the verify must report 0
//                                              difference on every group (Pepe's _tr_budget_left against the site's engine)
// PEPE_BOT_DIR=<a camfrog-bot checkout> also checks both copies there are byte-identical.
//   NODE_PATH=G:/PATV/node_modules node --test test/policy-budget-handover-contract.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const H = require("./fixtures/budget-handover-harness");

H.setProcess("policy-budget-handover-contract");
const repo = path.resolve(__dirname, "..");
const RET = path.join(__dirname, "fixtures", "budget-return-contract.json");
const EXP = path.join(__dirname, "fixtures", "budget-export-contract.json");
const RET_SHA = "eb6ff7a7c3d04565d4e82abe0ea74d61e725e6f6fbca83317c56eb7ecc9f00bd";
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const lf = (b) => Buffer.from(b.toString("utf8").replace(/\r\n/g, "\n"), "utf8");

test("the return fixture: pinned, what the site's real hand-back writes now (byte for byte), canonical, its sha and size right", () => {
  const buf = lf(fs.readFileSync(RET));
  assert.equal(sha(buf), RET_SHA, "the pinned bytes (re-pin in both repos when the site's hand-back changes)");
  const r = spawnSync(process.execPath, [path.join(repo, "tools", "gen-budget-return-fixture.js"), "--check"], { encoding: "utf8", timeout: 120000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const f = JSON.parse(buf.toString("utf8"));
  const t = Buffer.from(f.return.text, "ascii");
  assert.equal(sha(t), f.return.sha); assert.equal(t.length, f.return.size);
  const p = JSON.parse(f.return.text);
  assert.equal(require(path.join(repo, "policy", "budgethandover")).canon(p), f.return.text);
  assert.deepEqual(f.expect.week, p.week); assert.deepEqual(f.expect.weeks, p.weeks);
  assert.equal(p.week.id, "W2026-12-07"); assert.deepEqual(p.weeks.map((w) => w.id), ["W2026-11-30"]);
  assert.equal(p.weeks[0].spent.levelup, 1 * 2500 + 25000, "the import's total + the site's own settled claim");
  assert.equal(p.weeks[0].spent.achievements, 2 * 2500 + 4000, "+ the legacy claim the sweep settled");
  assert.deepEqual(p.settled.map((x) => x[0]), ["c-legacy-1", "c-site-1", "c-site-2", "c-staff-1"], "the site's and the sweep's, by seq - never an import marker");
  if (process.env.PEPE_BOT_DIR) {
    const other = path.join(process.env.PEPE_BOT_DIR, "ci", "fixtures", "budget-return-contract.json");
    assert.ok(fs.existsSync(other), `${other} is missing - copy the site's fixture there`);
    assert.equal(sha(lf(fs.readFileSync(other))), RET_SHA, "the bot's copy is byte-identical");
  }
});

const EXP_SHA = "12d98ee58828743d028ec62d469cd4323aff753327c1fb33815de5f60b8b8021";
test("the export fixture: pinned; Pepe's real remaining per group = the site's engine on the same inputs (parity of _tr_budget_left)", () => {
  const buf = lf(fs.readFileSync(EXP));
  assert.equal(sha(buf), EXP_SHA, "the bot's bytes, pinned (re-pin in both repos when the bot's export changes)");
  if (process.env.PEPE_BOT_DIR) {
    const other = path.join(process.env.PEPE_BOT_DIR, "ci", "fixtures", "budget-export-contract.json");
    assert.equal(sha(lf(fs.readFileSync(other))), EXP_SHA, "byte-identical with the bot's copy");
  }
  const f = JSON.parse(buf.toString("utf8"));
  const E = require(path.join(repo, "policy", "engines"));
  const p = JSON.parse(f.export.text);
  assert.equal(p.v, 2); assert.equal(sha(Buffer.from(f.export.text, "ascii")), f.export.sha); assert.equal(Buffer.byteLength(f.export.text, "ascii"), f.export.size);
  const inp = Object.assign({}, f.state.inputs, { week: p.econ_treasury.week });
  const c = E.C(inp);
  const w = E.resolveWeek(inp, c, p.at);
  for (const g of E.GROUPS) {
    assert.equal(E.pyInt(w.budgets[g]), p.groups[g].budget, `${g} budget`);
    assert.equal(E.budgetLeft(inp, c, g, p.at), p.groups[g].remaining, `${g} remaining`);
  }
  assert.ok(E.GROUPS.some((g) => p.groups[g].budget < 0) && E.GROUPS.some((g) => E.paceOf(c, g) > 0), "the case covers uncapped and paced groups");
  // the activity group's budget carries the week's issuance (a done issuance mint the week before) and is paced: not 0 / 0 / 0
  const iss = E.weekIssuance(inp, c, p.at);
  assert.ok(iss > 0 && p.groups.activity.budget === E.pyInt(c.int("budget_activity", 0)) + iss && E.paceOf(c, "activity") > 0
            && p.groups.activity.spent > 0 && p.groups.activity.remaining > 0 && p.groups.activity.remaining < p.groups.activity.budget - p.groups.activity.spent,
            JSON.stringify({ iss, activity: p.groups.activity }));
});

test("the export fixture: Pepe's real export imports and verifies with 0 difference on every group", async () => {
  const f = JSON.parse(lf(fs.readFileSync(EXP)).toString("utf8"));
  const st = f.state || {};
  const X = await H.boot(repo, { clock: Math.round(Number(st.clock) * 1000) });
  // the state Pepe exported from: his budgets / pace (the site's config store), the incentive pool's balance
  const snap = await X.PC.load();
  const S = X.R("policy", "cfgspec");
  const cfg = Object.assign({}, st.cfg || {}, (st.inputs || {}).cfg || {});
  const diff = Object.keys(cfg).filter((k) => S.SPEC[k] && JSON.stringify(snap.cfg[k]) !== JSON.stringify(cfg[k])).map((k) => [k, snap.cfg[k], cfg[k]]);
  if (diff.length) await X.tx(() => X.PC.writeChanges(diff, { by: "test", via: "migration", snap }));
  X.PC.forget();
  const bal = await X.P.balance("incentives");
  const want = Math.trunc(Number(st.balance));
  if (bal !== want) await X.P.move({ key: "contract-balance", legs: bal > want ? [["incentives", want - bal], ["reserve", bal - want]] : [["reserve", bal - want], ["incentives", want - bal]], flow: "test", via: "test" });
  const ex = { text: f.export.text, sha: f.export.sha, size: f.export.size, p: JSON.parse(f.export.text) };
  assert.equal(sha(Buffer.from(ex.text, "utf8")), ex.sha);
  // Pepe's Fed mints of the window (the issuance the activity budget carries): the site's own mint records
  for (const m of (st.inputs || {}).mints || []) {
    await X.runQuery("INSERT OR REPLACE INTO policy_mints (key, rec, ts, created) VALUES (?, ?, ?, ?)", [m.key, JSON.stringify(m), Number(m.ts), Date.now()]);
  }
  await X.freeze(true);
  await X.push(ex.p.econ_treasury, ex.p.econ_monetary);
  // the pool's legs are all older than the export's balance_at? (the boot's import ran now, Pepe's refresh time is the fixture's)
  await X.runQuery("UPDATE pool_move_legs SET ts = ? WHERE pool = 'incentives'", [Math.round(Number(ex.p.balance_at) * 1000) - 1000]);
  await X.K.report(ex, { tag: "contract", docsAt: Math.floor(Date.now() / 1000) });
  const r = await X.imp(ex);
  assert.deepEqual(r.verify.differs, [], JSON.stringify(r.verify.diff));
  assert.ok(r.verify.values.activity.site.budget > 700000 && r.verify.values.activity.site.remaining === ex.p.groups.activity.remaining, "activity's issuance-based budget, equal");
  const v = await X.BH.verifyBudget({ key: ex.sha });
  assert.deepEqual(v.lines.filter((l) => l.level === "FAIL"), []);
});
