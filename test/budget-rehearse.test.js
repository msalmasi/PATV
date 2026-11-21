// The incentive week's hand-over rehearsal kit (tools/budget-rehearse.js) on a temp database: the guard, the whole sequence through the
// site's real code on a database whose own econ_docs differ from the export (the two-copy gap listed, every step PASS through the
// stood-in push), and the forced legs - a pool refusal (a / b / c) with its exact undo, a real child killed inside a spend's transaction,
// the rollback with absolute totals, the same week handed over again, an idempotent import, a wrong sha and a second export, the gang tick.
//   NODE_PATH=G:/PATV/node_modules node --test test/budget-rehearse.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const H = require("./fixtures/budget-handover-harness");

H.setProcess("budget-rehearse");
const repo = path.resolve(__dirname, "..");
const TOOL = path.join(repo, "tools", "budget-rehearse.js");
const PR = require(path.join(repo, "tools", "policy-rehearse.js"));
PR._setRealNow(() => Date.parse("2026-11-25T12:00:00Z"));          // the kit's "no writes 03:30-04:30 UTC" reads this clock
const GID = "aa11bb22";
let X, K, DB;
const fails = (r) => (r.summary || []).filter((l) => /^FAIL /.test(l));
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PATV_ENV: "staging", STAGING: "1", NODE_PATH: process.env.NODE_PATH || "" };
const cli = (args, e = env) => spawnSync(process.execPath, [TOOL, ...args], { cwd: os.tmpdir(), encoding: "utf8", timeout: 120000, env: e });

test.before(async () => {
  X = await H.boot(repo);
  K = X.K;
  DB = path.join(process.cwd(), "myapp.db");
  const GG = X.R("gangs");
  await GG.init();
  await GG._setMeta("enabled", true);
  const payload = JSON.stringify({ v: 1, source: "pepe", gangs: { [GID]: { name: "One", tag: "ONE", boss: "ann_cf", officers: [], members: ["ann_cf"], treasury: 100, rep: 1, created: "2026-07-04", wars: {} } },
                                   members: { ann_cf: GID }, users: { ann_cf: { userId: "u1" } }, disbanded: {}, supply_gangs: 100, casino_rep_done: [], cfg: {} });
  assert.equal((await GG.importFromPepe({ key: "gc-rehearse-1", payload, digest: crypto.createHash("sha256").update(payload, "utf8").digest("hex"),
                                          totals: { gangs: 1, members: 1, treasury: 100, rep: 1 } })).ok, true);
});
test.beforeEach(async () => {
  await X.wipe();
  X.alerts.length = 0;
  X.FUND.sync(H.syncBody());                                        // Pepe's funding sync: the grant flows route to the incentive budget
  await X.FUND.budgetAfterSync();
});

