// tools/policy-backend.js and the incentive week's hand-over: the preflight's go / no-go lines and the status line in each state (Pepe's,
// frozen before / after the import, the site's, being handed back, Pepe's again after a rollback), strict (--for=budget) or not; the drift
// gate retired once the site owns the week and the site-owned days left out after a rollback; and the `budget` commands of the real CLI
// (drain, import --dry-run, verify, flip --check, export, smoke) against a database another process holds open.
//   NODE_PATH=G:/PATV/node_modules node --test test/policy-backend-budget-handover.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const H = require("./fixtures/budget-handover-harness");

H.setProcess("pb-budget-handover");
const repo = path.resolve(__dirname, "..");
const TOOL = path.join(repo, "tools", "policy-backend.js");
const PB = require(path.join(repo, "tools", "policy-backend.js"));
const { T0, WEEK } = H;
let X;
const line = (res, re) => res.find((x) => re.test(x.check));
const lines = async (strict = true) => PB.preflight(await PB.gather(), { budget: strict });
const cli = (args, env = {}) => spawnSync(process.execPath, [TOOL, `--dir=${process.cwd()}`, ...args], { encoding: "utf8", env: Object.assign({}, process.env, env), timeout: 120000 });

test.before(async () => { X = await H.boot(repo); });
test.beforeEach(async () => { await X.wipe(); });

test("Pepe owns the week, no hand-over ever: the drift lines exactly as before; the hand-over lines INFO (strict: the prerequisites PASS)", async () => {
  const s = await PB.gather();
  const shadowOnly = { budgetShadow: s.budgetShadow };
  assert.deepEqual(PB.budgetChecks(s, { strict: true }), PB.budgetChecks(shadowOnly, { strict: true }), "an owner row of pepe and no flip change nothing");
  const r = PB.budgetHandoverChecks(s, { strict: true });
  assert.equal(line(r, /prerequisites/).level, "PASS");
  assert.equal(line(r, /^budget freeze$/).detail, "not frozen (Pepe owns the week)");
  assert.equal(line(r, /^budget drain$/).level, "INFO");
  assert.equal(line(r, /guard hits/).level, "INFO");
  assert.match(line(r, /guard hits/).detail, /prod is dark until the flip/);
  assert.match(line(r, /casino guarantees/).detail, /2026-12-01 14:00:00Z/);
  assert.match(PB.budgetStatusLine(s.budgetHandover), /^budget {3}owner pepe .*Pepe no report .*import - · flip -$/);
  await X.C.setMode("monetary", "shadow", { by: "t" });
  const r2 = PB.budgetHandoverChecks(await PB.gather(), { strict: true });
  assert.equal(line(r2, /prerequisites/).level, "FAIL");
  assert.equal(line(PB.budgetHandoverChecks(await PB.gather(), { strict: false }), /prerequisites/).level, "INFO");
  await X.C.setMode("monetary", "live", { by: "t" });
});

