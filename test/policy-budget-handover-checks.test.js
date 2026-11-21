// The incentive week's hand-over (policy/budgethandover.js, tools/policy-backend.js): the checks the first tests left unpinned, each with a
// case that fails when the check is gone - the flip's reading of Pepe's report, the drain's, the rollback's guards (a cancel with nothing
// handed back, a run moving, a push from before the hand-back, a spend racing the hand-back), a 04:00 UTC payout while the week is being
// handed back (the confirm takes Pepe's push with it; a cancel counts it on the site), the freeze's pools prerequisite, the web flip's
// same-site checks, the verify's balance at the export, the import's balance guard, the preflight's lines (verify, digest, the guard days
// where Pepe's switch has been on) and the smoke line after the flip, and the legacy sweep's check inside each claim's transaction.
//   NODE_PATH=G:/PATV/node_modules node --test test/policy-budget-handover-checks.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const H = require("./fixtures/budget-handover-harness");

H.setProcess("policy-budget-handover-checks");
const repo = path.resolve(__dirname, "..");
const { T0, WEEK } = H;
const PB = require(path.join(repo, "tools", "policy-backend.js"));
let X, server, base;
const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.assign({ password: "bot" }, body)) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const count = async (t, where = "1=1", args = []) => Number((await X.getQuery(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`, args))[0].n);
const owner = async () => (await X.PC.ownership()).budget;
const code = (p) => p.then(() => "ok", (e) => e.code || e.message);
const WEB = { owner: "w_owner2" };
const CTL = () => X.R("pepecontrol");
async function web(p, who, body, { headers = {} } = {}) {
  const h = Object.assign({ "content-type": "application/json", "x-test-user": who, "X-Requested-With": "fetch", origin: base, host: new URL(base).host,
                            "x-csrf-token": CTL().csrfToken("wown2") }, headers);
  for (const [k, v] of Object.entries(h)) if (v === null) delete h[k];
  const r = await fetch(base + p, { method: "POST", headers: h, body: JSON.stringify(body || {}) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
/** Pepe's latest report, changed by `over` (stored as the report route stores it, received now). */
const rep = async (over) => { const r = await X.C.meta("budget_pepe"); await X.tx(() => X.BH.storeReport(Object.assign({}, r, over))); };
const pepeWhy = async (key) => {
  const c = await X.BH.flipBudget({ key, actor: "owner_cf", check: true });
  const bad = c.checks.filter((x) => !x.ok);
  return { codes: bad.map((x) => x.code), why: (bad.find((x) => x.code === "pepe_report") || {}).detail || "" };
};
const step1 = () => post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" });
const confirm = (sha) => post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: sha });
const pushDoc = async (doc) => { const d = await X.ES.getDocs(); await X.ES.putDocs({ econ_treasury: { doc, rev: ((d.econ_treasury || {}).rev || 0) + 1 } }, { force: true }); };
const tick = () => new Promise((res) => setTimeout(res, 5));
const ACT = (n = 1, amount = 1234, week = WEEK) => [`budget_spend:act-D2026-11-1${8 + n}`, { engine: "monetary", period: `D2026-11-1${8 + n}`, kind: "budget_spend", data: { week, group: "activity", amount } }];

test.before(async () => {
  X = await H.boot(repo);
  const h = await require("bcrypt").hash("pw-right", 4);
  await X.runQuery("INSERT INTO users (userId, username, password, class, camfrogUsername) VALUES (?, 'wown2', ?, 'Admin', 'Owner_CF')", [WEB.owner, h]);
  await CTL().init();
  const express = require("express");
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  const addUser = async (req, res, next) => {
    const u = req.get("x-test-user");
    req.user = u ? (await X.getQuery("SELECT userId, username, class FROM users WHERE userId = ?", [u]))[0] || null : null;
    next();
  };
  const deps = { isBotToken: (t) => t === "bot", addUser };
  X.R("econstore").register(app, deps);
  X.B.register(app, deps);
  X.HO.register(app, deps);
  X.BH.register(app, deps);
  server = app.listen(0);
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => server && server.close());
test.beforeEach(async () => { await X.wipe(); X.alerts.length = 0; await X.runQuery("DELETE FROM policy_effects"); });

// ── the flip reads Pepe's report: each condition alone ──
test("the flip's pepe_report: not held, another export, no PASS drain in this hold, the switch not off, his week changed after the export", async () => {
  const ex = await X.handOver({ flip: false });
  assert.deepEqual((await pepeWhy(ex.sha)).codes, []);
  const r0 = await X.C.meta("budget_pepe");
  const cases = [
    [{ hold: Object.assign({}, r0.hold, { state: "freezing" }) }, /not held \(frozen\)/],
    [{ hold: null }, /not held \(frozen\)/],
    [{ export: Object.assign({}, r0.export, { sha: "e".repeat(64) }) }, /it names export eeeeeeeeeeee/],
    [{ drain: Object.assign({}, r0.drain, { ok: false }) }, /no PASS drain in this hold/],
    [{ drain: Object.assign({}, r0.drain, { at: r0.hold.since - 1 }) }, /no PASS drain in this hold/],
    [{ switch: true }, /switch true/],
    [{ switch: "cutting" }, /switch cutting/],
    [{ week_changed_at: ex.p.at + 1 }, /his week changed after the export/],
  ];
  for (const [over, re] of cases) {
    await X.tx(() => X.BH.storeReport(Object.assign({}, r0, over)));
    const w = await pepeWhy(ex.sha);
    assert.deepEqual(w.codes, ["pepe_report"], JSON.stringify(over));
    assert.match(w.why, re, JSON.stringify(over));
    assert.equal(await code(X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "x" })), "pepe_report");
  }
  await X.tx(() => X.BH.storeReport(r0));
  assert.deepEqual((await pepeWhy(ex.sha)).codes, []);
  assert.equal((await owner()).owner, "cutting", "nothing flipped");
});

test("the flip's busy with only an open effect for Pepe; not_frozen while a rollback is in progress", async () => {
  const ex = await X.handOver({ flip: false });
  await X.C.effect("ws-busy-1", { engine: "treasury", period: WEEK, kind: "week_share", data: { week: WEEK, share: 1 } });
  let c = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true });
  assert.deepEqual(c.checks.filter((x) => !x.ok).map((x) => x.code), ["busy"]);
  assert.match(c.checks.find((x) => x.code === "busy").detail, /1 policy effect\(s\) open for Pepe/);
  await X.runQuery("DELETE FROM policy_effects");
  await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "go" });
  assert.equal((await step1()).status, 200);
  c = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true });
  const nf = c.checks.find((x) => x.code === "not_frozen");
  assert.ok(nf && !nf.ok && /a rollback is in progress/.test(nf.detail), JSON.stringify(c.checks));
  assert.equal(await code(X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "x" })), "not_frozen");
  assert.equal((await owner()).owner, "cutting");
});

test("the drain's reading of Pepe's report: older than 120 s, the switch not off, his week changed after the push - each its own FAIL", async () => {
  await X.freeze(true);
  const ex = await X.exportOf();
  await X.stand(ex);
  const fails = async () => (await X.BH.drain()).lines.filter((l) => l.level === "FAIL").map((l) => l.check);
  assert.deepEqual(await fails(), []);
  X.setNow(T0 + 121e3);
  assert.deepEqual(await fails(), ["Pepe's report"], "a 121 s old report");
  X.setNow(T0);
  await rep({ switch: true });
  assert.deepEqual(await fails(), ["Pepe's report"], "the switch on");
  await X.stand(ex);
  const d = (await X.getQuery("SELECT updated FROM econ_docs WHERE name = 'econ_treasury'"))[0];
  await rep({ week_changed_at: Math.floor(Number(d.updated) / 1000) + 5 });
  assert.deepEqual(await fails(), ["Pepe's econ_treasury pushed after the freeze and still the same since"], "his week moved after the push");
});

// ── the rollback's guards ──
test("cancel with nothing handed back (the budget only frozen for its hand-over): dup, the owner stays cutting - never the site's", async () => {
  await X.freeze(true);
  const r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", cancel: true });
  assert.deepEqual([r.status, r.body.ok, r.body.dup, r.body.owner], [200, true, true, "cutting"]);
  assert.equal((await owner()).owner, "cutting", "the site never owns the week without an import, a verify and a flip");
});

test("rollback step 1 refuses while a policy run is moving; step 2 refuses a push from before the hand-back even when its totals match", async () => {
  const ex = await X.handOver();
  await X.runQuery("INSERT INTO policy_runs (key, engine, period, state, created) VALUES ('treasury:D2026-11-18', 'treasury', 'D2026-11-18', 'moving', 1)");
  let r = await step1();
  assert.deepEqual([r.status, r.body.code], [409, "busy"]);
  assert.equal((await owner()).owner, "site");
  await X.runQuery("DELETE FROM policy_runs WHERE key = 'treasury:D2026-11-18'");
  r = await step1();
  assert.equal(r.status, 200);
  const ret = JSON.parse(r.body.text);
  // no site spend since the flip: Pepe's push from before the hand-back already carries the same totals - but it is older than it
  const pushed = (await X.ES.getDocs()).econ_treasury.doc;
  assert.deepEqual(X.BH.pushBehind(ret, pushed), [], "the totals match");
  r = await confirm(ret && r.body.key);
  assert.deepEqual([r.status, r.body.code], [409, "push_behind"]);
  assert.match(r.body.error, /before the hand-back/);
  assert.equal((await owner()).owner, "cutting");
  void ex;
});

test("a spend racing rollback step 1: the hand-back is built inside the step's transaction - its totals = spentOf, the spend in it or refused 423", async () => {
  await X.handOver();
  for (let i = 0; i < 3; i++) {
    if (i) { await X.wipe(); await X.runQuery("DELETE FROM policy_effects"); await X.handOver(); }
    const sp = X.B.spend(H.spendBody({ key: `beg:race-${i}`, amount: 700 + i }));
    const rb = X.BH.rollbackBudget({ feature: "budget" }, "owner_cf");
    const [s, r] = await Promise.all([sp, rb]);
    const ret = JSON.parse(r.text);
    const spent = await X.B.spentOf(WEEK);
    for (const g of X.B.GROUPS) assert.equal(ret.week.spent[g], spent[g] || 0, `${g} (the spend ${s.json.state})`);
    if (s.json.state === "paid") assert.equal(ret.week.spent.roomgames, 12000 + 700 + i, "the paid spend is in the hand-back");
    else assert.equal(s.status, 423);
  }
});

// ── a 04:00 UTC payout while the week is being handed back ──
test("rollback step 2 with a budget effect since the hand-back: Pepe's push carrying it (site_spends) confirms; without it applied too; a bare difference doesn't", async () => {
  await X.handOver();
  const r1 = (await step1()).body;
  const ret = JSON.parse(r1.text);
  await tick();
  const [k, e] = ACT();
  await X.C.effect(k, e);
  const doc = X.K.applyReturn((await X.ES.getDocs()).econ_treasury.doc, ret);
  // a difference with no effect key behind it: refused
  const bare = JSON.parse(JSON.stringify(doc));
  bare.week.spent.activity = int(bare.week.spent.activity) + 1234;
  await pushDoc(bare);
  let r = await confirm(r1.key);
  assert.deepEqual([r.status, r.body.code], [409, "push_behind"]);
  assert.match(r.body.error, /spent\.activity/);
  // Pepe counted it (switch off after his step 7) and says so in site_spends: the hand-back + the effect
  const counted = JSON.parse(JSON.stringify(bare));
  counted.site_spends = { [k]: { week: WEEK, group: "activity", amount: 1234 } };
  await pushDoc(counted);
  r = await confirm(r1.key);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await X.C.meta("returned:budget")).late, [k]);
});

test("rollback step 2: an effect Pepe hasn't applied yet isn't expected (he counts it after the confirm); a week_share for the returned week may stand in", async () => {
  await X.handOver();
  const r1 = (await step1()).body;
  const ret = JSON.parse(r1.text);
  await tick();
  const [k, e] = ACT();
  await X.C.effect(k, e);
  await X.C.effect(`week_share:${WEEK}`, { engine: "treasury", period: WEEK, kind: "week_share", data: { week: WEEK, share: 777777, release_per_day: 11111 } });
  const doc = X.K.applyReturn((await X.ES.getDocs()).econ_treasury.doc, ret);
  doc.week.share = 777777; doc.week.release_per_day = 11111;              // Pepe applied the week_share, not yet the spend
  await pushDoc(doc);
  const r = await confirm(r1.key);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await count("policy_effects", "key = ? AND acked_at IS NULL", [k]), 1, "still waiting for Pepe");
});

test("a cancelled rollback counts the 04:00 payout in the site's own week (once) and acks it; one Pepe's push says he counted isn't counted again", async () => {
  await X.handOver();
  const before = await X.B.spentOf(WEEK);
  const r1 = (await step1()).body;
  await tick();
  const [k1, e1] = ACT(1, 1234);
  const [k2, e2] = ACT(2, 50);
  await X.C.effect(k1, e1);
  await X.C.effect(k2, e2);
  await X.C.effect("week_share:W2026-11-23", { engine: "treasury", period: "W2026-11-23", kind: "week_share", data: { week: "W2026-11-23", share: 4242, release_per_day: 606 } });
  const doc = (await X.ES.getDocs()).econ_treasury.doc;
  await pushDoc(Object.assign({}, doc, { site_spends: { [k2]: { week: WEEK, group: "activity", amount: 50 } } }));
  const r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", cancel: true });
  assert.deepEqual([r.body.ok, r.body.owner, r.body.folded], [true, "site", [k1]]);
  const after = await X.B.spentOf(WEEK);
  assert.equal(int(after.activity), int(before.activity) + 1234, "the payout counted on the site, once");
  assert.equal(await count("incentive_spends", "key = ? AND status = 'paid' AND grp = 'activity' AND amount = 1234", [`return:${r1.key.slice(0, 12)}:${k1}`]), 1);
  assert.equal(await count("policy_effects", "acked_at IS NULL"), 0, "acked: Pepe never applies them");
  assert.deepEqual((await X.getQuery("SELECT share, release_per_day FROM incentive_weeks WHERE eid = 'W2026-11-23'"))[0], { share: 4242, release_per_day: 606 });
  // the next hand-back carries it
  const r2 = (await step1()).body;
  assert.equal(JSON.parse(r2.text).week.spent.activity, int(before.activity) + 1234);
});

// ── the freeze's pools prerequisite; the web flip's same-site checks ──
test("the freeze refuses while the pools aren't live on the site", async () => {
  await X.P._setMeta("live", false);
  X.P._forgetLive();
  try {
    const r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true, via: "chat" });
    assert.deepEqual([r.status, r.body.code], [409, "not_ready"]);
    assert.match(r.body.error, /pools/);
    assert.equal((await owner()).owner, "pepe");
  } finally { await X.P._setMeta("live", true); X.P._forgetLive(); }
});

test("the web flip: a foreign Origin, or no X-Requested-With, is refused cross_site before anything else", async () => {
  const ex = await X.handOver({ flip: false });
  const body = { key: ex.sha, note: "the hand-over, go", password: "pw-right" };
  let r = await web("/api/admin/policy/budget/flip", WEB.owner, body, { headers: { origin: "https://elsewhere.example" } });
  assert.deepEqual([r.status, r.body.code], [403, "cross_site"]);
  r = await web("/api/admin/policy/budget/flip", WEB.owner, body, { headers: { "X-Requested-With": null } });
  assert.deepEqual([r.status, r.body.code], [403, "cross_site"]);
  assert.equal((await owner()).owner, "cutting");
});

// ── the verify's balance at the export; the import's balance guard ──
test("verify: an incentive pool move after the export's balance_at is taken off - the balance at the export still equals Pepe's", async () => {
  const ex = await X.handOver({ flip: false });
  assert.equal((await X.BH.verifyBudget({})).ok, true);
  await X.tx(() => X.P.move({ key: "test-after-export-1", legs: [["incentives", -777], ["reserve", 777]], terminal: true }));
  const v = await X.BH.verifyBudget({});
  assert.equal(v.ok, true, JSON.stringify(v.lines.filter((l) => l.level === "FAIL")));
  assert.equal(v.verify.balance.site, int(ex.p.balance));
});

test("the import's money guard: a balance that moved inside its transaction rolls it back (money_rows)", async () => {
  await X.freeze(true);
  const ex = await X.exportOf();
  await X.stand(ex);
  const real = X.HO.moneySums;
  let n = 0;
  X.HO.moneySums = async (...a) => { const s = await real(...a); if (n++ % 2) s.users = (Number(s.users) || 0) + 1; return s; };
  try {
    assert.equal(await code(X.imp(ex)), "money_rows");
  } finally { X.HO.moneySums = real; }
  assert.equal(await count("incentive_spends"), 0, "nothing written");
  assert.equal(await count("policy_handovers", "feature = 'budget'"), 0);
});

// ── the preflight's lines ──
const pf = async (o = {}) => PB.budgetHandoverChecks(await PB.gather(), Object.assign({ strict: true }, o));
const line = (r, re) => r.find((x) => re.test(x.check));
test("preflight: an import that differs from Pepe's numbers FAILs 'verify at the export'; another week digest FAILs 'import = Pepe's export'", async () => {
  await X.freeze(true);
  const ex = await X.exportOf({ edit: (p) => { p.groups.misc.remaining += 7; } });
  await X.stand(ex);
  await X.imp(ex);
  let r = await pf();
  assert.equal(line(r, /verify at the export = 0 diff/).level, "FAIL");
  assert.match(line(r, /verify at the export = 0 diff/).detail, /misc/);
  assert.equal(line(r, /import = Pepe's export/).level, "PASS");
  await rep({ week_digest: "f".repeat(64) });
  r = await pf();
  assert.equal(line(r, /import = Pepe's export/).level, "FAIL");
  assert.match(line(r, /import = Pepe's export/).detail, /digest differs/);
});

test("preflight: the guard days FAIL where Pepe's switch has been on but not for 7 days (staging), or with --require-guard; INFO where it never was (prod)", async () => {
  const now = Date.now();
  const day = (i) => new Date(now - i * 86400e3).toISOString().slice(0, 10);
  let r = await pf({ now });
  assert.equal(line(r, /guard hits/).level, "INFO", "prod: never on here");
  r = await pf({ now, requireGuard: true });
  assert.equal(line(r, /guard hits/).level, "FAIL", "the staging read with --require-guard");
  const s0 = await PB.gather();
  assert.equal(PB.preflight(s0, { budget: true, requireGuard: true }).find((x) => /guard hits/.test(x.check)).level, "FAIL", "preflight() passes --require-guard on");
  assert.equal(PB.preflight(s0, { budget: true }).find((x) => /guard hits/.test(x.check)).level, "INFO");
  assert.equal(line(await pf({ now, strict: false, requireGuard: true }), /guard hits/).level, "INFO", "not strict: information");
  await X.tx(() => X.BH.storeReport(X.BH.cleanReport({ v: 1, at: Math.floor(now / 1000), mode: "on", switch: true, on_days: [day(1), day(2)], guard: { total: 0, days: {} } })));
  r = await pf({ now });
  assert.equal(line(r, /guard hits/).level, "FAIL", "on for 2 of 7 days");
  assert.match(line(r, /guard hits/).detail, /only 2 of 7 days/);
  await X.tx(() => X.BH.storeReport(X.BH.cleanReport({ v: 1, at: Math.floor(now / 1000), mode: "on", switch: true, on_days: [1, 2, 3, 4, 5, 6, 7].map(day), guard: { total: 0, days: {} } })));
  assert.equal(line(await pf({ now }), /guard hits/).level, "PASS");
  const s = await PB.gather();
  assert.equal(PB.preflight(s, { budget: true, requireGuard: true }).find((x) => /guard hits/.test(x.check)).level, "PASS", "preflight() passes --require-guard on");
});

// ── the smoke line after the flip ──
test("smoke 'Pepe since the flip': the hold's refusals before the flip don't count; a rise since does; an outbox still sending is a WAIT", async () => {
  const ex = await X.handOver({ flip: false });
  await rep({ hold_refusals: 3 });
  await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "go" });
  assert.equal((await X.C.meta(`budget_flip:${ex.sha}`)).pepe_hold_refusals, 3);
  const T = Math.floor(Date.now() / 1000) - 5;
  const after = { mode: "on", switch: true, hold: null, hold_refusals: 3, outbox: 2, unknown: 0, guard: { total: 0, days: {} } };
  await rep(after);
  const lineOf = async () => (await X.BH.smokeLines({ since: T })).lines.find((l) => l.check === "Pepe since the flip");
  let l = await lineOf();
  assert.equal(l.level, "WAIT", l.detail);
  assert.match(l.detail, /hold refusals since the flip 0 · outbox 2/);
  await rep(Object.assign({}, after, { outbox: 0 }));
  assert.equal((await lineOf()).level, "PASS");
  await rep(Object.assign({}, after, { outbox: 0, hold_refusals: 4 }));
  l = await lineOf();
  assert.equal(l.level, "FAIL"); assert.match(l.detail, /hold refusals since the flip 1/);
});

// ── the legacy sweep: the owner re-read inside each claim's transaction ──
test("the legacy sweep: the budget handed back while it loops (after its read) - the next claim's transaction sees it and settles nothing", async () => {
  await X.handOver();
  await X.runQuery("INSERT INTO reserve_claims (claimId, flow, userId, type, amount, settled, created) VALUES ('lg-inc-1', 'incentives:levelup', 'u1', 'x', 300, 0, '2026-11-18 10:00:00')");
  await X.runQuery("INSERT INTO reserve_claims (claimId, flow, userId, type, amount, settled, created) VALUES ('lg-flash-1', 'flash:house:casino', 'u1', 'x', 900, 0, '2026-11-18 10:00:01')");
  const IT = X.P._inTx;
  const real = IT.applyLegs;
  IT.applyLegs = async (...a) => {
    const r = await real(...a);
    if (String(a[0]) === "claim:lg-inc-1") {                     // the first claim's settle: a rollback's step 1 lands right after it
      await X.runQuery("UPDATE policy_ownership SET owner = 'cutting', return_sha = ? WHERE feature = 'budget'", ["c".repeat(64)]);
    }
    return r;
  };
  let res;
  try { res = await X.B.sweepLegacyClaims(); } finally { IT.applyLegs = real; X.PC.forget(); }
  assert.equal(res.settled, 1, JSON.stringify(res));
  const rows = Object.fromEntries((await X.getQuery("SELECT claimId, settled FROM reserve_claims WHERE claimId LIKE 'lg-%'")).map((r) => [r.claimId, r.settled]));
  assert.deepEqual(rows, { "lg-inc-1": 1, "lg-flash-1": 0 }, "the flash claim waits (Pepe's again)");
  const key = "fx-" + "site-lg-flash-1".replace(/[^A-Za-z0-9_-]/g, "").slice(-48);
  assert.equal(await count("fed_records", "key = ?", [key]), 0, "no Fed loan opened for it");
});

function int(v) { return Math.trunc(Number(v) || 0); }