test("guard: the CLI refuses without PATV_ENV=staging + STAGING=1, without an existing myapp.db or on a prod-shaped path - before SQLite loads", () => {
  let r = cli(["status", `--db=${DB}`], { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot });
  assert.equal(r.status, 2); assert.match(r.stderr, /REFUSED: PATV_ENV=staging is required/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brh-guard-"));
  r = cli(["status", `--db=${path.join(dir, "myapp.db")}`]);
  assert.equal(r.status, 2); assert.match(r.stderr, /existing database required/);
  assert.equal(fs.existsSync(path.join(dir, "myapp.db")), false, "no database created");
  const prod = path.join(dir, "PATV");
  fs.mkdirSync(prod); fs.writeFileSync(path.join(prod, "myapp.db"), "");
  r = cli(["status", `--db=${path.join(prod, "myapp.db")}`]);
  assert.equal(r.status, 2); assert.match(r.stderr, /prod-shaped path/);
  r = cli(["leg", "--leg=nope", "--tag=abc", `--db=${DB}`]);
  assert.equal(r.status, 2); assert.match(r.stderr, /--leg:/);
});

test("the command line: options before the command work (the runbook's KIT=\"... --db=<copy>\"; $KIT leg ...); two commands or a second --db are refused", () => {
  let p = K.parseArgs([`--db=${DB}`, "leg", "--leg=site-kill", "--tag=abc"]);
  assert.equal(p.command, "leg"); assert.equal(p.o.db, DB); assert.equal(p.o.leg, "site-kill");
  p = K.parseArgs(["status", `--db=${DB}`, "--json"]);
  assert.equal(p.command, "status"); assert.equal(p.o.json, true);
  assert.equal(K.parseArgs(["--tag=abc", "--tag=abc", "undo"]).o.tag, "abc", "the same value twice is fine");
  assert.throws(() => K.parseArgs([`--db=${DB}`, "leg", `--db=${DB}x`]), /--db given twice/);
  assert.throws(() => K.parseArgs(["leg", "undo", "--tag=abc"]), /one command, not 2/);
  const r = cli([`--db=${DB}`, "status"]);
  assert.equal(r.status, 0, r.stderr + r.stdout); assert.match(r.stdout, /^budget owner /m);
});

test("the sequence end to end on a database whose own econ_docs differ from the export: the gap listed as INFO, then every step PASS", async () => {
  // Pepe's real export comes from a copy taken at another moment: one more settled claim, a little more spent
  const t = X.doc();
  t.settled["claim-p9"] = 1795390000;
  t.week.spent.roomgames += 500;
  const ex = await K.buildExport({ tag: "seq1", treasury: t });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brh-seq-"));
  const file = path.join(dir, "policy_export_budget_1.json");
  fs.writeFileSync(file, ex.text, "ascii");
  const r = await K.sequence({ tag: "seq1", actor: "owner_cf", file, sha: ex.sha, size: String(ex.size), simulatePepe: true, user: "u1", gang: GID, cwd: dir });
  assert.deepEqual(fails(r), [], r.summary.join("\n"));
  const s = r.summary.join("\n");
  assert.match(s, /^INFO the copy's econ_docs vs the export: 2 field\(s\) differ \(settled only in the export 1, only in the copy 0\)$/m);
  assert.match(s, /^INFO {3}week\.spent\.roomgames 12000 \/ 12500/m);
  for (const re of [/^PASS freeze: pepe -> cutting$/m, /^PASS drain budget frozen on the site/m, /^PASS import dry run /m, /^PASS import [0-9a-f]{12}: 3 week\(s\) · 30 absolute totals · 4 uncounted marker\(s\)$/m,
                    /^PASS verify [0-9a-f]{12}: every group = Pepe's/m, /^PASS flip --check: 11 check\(s\) PASS$/m, /^PASS flip: done - owner site/m, /^PASS legacy sweep: /m,
                    /^PASS keyed spend /m, /^PASS website grant: claim /m, /^PASS gang tick turf-tick:/m]) assert.match(s, re);
  assert.equal((await X.PC.ownership()).budget.owner, "site");
  assert.equal((await X.B.spentOf(H.WEEK)).roomgames, 12500 + 2000 * 0 + 100, "the export's totals + the smoke's keyed spend");
});

test("pool-refusal: (a) a /spend from the emptied pool refused for good, (b) a capped grant 'short', (c) the uncapped levelup 'budget' and queued; undo exact", async () => {
  await X.handOver();
  const before = {};
  for (const p of PR.TRACKED) before[p] = await X.P.balance(p);
  const r = await K.poolRefusal({ tag: "pref1", user: "u1", amount: "1000" });
  assert.deepEqual(fails(r), [], r.summary.join("\n"));
  assert.match(r.summary.join("\n"), /^PASS \(a\) \/spend 1000 from the pool: refused E_INSUFFICIENT \(vault incentives, terminal true\); again dup E_INSUFFICIENT; no pool move$/m);
  assert.match(r.summary.join("\n"), /^PASS \(b\) .* reason short/m);
  assert.match(r.summary.join("\n"), /^PASS \(c\) the uncapped levelup: ok false, reason budget/m);
  assert.match(r.summary.join("\n"), /^PASS \(c\) through fundPayoutEx: queued true as a claim/m);
  assert.equal(await X.P.balance("incentives"), 999);
  assert.equal((await X.getQuery("SELECT COUNT(*) AS n FROM reserve_claims WHERE queued = 1"))[0].n, 0, "the queued rehearsal claim removed");
  const u = await K.undo({ tag: "pref1", leg: "pool-refusal" });
  assert.match(u.summary[0], /^PASS undo pool-refusal/);
  for (const p of PR.TRACKED) assert.equal(await X.P.balance(p), before[p], p);
  assert.match((await K.undo({ tag: "pref1", leg: "pool-refusal" })).summary[0], /done before/);
});

test("a fresh process: the legs read the grant flows' routes only after funding.js restored Pepe's last sync from the database", async () => {
  // In the CLI on a copy, funding.js is loaded seconds before the leg and its restore from funding_state is still in flight: the
  // routes read "not routed" until it lands. Stand that in: the routes empty until init() resolves.
  await X.handOver();
  const F = X.FUND, keep = F.state.flows, realInit = F.init;
  let inits = 0;
  F.state.flows = {};
  F.init = async () => { inits++; await realInit(); F.state.flows = keep; };
  let r;
  try { r = await K.poolRefusal({ tag: "pref2", user: "u1", amount: "1000" }); } finally { F.init = realInit; F.state.flows = keep; }
  assert.ok(inits >= 1, "the leg waited for funding's restore");
  assert.deepEqual(fails(r), [], r.summary.join("\n"));
  assert.match(r.summary.join("\n"), /^PASS \(b\) .* reason short/m);
  assert.match(r.summary.join("\n"), /^PASS \(c\) the uncapped levelup: ok false, reason budget/m);
  assert.match((await K.undo({ tag: "pref2", leg: "pool-refusal" })).summary[0], /^PASS undo pool-refusal/);
  // the smoke's website grant the same way: it reads the levelup route after the restore, so it isn't skipped
  F.state.flows = {};
  F.init = async () => { await realInit(); F.state.flows = keep; };
  const lines = [];
  try { await K.smokeStep(lines, { tag: "pref2", user: "u1" }); } finally { F.init = realInit; F.state.flows = keep; }
  assert.ok(lines.some((l) => /^PASS website grant: claim /.test(l)), lines.join("\n"));
});

test("site-kill: a real child killed (SIGKILL) inside the spend's transaction - nothing recorded, the same key then paid once, then dup", async (t) => {
  await X.handOver();
  const r = await K.siteKill({ tag: "kill1", user: "u1", db: DB, childEnv: { PATV_ENV: "staging", STAGING: "1" } });
  assert.deepEqual(fails(r), [], r.summary.join("\n") + "\n" + JSON.stringify(r.evidence));
  const s = r.summary.join("\n");
  assert.match(s, /^PASS the child was inside the spend's transaction \(legs applied\) and was killed/m);
  assert.match(s, /^PASS nothing recorded: incentive_spends 0, move spend:\.\.\. 0$/m);
  assert.match(s, /^PASS PRAGMA quick_check ok$/m);
  assert.match(s, /^PASS the same key sent again: paid \(paid once\)$/m);
  assert.match(s, /^PASS again: dup$/m);
  void t;
});

test("rollback with absolute totals after the sequence, then the same week handed over again; the import idempotent", async () => {
  const seq = await K.sequence({ tag: "rb1", actor: "owner_cf", simulatePepe: true });
  assert.deepEqual(fails(seq), [], seq.summary.join("\n"));
  const rb = await K.rollbackLeg({ tag: "rb1", actor: "owner_cf", user: "u1", late: "1234" });
  assert.deepEqual(fails(rb), [], rb.summary.join("\n"));
  assert.match(rb.summary.join("\n"), /^PASS a spend after step 1: 423 cutting \(nothing recorded\)$/m);
  assert.match(rb.summary.join("\n"), /^PASS a void of a key never sent: refused E_VOIDED$/m);
  assert.match(rb.summary.join("\n"), /^PASS step 2: owner pepe; retired /m);
  assert.match(rb.summary.join("\n"), /^PASS the voided key sent again as a spend: refused E_VOIDED \(dup\) - never paid$/m);
  assert.match(rb.summary.join("\n"), /^PASS the confirm took the hand-back \+ the payout Pepe's push names: returned\.late \["budget_spend:act-rehearse-rb1"\]$/m);
  assert.match(rb.summary.join("\n"), /^PASS the engines read Pepe's week again: W2026-11-16 = the hand-back's totals \+ the payout$/m);
  assert.equal((await X.getQuery("SELECT COUNT(*) AS n FROM policy_effects WHERE acked_at IS NULL"))[0].n, 0, "the stood-in Pepe acked it");
  X.setNow(H.T0 + 90e3);
  const rh = await K.rehandover({ tag: "rb1", actor: "owner_cf" });
  assert.deepEqual(fails(rh), [], rh.summary.join("\n"));
  assert.match(rh.summary.join("\n"), /^PASS no claim counted twice/m);
  assert.match(rh.summary.join("\n"), /^PASS flip: done - owner site/m);
  const id = await K.idempotent({ tag: "rb1", actor: "owner_cf" });
  assert.deepEqual(fails(id), [], id.summary.join("\n"));
  assert.match(id.summary[0], /again: dup, row counts unchanged$/);
});

test("wrong-sha before the flip: a sha off by one refused E_SHA (nothing written); a second export refused without --force, replaced with it", async () => {
  await X.handOver({ flip: false });
  const r = await K.wrongSha({ tag: "ws1", actor: "owner_cf" });
  assert.deepEqual(fails(r), [], r.summary.join("\n"));
  assert.match(r.summary.join("\n"), /^PASS a sha off by one hex: E_SHA, nothing written$/m);
  assert.match(r.summary.join("\n"), /^PASS a second export over the first without --force: E_OTHER_IMPORT$/m);
  assert.match(r.summary.join("\n"), /^PASS --force --note: [0-9a-f]{12} replaced [0-9a-f]{12} \(state replaced, its rows 0, audited 1\)$/m);
});

test("sequence --until: stops after the drain / import / verify with the budget frozen; run again it stands Pepe in afresh (dup); the legs before the flip run", async () => {
  const ex = await K.buildExport({ tag: "unt1" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brh-until-"));
  const file = path.join(dir, "policy_export_budget_2.json");
  fs.writeFileSync(file, ex.text, "ascii");
  const o = { tag: "unt1", actor: "owner_cf", file, sha: ex.sha, size: String(ex.size), simulatePepe: true, cwd: dir };
  let r = await K.sequence(Object.assign({ until: "drain" }, o));
  assert.deepEqual(fails(r), [], r.summary.join("\n"));
  assert.match(r.summary.join("\n"), /^INFO stopped after the drain \(--until=drain\)/m);
  assert.doesNotMatch(r.summary.join("\n"), /^PASS import /m);
  assert.equal((await X.PC.ownership()).budget.owner, "cutting");
  assert.equal((await X.getQuery("SELECT COUNT(*) AS n FROM policy_handovers WHERE feature = 'budget'"))[0].n, 0, "nothing imported");
  r = await K.sequence(Object.assign({ until: "import" }, o));
  assert.deepEqual(fails(r), [], r.summary.join("\n"));
  assert.match(r.summary.join("\n"), /^PASS freeze: already cutting$/m);
  assert.match(r.summary.join("\n"), /^PASS import [0-9a-f]{12}: /m);
  assert.match(r.summary.join("\n"), /^INFO stopped after the import \(--until=import\)/m);
  assert.doesNotMatch(r.summary.join("\n"), /^PASS (verify|flip)/m);
  const rep1 = (await X.getQuery("SELECT value FROM policy_meta WHERE key = 'budget_pepe'"))[0];
  X.setNow(H.T0 + 30e3);
  r = await K.sequence(Object.assign({ until: "verify" }, o));
  assert.deepEqual(fails(r), [], r.summary.join("\n"));
  assert.match(r.summary.join("\n"), /^PASS import dry run [0-9a-f]{12}: imported already \(dup\) - nothing to write$/m);
  assert.match(r.summary.join("\n"), /^PASS import [0-9a-f]{12} \(dup\)/m);
  assert.match(r.summary.join("\n"), /^PASS verify /m);
  assert.doesNotMatch(r.summary.join("\n"), /^PASS flip/m);
  const rep2 = (await X.getQuery("SELECT value FROM policy_meta WHERE key = 'budget_pepe'"))[0];
  assert.ok(rep1 && rep2); assert.notEqual(JSON.parse(rep2.value).received_at, JSON.parse(rep1.value).received_at, "Pepe's report stood in afresh");
  assert.equal((await X.PC.ownership()).budget.owner, "cutting", "still frozen, not flipped");
  const ws = await K.wrongSha({ tag: "unt1", actor: "owner_cf" });
  assert.deepEqual(fails(ws), [], ws.summary.join("\n"));
  assert.match(ws.summary.join("\n"), /^PASS a sha off by one hex: E_SHA, nothing written$/m);
  await assert.rejects(K.sequence(Object.assign({}, o, { until: "flip" })), /--until: drain \| import \| verify/);
});

test("gangtick: the tagged tick's incentive leg counted under its key (group turf), its points given back", async () => {
  await X.handOver();
  const g0 = await X.P.balance("gang:" + GID), i0 = await X.P.balance("incentives");
  const r = await K.gangtick({ tag: "gt1", gang: GID });
  assert.deepEqual(fails(r), [], r.summary.join("\n"));
  assert.equal(await X.P.balance("gang:" + GID), g0); assert.equal(await X.P.balance("incentives"), i0);
});

test("the CLI in its own process: status 0, a refused leg 2, a FAIL 3 (a sequence without Pepe's report stops at the drain)", async (t) => {
  if (X.BH.windowWhy(Date.now()) || PR.inWindow(Date.now())) return t.skip("the wall clock is inside a window the freeze refuses");
  let r = cli(["status", `--db=${DB}`]);
  assert.equal(r.status, 0, r.stderr + r.stdout); assert.match(r.stdout, /^budget owner pepe/m);
  r = cli(["leg", "--leg=pool-refusal", "--tag=cli1", `--db=${DB}`]);
  assert.equal(r.status, 2); assert.match(r.stderr, /--user=/);
  r = cli(["sequence", "--tag=cli2", "--actor=owner_cf", `--db=${DB}`]);
  assert.equal(r.status, 3, r.stderr + r.stdout);
  assert.match(r.stdout, /^FAIL drain Pepe's report: none yet/m);
  assert.match(r.stdout, /^INFO alert \(not sent\)|^FAIL drain: not drained - stop$/m);
  X.PC.forget();
  assert.equal((await X.PC.ownership()).budget.owner, "cutting", "the freeze stands (the rehearsal's own unfreeze is Pepe's)");
});

// the kit's own checks can FAIL (a leg that didn't do what it claims reads FAIL, never a PASS by default) - last in the file: they leave
// the pool as they found it but a paid rehearsal spend behind
test("the kit's checks FAIL when the leg didn't happen: a child refused before its legs (no kill), a pool that wasn't emptied", async () => {
  await X.handOver();
  // the child's own guard refuses it (not a staging environment): it never reaches the spend's legs, nothing is killed
  const k = await K.siteKill({ tag: "killneg", user: "u1", db: DB, childEnv: { PATV_ENV: "prod", STAGING: "" } });
  const ks = k.summary.join("\n");
  assert.match(ks, /^FAIL the child was inside the spend's transaction \(legs applied\) and was killed \(2\)$/m, ks);
  // the pool-refusal leg whose setup move didn't empty the pool: (a) is paid, not refused - FAIL
  const realMove = X.P.move;
  X.P.move = async (m) => (String(m && m.key).startsWith("rehearse:prefneg:") ? { ok: true, key: m.key } : realMove(m));
  let r;
  try { r = await K.poolRefusal({ tag: "prefneg", user: "u1", amount: "1000" }); } finally { X.P.move = realMove; }
  const rs = r.summary.join("\n");
  assert.match(rs, /^FAIL \(a\) \/spend 1000 from the pool: paid/m, rs);
});