test("frozen: the freeze PASS with a fresh held report (FAIL without), the drain, the import = his export, his push = the import, 0 diff", async () => {
  await X.freeze(true);
  let r = await lines();
  assert.equal(line(r, /^budget freeze$/).level, "FAIL");
  assert.equal(line(r, /^budget drain$/).level, "FAIL");
  assert.equal(line(r, /import = Pepe's export/).level, "FAIL", "strict: no import yet");
  assert.equal(line(await lines(false), /import = Pepe's export/).level, "WARN");
  const ex = await X.exportOf();
  await X.stand(ex);
  r = await lines();
  assert.equal(line(r, /^budget freeze$/).level, "PASS");
  assert.equal(line(r, /^budget drain$/).level, "PASS", line(r, /^budget drain$/).detail);
  await X.imp(ex);
  r = await lines();
  assert.equal(line(r, /import = Pepe's export/).level, "PASS");
  assert.equal(line(r, /pushed record = the import/).level, "PASS");
  assert.equal(line(r, /verify at the export = 0 diff/).level, "PASS");
  // Pepe's report names another export / his week moved
  const rep = await X.C.meta("budget_pepe");
  await X.tx(() => X.BH.storeReport(Object.assign({}, rep, { export: Object.assign({}, rep.export, { sha: "c".repeat(64) }) })));
  assert.equal(line(await lines(), /import = Pepe's export/).level, "FAIL");
  await X.tx(() => X.BH.storeReport(Object.assign({}, rep, { week_changed_at: ex.p.at + 9 })));
  assert.match(line(await lines(), /import = Pepe's export/).detail, /changed after the export/);
  await X.stand(ex);
  await X.push(Object.assign(X.doc(), { unsure: { "c-x": 1 } }));
  assert.equal(line(await lines(), /pushed record = the import/).level, "FAIL");
  await X.stand(ex);
  assert.match(PB.budgetStatusLine((await PB.gather()).budgetHandover), new RegExp(`owner cutting .* · Pepe hold \\(report \\d+ s old\\) · export ${ex.sha.slice(0, 12)} · import ${ex.sha.slice(0, 12)} · flip -`));
});

test("site-owned: the drift gate retired (one INFO, never a FAIL with --for=budget); the freeze and import lines INFO; being handed back WARNs", async () => {
  const ex = await X.handOver();
  const s = await PB.gather();
  const d = PB.budgetChecks(s, { strict: true });
  assert.deepEqual(d.map((x) => x.level), ["INFO"]);
  assert.match(d[0].detail, new RegExp(`hand-over ${ex.sha.slice(0, 12)}\\) - the drift gate is retired`));
  const r = PB.budgetHandoverChecks(s, { strict: true });
  assert.equal(line(r, /^budget freeze$/).level, "INFO");
  assert.match(line(r, /^budget freeze$/).detail, /the site owns the week/);
  assert.match(PB.budgetStatusLine(s.budgetHandover), new RegExp(`flip ${ex.sha.slice(0, 12)}$`));
  const rb = await X.HO.rollback({ feature: "budget", actor: "owner_cf", via: "chat" });
  const r2 = PB.budgetHandoverChecks(await PB.gather(), { strict: true });
  assert.equal(line(r2, /^budget freeze$/).level, "WARN");
  assert.match(PB.budgetStatusLine((await PB.gather()).budgetHandover), new RegExp(`BEING HANDED BACK ${rb.key.slice(0, 12)}`));
  assert.ok(PB.preflight(await PB.gather(), { budget: true }).some((x) => x.check === "no feature being handed back" && x.level === "FAIL"));
});

test("after a rollback the days the site owned are left out of the drift span and the streak (listed), a day Pepe owned without a row still breaks it", () => {
  const NOW = Date.UTC(2026, 11, 16, 12);                     // Wed 2026-12-16
  const day = (i) => new Date(Date.UTC(2026, 11, 16 - i)).toISOString().slice(0, 10);
  const rows = [];
  for (let i = 14; i >= 1; i--) if (![5, 6, 7].includes(i)) rows.push({ period: `D${day(i)}`, ok: 1, blocking: [] });
  const flip = { at: Date.UTC(2026, 11, 9, 14, 8), returned_at: Date.UTC(2026, 11, 11, 15, 0) };     // policy days 12-09 .. 12-11 = day(7)..day(5)
  const s = { budgetShadow: rows, features: { budget: { owner: "pepe" } }, budgetHandover: { flips: { ["a".repeat(64)]: flip } } };
  assert.deepEqual([...PB.siteOwnedDays(s)].sort(), [day(7), day(6), day(5)]);
  const r = PB.budgetChecks(s, { now: NOW, strict: true });
  assert.equal(line(r, /recorded every day/).level, "PASS", JSON.stringify(r));
  assert.match(line(r, /recorded every day/).detail, new RegExp(`site-owned: ${day(7)}, ${day(6)}, ${day(5)}`));
  assert.equal(line(r, /drift 0 per group for 7/).level, "PASS");
  // without the flip record the same rows fail (the gap is real)
  assert.equal(line(PB.budgetChecks({ budgetShadow: rows }, { now: NOW, strict: true }), /recorded every day/).level, "FAIL");
  // a day Pepe owned with an unclean row still breaks the streak
  const bad = { budgetShadow: rows.map((x) => (x.period === `D${day(2)}` ? Object.assign({}, x, { ok: 0, blocking: ["spent.beg: site 1 / pepe 2"] }) : x)), features: s.features, budgetHandover: s.budgetHandover };
  assert.equal(line(PB.budgetChecks(bad, { now: NOW, strict: true }), /drift 0 per group for 7/).level, "FAIL");
});

test("guard hits: 7 complete days with the switch on in Pepe's reports - PASS on 0, FAIL naming the callers; fewer days where it was on: FAIL (strict), INFO (not)", () => {
  const NOW = Date.UTC(2026, 11, 3, 9);
  const days = [];
  for (let i = 7; i >= 1; i--) days.push(new Date(NOW - i * 86400e3).toISOString().slice(0, 10));
  const base = (pd) => ({ budgetHandover: { own: { owner: "pepe" }, engines: { treasury: { mode: "live" }, monetary: { mode: "live" } }, cfgOwner: "site", poolsLive: true, fedLive: true,
                                            pepeDays: pd, flips: {}, now: NOW, claims: { incentives: { n: 0, sum: 0 }, flash: { n: 0, sum: 0 } } } });
  let r = PB.budgetHandoverChecks(base({ guard: Object.fromEntries(days.map((d) => [d, { _fund: 0 }])), on: days }), { strict: true, now: NOW });
  assert.equal(line(r, /guard hits/).level, "PASS");
  r = PB.budgetHandoverChecks(base({ guard: { [days[3]]: { _fund: 2, pool_store: 1 } }, on: days }), { strict: true, now: NOW });
  assert.equal(line(r, /guard hits/).level, "FAIL"); assert.equal(line(r, /guard hits/).detail, "_fund 2, pool_store 1");
  r = PB.budgetHandoverChecks(base({ guard: {}, on: days.slice(2) }), { strict: true, now: NOW });
  assert.equal(line(r, /guard hits/).level, "FAIL", "the switch was on here, too few days: the evidence is missing"); assert.match(line(r, /guard hits/).detail, /only 5 of 7 days/);
  r = PB.budgetHandoverChecks(base({ guard: {}, on: days.slice(2) }), { strict: false, now: NOW });
  assert.equal(line(r, /guard hits/).level, "INFO");
});

test("the real CLI: budget drain / import --dry-run / verify / flip --check / export / smoke, exit codes, nothing written by the read-only ones", async (t) => {
  // the CLI runs on the wall clock: this test does too (and can't run inside the freeze / flip windows)
  if (X.BH.windowWhy(Date.now())) return t.skip(`the wall clock is ${X.BH.windowWhy(Date.now())}`);
  X.setNow(Date.now());
  await X.freeze(true);
  const ex = await X.exportOf();
  await X.stand(ex);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pb-export-")), "policy_export_budget_1.json");
  fs.writeFileSync(file, ex.text, "ascii");
  let r = cli(["budget", "drain"]);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /drain: PASS/);
  const before = await X.allCounts();
  r = cli(["--actor=anybody", "budget", "import", `--file=${file}`, `--sha=${ex.sha}`, `--size=${ex.size}`, "--dry-run"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`budget import ${ex.sha.slice(0, 12)} \\(dry run\\)`));
  // the weeks it writes follow the wall clock: the pushed record's week and its closed weeks, plus the week the export's clock is in once
  // that isn't the record's (the week rolled on the copy - the kit opens it as Pepe's _tr_week does): 3 inside the record's week, 4 after it;
  // one absolute total per group in each
  const E = X.R("policy", "engines");
  const rec = X.doc();
  const nWeeks = 1 + rec.weeks.length + (E.epochId(ex.p.at, ex.p.hour) === rec.week.id ? 0 : 1);
  assert.equal(1 + ex.p.econ_treasury.weeks.length, nWeeks, "the export: the record's weeks, then the clock's");
  assert.match(r.stdout, new RegExp(`incentive_weeks ${nWeeks} · incentive_spends ${nWeeks * E.GROUPS.length} \\(absolute totals\\)`));
  assert.match(r.stdout, /-> nothing written \(dry run\)/);
  assert.deepEqual(await X.allCounts(), before, "the dry run wrote nothing");
  r = cli(["--actor=admin_cf", "budget", "import", `--file=${file}`, `--sha=${ex.sha}`, `--size=${ex.size}`]);
  assert.equal(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /owner_only/);
  r = cli(["--actor=owner_cf", "budget", "import", `--file=${file}`, `--sha=${"0".repeat(64)}`, `--size=${ex.size}`]);
  assert.equal(r.status, 2); assert.match(r.stderr, /E_SHA/);
  r = cli(["--actor=owner_cf", "budget", "import", `--file=${file}`, `--sha=${ex.sha}`, `--size=${ex.size}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /\(written\)/);
  r = cli(["budget", "verify"]);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /PASS  levelup: budget -1/);
  r = cli(["budget", "flip", `--key=${ex.sha}`, "--check"]);
  assert.match(r.stdout, /PASS  verify_diff: 0 on every group/);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  r = cli(["--actor=admin_cf", "budget", "flip", `--key=${ex.sha}`, "--note", "go"]);
  assert.equal(r.status, 2); assert.match(r.stderr, /owner_only/);
  r = cli(["--actor=owner_cf", "budget", "flip", `--key=${ex.sha}`]);
  assert.notEqual(r.status, 0, "a flip needs a note");
  r = cli(["budget", "export", `--out=${file}.ret`]);
  assert.equal(r.status, 2); assert.match(r.stderr, /not_site/);
  r = cli(["--actor=owner_cf", "budget", "flip", `--key=${ex.sha}`, "--note", "cli flip"]);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, new RegExp(`flip: done - the site owns the week ${ex.p.econ_treasury.week.id}`));
  X.PC.forget();
  assert.equal((await X.PC.ownership()).budget.owner, "site");
  assert.equal((await X.getQuery("SELECT by FROM policy_ownership WHERE feature = 'budget'"))[0].by, "owner_cf (cli)");
  r = cli(["budget", "export", `--out=${file}.ret`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const ret = JSON.parse(fs.readFileSync(`${file}.ret`, "ascii"));
  assert.equal(ret.week.id, ex.p.econ_treasury.week.id); assert.equal(ret.flip_key, ex.sha);
  r = cli(["budget", "smoke", `--since=${Math.floor(Date.now() / 1000) - 60}`]);
  assert.match(r.stdout, /WAIT  keyed !beg/); assert.match(r.stdout, /INFO  gang tick: not reachable on prod/);
  r = cli(["status"]);
  assert.match(r.stdout, /^budget {3}owner site/m);
  X.setNow(T0);
  void WEEK;
});
