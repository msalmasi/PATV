// The incentive week's hand-over tools (policy/budgethandover.js + the budget branches of policy/handover.js): the freeze, Pepe's report,
// the import (absolute per-group totals, idempotent by sha, every refusal, the dry run, --force), the verify, the flip (every check,
// one transaction), the legacy sweep after it, the rollback (step 1's hand-back built in its transaction, step 2's retirement so the week
// can be handed over again, cancel), the engines' week while it is being handed back, and the order guards.
//   NODE_PATH=G:/PATV/node_modules node --test test/policy-budget-handover.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const H = require("./fixtures/budget-handover-harness");

H.setProcess("policy-budget-handover");
const repo = path.resolve(__dirname, "..");
const { T0, WEEK, M } = H;
let X, server, base;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.assign({ password: "bot" }, body)) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const count = async (t, where = "1=1", args = []) => Number((await X.getQuery(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`, args))[0].n);
const owner = async () => (await X.PC.ownership()).budget;
const code = (p) => p.then(() => "ok", (e) => e.code || e.message);

const WEB = { owner: "w_owner", admin: "w_admin" };
const CTL = () => X.R("pepecontrol");
async function web(p, who, body, { csrf = true } = {}) {
  const headers = { "content-type": "application/json", "x-test-user": who, "X-Requested-With": "fetch", origin: base, host: new URL(base).host };
  if (csrf) headers["x-csrf-token"] = CTL().csrfToken(who === WEB.owner ? "wown" : "wadm");
  const r = await fetch(base + p, { method: "POST", headers, body: JSON.stringify(body || {}) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const getJ = (p, who) => fetch(base + p, { headers: { "x-test-user": who } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
test.before(async () => {
  X = await H.boot(repo);
  const h = await require("bcrypt").hash("pw-right", 4);
  await X.runQuery("INSERT INTO users (userId, username, password, class, camfrogUsername) VALUES (?, 'wown', ?, 'Admin', 'Owner_CF'), (?, 'wadm', ?, 'Admin', 'admin_cf')", [WEB.owner, h, WEB.admin, h]);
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
test.beforeEach(async () => { await X.wipe(); X.alerts.length = 0; });

// ── freeze ──
test("freeze: an owner's, never Telegram, only with every prerequisite, outside the windows; both directions dup; audited", async () => {
  let r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "admin_cf", on: true });
  assert.equal(r.status, 403); assert.equal(r.body.code, "owner_only");
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true, via: "telegram" });
  assert.equal(r.status, 403); assert.equal(r.body.code, "telegram");
  assert.equal((await owner()).owner, "pepe");
  // the prerequisites, each one
  await X.C.setMode("monetary", "shadow", { by: "test" });
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true });
  assert.equal(r.status, 409); assert.equal(r.body.code, "not_ready"); assert.match(r.body.error, /engines/);
  await X.C.setMode("monetary", "live", { by: "test" });
  await X.F.setMeta("live", false); X.F.forgetLive();
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true });
  assert.equal(r.body.code, "not_ready"); assert.match(r.body.error, /Fed/);
  await X.F.setMeta("live", true); X.F.forgetLive();
  await X.tx(() => X.PC.putOwner("cfg", "pepe", { by: "test" }));
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true });
  assert.equal(r.body.code, "not_ready"); assert.match(r.body.error, /settings/);
  await X.tx(() => X.PC.putOwner("cfg", "site", { by: "test" }));
  await X.owner("pepe", 1);
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true });
  assert.equal(r.body.code, "paused");
  await X.owner("pepe", 0);
  // the windows: 03:00-05:00 UTC any day, Sunday 20:00 - Monday 05:00 UTC
  for (const at of [Date.UTC(2026, 10, 18, 3, 0, 0), Date.UTC(2026, 10, 18, 4, 59, 0), Date.UTC(2026, 10, 22, 20, 0, 0), Date.UTC(2026, 10, 23, 2, 0, 0)]) {
    X.setNow(at);
    r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true });
    assert.equal(r.body.code, "window", new Date(at).toISOString());
  }
  X.setNow(Date.UTC(2026, 10, 18, 5, 0, 0));
  assert.equal((await owner()).owner, "pepe", "nothing frozen by any refusal");
  const audits = await count("policy_audit", "engine = 'feature:budget'");
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "Owner_CF", on: true });
  assert.deepEqual([r.status, r.body.owner, r.body.was], [200, "cutting", "pepe"]);
  assert.equal((await owner()).owner, "cutting");
  assert.ok((await X.C.meta("budget_freeze")).wall > 0);
  assert.equal(await count("policy_audit", "engine = 'feature:budget'"), audits + 1);
  assert.equal(await count("admin_audit", "action = 'policy.handover' AND detail LIKE '%\"freeze\"%'"), 1);
  assert.equal((await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true })).body.dup, true);
  // while cutting the site behaves as Pepe-owned: /spend 423, nothing recorded
  const sp = await post("/api/policy/bot/spend", H.spendBody({ key: "beg:frozen-1" }));
  assert.equal(sp.status, 423); assert.equal(await count("incentive_spends"), 0);
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: false });
  assert.deepEqual([r.body.ok, r.body.owner], [true, "pepe"]);
  assert.equal((await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: false })).body.dup, true);
  await X.owner("site");
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: true });
  assert.deepEqual([r.status, r.body.code], [409, "site_owned"]);
  r = await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: false });
  assert.deepEqual([r.status, r.body.code], [409, "site_owned"]);
});

test("the budget's cutover is the owner's flip on the site; begin / commit / verify still refuse it", async () => {
  let r = await post("/api/policy/bot/handover/cutover", { feature: "budget", actor: "owner_cf", key: "a".repeat(64) });
  assert.deepEqual([r.status, r.body.code], [409, "flip_on_admin"]);
  assert.match(r.body.error, /\/admin\/economy#budgets/);
  r = await post("/api/policy/bot/handover/begin", { feature: "budget", actor: "owner_cf", key: "a".repeat(64), size: 10, chunks: 1 });
  assert.deepEqual([r.status, r.body.code], [409, "not_ready"]);
});

// ── the report ──
test("Pepe's report: stored with the site's receive time, the days merged (30 kept), clipped, capped; the answer names what he follows", async () => {
  const days = {};
  for (let i = 0; i < 35; i++) days[new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10)] = { _fund: i % 3 === 0 ? 1 : 0 };
  let r = await post("/api/policy/bot/budget/report", { v: 1, at: 1795003200, version: "1.99aoy" + "x".repeat(100), mode: "hold", switch: false,
    hold: { on: true, since: 1795003000, by: "owner_cf", why: "handover", state: "frozen" }, week_digest: "b".repeat(64), week_changed_at: 1795002000,
    drain: { ok: true, at: 1795003100, items: [["held", 100, true], ["quiet", 61, true], ["x".repeat(99), 1.7, "yes"]] }, held: 2.9, guard: { total: 3, days },
    on_days: ["2026-11-01", "bad", "2026-11-02"], extra: "dropped" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ["claims", "frozen_since", "handover_key", "import_key", "ok", "owner", "paused", "return_sha"]);
  assert.deepEqual([r.body.owner, r.body.import_key, r.body.frozen_since], ["pepe", null, null]);
  const m = await X.C.meta("budget_pepe");
  assert.equal(m.version.length, 40); assert.equal(m.held, 2); assert.equal(m.extra, undefined); assert.equal(m.received_at, T0);
  assert.deepEqual(m.drain.items[2], ["x".repeat(40), 1, false]);
  const d = await X.C.meta("budget_pepe_days");
  assert.equal(Object.keys(d.guard).length, 30); assert.deepEqual(d.on, ["2026-11-01", "2026-11-02"]);
  await X.freeze(true);
  await X.runQuery("INSERT INTO reserve_claims (claimId, flow, userId, type, amount) VALUES ('rep-c1', 'incentives:levelup', 'u1', 'x', 25000), ('rep-c2', 'flash:house:wheel', 'u1', 'x', 800)");
  r = await post("/api/policy/bot/budget/report", { v: 1, mode: "hold" });
  assert.equal(r.body.owner, "cutting");
  assert.equal(r.body.frozen_since, Math.floor(T0 / 1000));
  assert.deepEqual(r.body.claims, { incentives: { n: 1, sum: 25000 }, flash: { n: 1, sum: 800 } });
  await X.runQuery("DELETE FROM reserve_claims WHERE claimId IN ('rep-c1', 'rep-c2')");
  r = await post("/api/policy/bot/budget/report", { v: 1, pad: "x".repeat(40 * 1024) });
  assert.equal(r.status, 413);
  assert.equal((await post("/api/policy/bot/budget/report", { password: "nope", v: 1 })).status, 403);
});

// ── the import ──
test("an import writes the week as absolute totals in one transaction: weeks upserted, 10 rows per week, uncounted markers; spentOf = Pepe's", async () => {
  await X.freeze(true);
  const ex = await X.exportOf();
  await X.stand(ex);
  const money = await X.HO.moneyCounts();
  const r = await X.imp(ex);
  assert.equal(r.ok, true); assert.equal(r.dry_run, false);
  assert.deepEqual([r.rows.weeks, r.rows.spends, r.rows.settled_new], [3, 30, 3]);
  assert.deepEqual(await X.HO.moneyCounts(), money, "no points row");
  const s12 = ex.sha.slice(0, 12);
  const row = (await X.getQuery("SELECT * FROM incentive_spends WHERE key = ?", [`import:${s12}:${WEEK}:roomgames`]))[0];
  assert.deepEqual([row.eid, row.grp, row.flow, row.amount, row.vault, row.dest_kind, row.dest_ref, row.status, row.via, row.ts, row.req_sha],
                   [WEEK, "roomgames", "import", 12000, null, "import", s12, "paid", "import", ex.p.at * 1000, ex.sha]);
  assert.deepEqual(JSON.parse(row.result), { ok: true, state: "paid", import: ex.sha, week: WEEK, group: "roomgames", amount: 12000 });
  assert.ok(X.B.KEY_RE.test(row.key));
  for (const w of [ex.p.econ_treasury.week].concat(ex.p.econ_treasury.weeks)) {
    const s = await X.B.spentOf(w.id);
    for (const g of X.B.GROUPS) assert.equal(s[g] || 0, w.spent[g] || 0, `${w.id}.${g}`);
  }
  const wk = (await X.getQuery("SELECT * FROM incentive_weeks WHERE eid = ?", [WEEK]))[0];
  assert.deepEqual([wk.share, wk.release_per_day, wk.via, wk.armed_at], [642187, 91741, "import", null]);
  assert.equal(wk.opened_at, Date.UTC(2026, 10, 16, 4) / 1000);
  const marks = await X.getQuery("SELECT * FROM incentive_settled ORDER BY claim_id");
  assert.deepEqual(marks.map((x) => [x.claim_id, x.grp, x.amount, x.seq, x.source]), [["claim-p1", null, 0, null, "import"], ["claim-p2", null, 0, null, "import"], ["claim-p3", null, 0, null, "import"]]);
  assert.equal(marks[1].ts, 1795320000250);
  const h = (await X.getQuery("SELECT * FROM policy_handovers WHERE key = ?", [ex.sha]))[0];
  assert.deepEqual([h.feature, h.state, h.size, h.chunks], ["budget", "imported", ex.size, 1]);
  assert.equal(h.blob, ex.text);
  const v = JSON.parse(h.verify);
  assert.deepEqual(v.differs, []); assert.equal(v.diff.levelup.remaining, 0);
  assert.equal((await X.C.meta("budget_import")).key, ex.sha);
  assert.equal(await count("policy_audit", "note LIKE ?", [`import ${s12}%`]), 1);
  assert.equal(await count("admin_audit", "action = 'policy.handover' AND admin_id = 'cli:owner_cf' AND detail LIKE '%\"import\"%'"), 1);
  // the same bytes again: dup, nothing written; a reserved key can never be a spend
  const before = await X.allCounts();
  const again = await X.imp(ex);
  assert.equal(again.dup, true);
  assert.deepEqual(await X.allCounts(), before);
  for (const key of [`import:${s12}:${WEEK}:misc`, "return:abc123456"]) {
    const sp = await post("/api/policy/bot/spend", H.spendBody({ key }));
    assert.deepEqual([sp.status, sp.body.error], [400, "bad key"], key);
  }
});

test("the dry run writes nothing (every table's row count equal) and answers what the import would write; it needs no owner", async () => {
  await X.freeze(true);
  const ex = await X.exportOf();
  await X.stand(ex);
  const before = await X.allCounts();
  const d = await X.imp(ex, { actor: "anybody", dryRun: true });
  assert.equal(d.dry_run, true);
  assert.deepEqual([d.rows.weeks, d.rows.spends, d.rows.settled_new], [3, 30, 3]);
  assert.deepEqual(d.verify.differs, []);
  assert.deepEqual(await X.allCounts(), before);
  assert.equal(await code(X.imp(ex, { actor: "anybody" })), "owner_only", "the real import is an owner's");
  assert.equal(await code(X.imp(ex, { actor: "admin_cf" })), "owner_only");
});

test("every refusal of the import writes nothing: size, sha, format, hold, pending, unsure, counts, week, day, push, report, owner, rows of its own", async () => {
  await X.freeze(true);
  const ex = await X.exportOf();
  await X.stand(ex);
  // what an import writes (the freeze / unfreeze and the stood-in pushes below write their own audit and meta rows)
  const WRITES = ["incentive_weeks", "incentive_spends", "incentive_settled", "policy_handovers", ...X.HO.MONEY_TABLES];
  const pick = (o) => Object.fromEntries(WRITES.filter((t) => t in o).map((t) => [t, o[t]]));
  const before = pick(await X.allCounts());
  const imports0 = await count("policy_audit", "note LIKE 'import %'");
  const same = async () => { assert.deepEqual(pick(await X.allCounts()), before); assert.equal(await count("policy_audit", "note LIKE 'import %'"), imports0); };
  assert.equal(await code(X.imp(ex, { size: ex.size + 1 })), "E_SIZE");
  assert.equal(await code(X.imp(ex, { sha: ex.sha.slice(0, 63) + (ex.sha[63] === "0" ? "1" : "0") })), "E_SHA");
  const variant = async (edit, label) => {
    await X.push();
    const v = await X.exportOf({ edit });
    await X.stand(v);
    return code(X.imp(v)).then((c) => { assert.ok(c, label); return c; });
  };
  assert.equal(await variant((p) => { p.v = 1; }), "E_FORMAT");
  assert.equal(await variant((p) => { delete p.week_digest; }), "E_FORMAT");
  assert.equal(await variant((p) => { p.groups.welcome.remaining = 1.5; }), "E_FORMAT");
  assert.equal(await variant((p) => { p.hold = null; p.docs = null; }), "E_NOT_HELD", "an export taken outside a hold (hold and docs null)");
  assert.equal(await variant((p) => { p.pending.topups = ["rc-1"]; }), "E_PENDING");
  assert.equal(await variant((p) => { p.econ_treasury.unsure = { "c-9": 1 }; p.counts.unsure = 1; }), "E_UNSURE");
  assert.equal(await variant((p) => { p.counts.settled = 9; }), "E_COUNTS");
  assert.equal(await variant((p) => { p.groups.roomgames.spent = 1; }), "E_COUNTS");
  assert.equal(await variant((p) => { delete p.groups.season; }), "E_COUNTS", "the group set is the 10 budget groups");
  assert.equal(await variant((p) => { p.econ_treasury.week.id = "W2026-11-09"; p.econ_treasury.weeks = []; p.counts.weeks = 0; }), "E_WEEK");
  assert.equal(await variant((p) => { p.at -= 86400; }), "E_DAY");
  // Pepe's push differs from the export
  await X.stand(ex);
  await X.push(Object.assign(X.doc(), { week: Object.assign(X.doc().week, { spent: { roomgames: 12001, levelup: 50000, welcome: 3000, misc: 500 } }) }));
  const e = await X.imp(ex).then(() => null, (x) => x);
  assert.equal(e.code, "E_DOCS"); assert.match(e.message, /week\.spent\.roomgames/);
  await X.push();
  // the report: stale, another export, his week moved after it
  await X.stand(ex);
  X.setNow(T0 + 301e3);
  assert.equal(await code(X.imp(ex)), "E_REPORT");
  X.setNow(T0);
  await X.stand(ex);
  const rep = await X.C.meta("budget_pepe");
  await X.tx(() => X.BH.storeReport(Object.assign({}, rep, { export: Object.assign({}, rep.export, { sha: "c".repeat(64) }) })));
  assert.equal(await code(X.imp(ex)), "E_REPORT");
  await X.tx(() => X.BH.storeReport(Object.assign({}, rep, { week_digest: "d".repeat(64) })));
  assert.equal(await code(X.imp(ex)), "E_REPORT");
  await X.tx(() => X.BH.storeReport(Object.assign({}, rep, { week_changed_at: ex.p.at + 5 })));
  assert.equal(await code(X.imp(ex)), "E_REPORT");
  await X.stand(ex);
  // the owner
  await X.freeze(false);
  assert.equal(await code(X.imp(ex)), "E_OWNER");
  assert.equal((await X.imp(ex, { dryRun: true })).dry_run, true, "a dry run may run before the freeze");
  await X.freeze(true);
  // a row of the site's own in one of the weeks
  await X.runQuery("INSERT INTO incentive_spends (key, eid, grp, flow, amount, status, ts, result) VALUES ('beg:own-1', 'W2026-11-09', 'roomgames', 'beg', 5, 'paid', 1, '{}')");
  const e2 = await X.imp(ex).then(() => null, (x) => x);
  assert.equal(e2.code, "E_EXISTS"); assert.match(e2.message, /W2026-11-09 \(1 spends/);
  await X.runQuery("UPDATE incentive_spends SET status = 'returned' WHERE key = 'beg:own-1'");
  assert.equal((await X.imp(ex, { dryRun: true })).ok, true, "a row a rollback retired never blocks");
  await X.runQuery("DELETE FROM incentive_spends WHERE key = 'beg:own-1'");
  await same();
});

test("one transaction: a failure after the rows were written leaves nothing; the money guard rolls an import back", async () => {
  await X.freeze(true);
  const ex = await X.exportOf();
  await X.stand(ex);
  const before = await X.allCounts();
  const C = X.C, real = C.setMeta;
  C.setMeta = async (k, v) => { if (k === "budget_import") throw new Error("boom after the rows"); return real(k, v); };
  try { assert.equal(await code(X.imp(ex)), "boom after the rows"); } finally { C.setMeta = real; }
  assert.deepEqual(await X.allCounts(), before);
  const HO = X.HO, mc = HO.moneyCounts;
  let n = 0;
  HO.moneyCounts = async () => { const o = await mc(); if (++n === 2) o.pool_moves = (o.pool_moves || 0) + 1; return o; };
  try { assert.equal(await code(X.imp(ex)), "money_rows"); } finally { HO.moneyCounts = mc; }
  assert.deepEqual(await X.allCounts(), before);
});

test("--force replaces an import before the flip (its rows gone, audited); never over a flipped one; another live import is refused without it", async () => {
  await X.freeze(true);
  const ex1 = await X.exportOf();
  await X.stand(ex1);
  await X.imp(ex1);
  const ex2 = await X.exportOf({ at: T0 / 1000 + 30 });
  await X.stand(ex2);
  assert.equal(await code(X.imp(ex2)), "E_OTHER_IMPORT");
  assert.equal(await code(X.imp(ex2, { force: true })), "note", "a note is required");
  const r = await X.imp(ex2, { force: true, note: "a later export" });
  assert.equal(r.rows.replaced.key, ex1.sha);
  assert.equal(r.rows.replaced.settled, 3);
  assert.equal(await count("incentive_spends", "key LIKE ?", [`import:${ex1.sha.slice(0, 12)}:%`]), 0);
  assert.equal((await X.getQuery("SELECT state FROM policy_handovers WHERE key = ?", [ex1.sha]))[0].state, "replaced");
  assert.equal(await count("incentive_settled", "source = 'import'"), 3, "the markers again, once");
  assert.equal(await count("policy_audit", "note LIKE ?", [`import ${ex2.sha.slice(0, 12)} over ${ex1.sha.slice(0, 12)}%`]), 1);
  for (const g of X.B.GROUPS) assert.equal((await X.B.spentOf(WEEK))[g] || 0, ex2.p.econ_treasury.week.spent[g] || 0);
  await X.BH.flipBudget({ key: ex2.sha, actor: "owner_cf", note: "t" });
  // after the flip: another export can't replace it - roll back first
  const ex3 = await X.exportOf({ at: T0 / 1000 + 60 });
  await X.tx(async () => { await X.PC.putOwner("budget", "cutting", { by: "t" }); });
  await X.stand(ex3);
  const e = await X.imp(ex3, { force: true, note: "a third export" }).then(() => null, (x) => x);
  assert.equal(e.code, "E_OTHER_IMPORT"); assert.match(e.message, /roll back first/);
});

// ── verify + flip ──
test("the flip: every check, one transaction, the alert, the funding block becomes the site's; a dup by key; the report at 119 s / 121 s", async () => {
  const ex = await X.handOver({ flip: false });
  const v = await X.BH.verifyBudget({});
  assert.equal(v.ok, true, JSON.stringify(v.lines.filter((l) => l.level === "FAIL")));
  assert.ok(v.lines.some((l) => l.check === "balance at the export" && l.level === "PASS"));
  // staleness of Pepe's report: 119 s passes, 121 s refuses
  X.setNow(T0 + 119e3);
  let c = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true });
  assert.equal(c.ok, true, JSON.stringify(c.checks.filter((x) => !x.ok)));
  X.setNow(T0 + 121e3);
  c = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true });
  assert.deepEqual(c.checks.filter((x) => !x.ok).map((x) => x.code), ["pepe_report"]);
  assert.equal(await code(X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "x" })), "pepe_report");
  assert.equal((await owner()).owner, "cutting", "refused: nothing changed");
  X.setNow(T0);
  await X.stand(ex);
  assert.equal(await code(X.BH.flipBudget({ key: "e".repeat(64), actor: "owner_cf", note: "x" })), "no_import");
  const audits = await count("policy_audit"), flips = await count("admin_audit", "action = 'policy.budget_flip'");
  const r = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "go", inServer: true });
  assert.deepEqual([r.ok, r.owner, r.week], [true, "site", WEEK]);
  const own = await owner();
  assert.deepEqual([own.owner, own.handover_key], ["site", ex.sha]);
  assert.equal((await X.C.meta(`budget_flip:${ex.sha}`)).week, WEEK);
  assert.equal(await count("policy_audit"), audits + 1);
  assert.equal(await count("admin_audit", "action = 'policy.budget_flip'"), flips + 1);
  await new Promise((res) => setImmediate(res));
  await X.BH.flushAlerts();
  assert.ok(X.alerts.some((a) => /handed over to the site/.test(a.title)));
  assert.equal(await X.B.isSite(), true);
  assert.equal((await X.FUND.claims()).filter((x) => String(x.flow).startsWith("incentives:")).length, 0);
  assert.equal((await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "again" })).dup, true);
  assert.equal(await count("policy_audit"), audits + 1, "a dup writes nothing");
  // a spend now counts against the imported totals
  const sp = await post("/api/policy/bot/spend", H.spendBody({ key: "beg:after-flip-1" }));
  assert.equal(sp.body.state, "paid"); assert.equal(sp.body.spent, 12000 + 2000);
});

test("the flip's refusals: not frozen, paused, a changed push, rows of the site's own, a rolled week, the window, a run moving, not ready", async () => {
  const ex = await X.handOver({ flip: false });
  const fails = async () => (await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true })).checks.filter((x) => !x.ok).map((x) => x.code);
  assert.deepEqual(await fails(), []);
  await X.owner("cutting", 1);
  assert.deepEqual(await fails(), ["paused"]);
  await X.owner("cutting", 0);
  await X.push(Object.assign(X.doc(), { settled: { "claim-p1": 1 } }));
  assert.deepEqual(await fails(), ["changed_since"]);
  await X.stand(ex);
  await X.runQuery("INSERT INTO incentive_settled (claim_id, seq, eid, grp, amount, ts, source) VALUES ('own-s1', 99, ?, 'misc', 5, 1, 'site')", [WEEK]);
  assert.deepEqual(await fails(), ["changed_since"], "the verify reads the import's own rows: only the count of the site's own row stops it");
  await X.runQuery("DELETE FROM incentive_settled WHERE claim_id = 'own-s1'");
  X.setNow(Date.UTC(2026, 10, 19, 3, 30, 0));
  await X.stand(ex);
  assert.ok((await fails()).includes("window"));
  X.setNow(Date.UTC(2026, 10, 23, 12, 0, 0));
  await X.stand(ex);
  assert.ok((await fails()).includes("week_rolled"));
  X.setNow(T0);
  await X.stand(ex);
  await X.runQuery("INSERT INTO policy_runs (key, engine, period, state, created) VALUES ('treasury:D2026-11-18', 'treasury', 'D2026-11-18', 'moving', 1)");
  assert.deepEqual(await fails(), ["busy"]);
  await X.runQuery("DELETE FROM policy_runs WHERE key = 'treasury:D2026-11-18'");
  await X.C.setMode("treasury", "shadow", { by: "t" });
  assert.deepEqual(await fails(), ["not_ready"]);
  await X.C.setMode("treasury", "live", { by: "t" });
  await X.freeze(false);
  assert.ok((await fails()).includes("not_frozen"));
});

test("verify_diff: one group off refuses; force must name exactly the differing groups; naming exactly them flips FORCED", async () => {
  await X.freeze(true);
  const ex = await X.exportOf({ edit: (p) => { p.groups.misc.remaining += 7; } });
  await X.stand(ex);
  const r = await X.imp(ex);
  assert.deepEqual(r.verify.differs, ["misc"]);
  let c = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true });
  assert.deepEqual(c.checks.filter((x) => !x.ok).map((x) => x.code), ["verify_diff"]);
  c = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true, force: ["misc", "turf"] });
  assert.deepEqual(c.checks.filter((x) => !x.ok).map((x) => x.code), ["force_mismatch"]);
  c = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true, force: ["welcome"] });
  assert.deepEqual(c.checks.filter((x) => !x.ok).map((x) => x.code), ["force_mismatch"]);
  const f = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "forced", force: ["misc"] });
  assert.deepEqual(f.forced, ["misc"]);
  await X.BH.flushAlerts();
  assert.ok(X.alerts.some((a) => /FORCED on misc/.test(a.title)));
  const v = await X.BH.verifyBudget({});
  assert.equal(v.ok, false); assert.ok(v.lines.some((l) => l.check === "misc remaining" && l.level === "FAIL"));
});

test("the digest rule: Pepe's week moved after the export (an _unfund) -> the flip refuses pepe_report; the import refuses E_REPORT", async () => {
  const ex = await X.handOver({ flip: false });
  const rep = await X.C.meta("budget_pepe");
  await X.tx(() => X.BH.storeReport(Object.assign({}, rep, { week_digest: "f".repeat(64), week_changed_at: ex.p.at + 30 })));
  const c = await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", check: true });
  assert.deepEqual(c.checks.filter((x) => !x.ok).map((x) => x.code), ["pepe_report"]);
  assert.match(c.checks.find((x) => x.code === "pepe_report").detail, /digest differs/);
});

test("the legacy sweep after the flip: incentives and flash claims settled once; a claim Pepe counted whose ack was lost is neither debited nor counted again", async () => {
  // a claim Pepe settled (his claim:<id> move landed, his mark in the export) whose ack never reached the site: still settled = 0 here
  await X.runQuery("INSERT INTO reserve_claims (claimId, flow, userId, type, amount) VALUES ('claim-p1', 'incentives:levelup', 'u1', 'x', 25000), ('lg-2', 'incentives:achievements', 'u1', 'x', 1200), ('lg-3', 'flash:house:wheel', 'u1', 'x', 800)");
  await X.tx(() => X.P._inTx.applyLegs("claim:claim-p1", [{ pool: "incentives", amount: -25000 }], { kind: "settle", via: "pepe" })
    .then((a) => X.P._inTx.recordMove("claim:claim-p1", { kind: "settle", via: "pepe", legs: [{ pool: "incentives", amount: -25000 }], net: a.net, ts: a.ts, result: { ok: true, key: "claim:claim-p1" } })));
  const ex = await X.handOver({ flip: false });
  const lines = (await X.BH.drain()).lines;
  assert.equal(lines.find((l) => l.check === "claims Pepe settled that are still open here").level, "WARN");
  assert.match(lines.find((l) => l.check === "website claims waiting").detail, /incentives 2 \(26,200 PAT\), flash 1/);
  await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "t" });
  const i0 = await X.P.balance("incentives"), f0 = await X.P.balance("reserve");
  const lv0 = (await X.B.spentOf(WEEK)).levelup || 0;
  assert.equal((await X.B.sweepLegacyClaims()).settled, 3);
  assert.equal(await count("reserve_claims", "settled = 0"), 0);
  assert.equal(await X.P.balance("incentives"), i0 - 1200, "only the claim Pepe never debited is debited");
  assert.equal(await X.P.balance("reserve"), f0 - 800, "the flash claim became the Fed's loan");
  assert.equal((await X.B.spentOf(WEEK)).levelup || 0, lv0, "the marker keeps the claim Pepe counted from being counted again");
  assert.equal((await X.B.spentOf(WEEK)).achievements, 1200);
  assert.equal((await X.B.sweepLegacyClaims()).settled, 0);
});

// ── the rollback ──
test("rollback step 1: the hand-back built in its transaction (canonical, = spentOf), 423 after, void allowed; a re-run the same bytes; the window", async () => {
  const ex = await X.handOver();
  await post("/api/policy/bot/spend", H.spendBody({ key: "beg:rb-1" }));
  await post("/api/policy/bot/spend", H.spendBody({ key: "beg:rb-2", amount: 1500 }));
  const spent = await X.B.spentOf(WEEK);
  // the start window refuses a start (and changes nothing)
  X.setNow(Date.UTC(2026, 10, 19, 3, 15, 0));
  let r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" });
  assert.deepEqual([r.status, r.body.code], [409, "window"]);
  assert.equal((await owner()).owner, "site");
  X.setNow(T0);
  assert.equal((await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", via: "telegram" })).status, 403);
  r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.phase, "returning");
  assert.equal(sha(Buffer.from(r.body.text, "ascii")), r.body.key); assert.equal(Buffer.byteLength(r.body.text), r.body.size);
  assert.ok(/^[\x20-\x7e]*$/.test(r.body.text), "ASCII only");
  const ret = JSON.parse(r.body.text);
  assert.equal(X.BH.canon(ret), r.body.text, "canonical");
  assert.deepEqual(Object.keys(ret), ["at", "by", "counts", "direction", "feature", "flip_key", "groups", "settled", "v", "week", "weeks"]);
  assert.equal(ret.flip_key, ex.sha); assert.equal(ret.week.id, WEEK); assert.deepEqual(ret.weeks, []);
  for (const g of X.B.GROUPS) assert.equal(ret.week.spent[g], spent[g] || 0, g);
  assert.equal(ret.week.spent.roomgames, 12000 + 2000 + 1500);
  assert.equal(ret.week.share, 642187);
  const own = await owner();
  assert.deepEqual([own.owner, own.return_sha, own.handover_key], ["cutting", r.body.key, ex.sha]);
  // spends wait; a key Pepe gives up on is voided for good
  const late = await post("/api/policy/bot/spend", H.spendBody({ key: "beg:rb-3" }));
  assert.equal(late.status, 423); assert.equal(await count("incentive_spends", "key = 'beg:rb-3'"), 0);
  const v = await post("/api/policy/bot/spend", { key: "beg:rb-never", void: true, reason: "gave_up" });
  assert.equal(v.body.code, "E_VOIDED");
  // a re-run (Pepe's answer lost): the same stored bytes - in the window too
  X.setNow(Date.UTC(2026, 10, 19, 3, 15, 0));
  const again = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" });
  X.setNow(T0);
  assert.equal(again.body.dup, true); assert.equal(again.body.text, r.body.text);
  // the unfreeze can't end it; the engines and the config can't roll back meanwhile
  assert.deepEqual((await post("/api/policy/bot/handover/freeze", { feature: "budget", actor: "owner_cf", on: false })).body.code, "returning");
  const SCH = X.R("policy", "scheduler");
  X.PC.forget();
  const er = await SCH.rollback({ key: "pr4-test-1", engines: ["treasury"], actor: "owner_cf" });
  assert.deepEqual([er.ok, er.code], [false, "order"]); assert.match(er.error, /being handed over/);
});

test("rollback step 2: push_behind until Pepe's push carries the totals by id; then pepe, the returned weeks retired, the keys still answering", async () => {
  const ex = await X.handOver();
  await post("/api/policy/bot/spend", H.spendBody({ key: "beg:r2-1" }));
  await X.B.takeClaim({ claimId: "site-c1", flow: "incentives:levelup", userId: "u1", type: "x", amount: 300 });
  const r1 = (await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" })).body;
  const ret = JSON.parse(r1.text);
  assert.deepEqual(ret.settled.map((x) => [x[0], x[2], x[3]]), [["site-c1", "levelup", 300]]);
  let r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: r1.key });
  assert.deepEqual([r.status, r.body.code], [409, "push_behind"], "no push since the hand-back");
  await new Promise((res) => setTimeout(res, 5));
  await X.push();                                                   // a push after it, but without the totals handed back
  r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: r1.key });
  assert.deepEqual([r.status, r.body.code], [409, "push_behind"]);
  assert.match(r.body.error, /spent\.roomgames/);
  assert.deepEqual((await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: "a".repeat(64) })).body.code, "sha_differs");
  const docs = await X.ES.getDocs();
  await X.ES.putDocs({ econ_treasury: { doc: X.K.applyReturn(docs.econ_treasury.doc, ret), rev: docs.econ_treasury.rev + 1 } }, { force: true });
  const money = await X.HO.moneyCounts();
  r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: r1.key });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await X.HO.moneyCounts(), money);
  assert.equal((await owner()).owner, "pepe"); assert.equal((await owner()).return_sha, null);
  assert.equal(r.body.retired.spends, 30 + 1); assert.equal(r.body.retired.settled, 1);
  assert.equal(await count("incentive_spends", "status = 'paid'"), 0);
  assert.equal(await count("incentive_spends", "status = 'returned'"), 31);
  const s = (await X.getQuery("SELECT grp, amount, seq, source FROM incentive_settled WHERE claim_id = 'site-c1'"))[0];
  assert.deepEqual([s.grp, s.amount, s.source], [null, 0, "returned"]); assert.ok(s.seq > 0, "the mirror's cursor keeps its seq");
  for (const w of [WEEK, "W2026-11-09", "W2026-11-02"]) assert.deepEqual(await X.B.spentOf(w), {}, w);
  assert.equal((await X.getQuery("SELECT state FROM policy_handovers WHERE key = ?", [ex.sha]))[0].state, "returned");
  assert.ok((await X.C.meta(`budget_flip:${ex.sha}`)).returned_at > 0);
  const st = await post("/api/policy/bot/spend-status", { key: "beg:r2-1" });
  assert.equal(st.body.state, "paid", "a retired key still answers paid");
  const resend = await post("/api/policy/bot/spend", H.spendBody({ key: "beg:r2-1" }));
  assert.deepEqual([resend.body.dup, resend.body.state], [true, "paid"], "and a resend its recorded answer");
  assert.equal((await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: r1.key })).body.dup, true);
  await X.BH.flushAlerts();
  assert.ok(X.alerts.some((a) => /rolled back to Pepe/.test(a.title)));
});

test("a rollback whose boundary passed before Pepe's push confirms by id; changed_since; cancel gives the week back to the site", async () => {
  const ex = await X.handOver();
  const r1 = (await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" })).body;
  const ret = JSON.parse(r1.text);
  // the Monday passed: Pepe pushes the returned week inside weeks[] and a new, empty current week
  const docs = await X.ES.getDocs();
  const d = X.K.applyReturn(docs.econ_treasury.doc, ret);
  d.weeks = d.weeks.concat([d.week]);
  d.week = { id: "W2026-11-23", budgets: {}, spent: {}, share: null, release_per_day: null };
  await X.ES.putDocs({ econ_treasury: { doc: d, rev: docs.econ_treasury.rev + 1 } }, { force: true });
  // a paid row after step 1 (defensive)
  await X.runQuery("INSERT INTO incentive_spends (key, eid, grp, flow, amount, status, ts, result) VALUES ('beg:late-1', ?, 'roomgames', 'beg', 1, 'paid', ?, '{}')", [WEEK, T0 + 5000]);
  X.setNow(T0 + 1000);
  let r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: r1.key });
  assert.deepEqual([r.status, r.body.code], [409, "changed_since"]);
  await X.runQuery("DELETE FROM incentive_spends WHERE key = 'beg:late-1'");
  // cancel instead: the site keeps the week under its hand-over key, spends are taken again
  r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", cancel: true });
  assert.deepEqual([r.body.ok, r.body.owner, r.body.cancelled], [true, "site", true]);
  const own = await owner();
  assert.deepEqual([own.owner, own.handover_key, own.return_sha], ["site", ex.sha, null]);
  assert.equal((await post("/api/policy/bot/spend", H.spendBody({ key: "beg:after-cancel" }))).body.state, "paid");
  // again, and confirm by id
  const r2 = (await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" })).body;
  const ret2 = JSON.parse(r2.text);
  const d2 = X.K.applyReturn((await X.ES.getDocs()).econ_treasury.doc, ret2);
  d2.weeks = d2.weeks.filter((w) => w.id !== WEEK).concat([d2.week]);
  d2.week = { id: "W2026-11-23", budgets: {}, spent: {}, share: null, release_per_day: null };
  await X.ES.putDocs({ econ_treasury: { doc: d2, rev: (await X.ES.getDocs()).econ_treasury.rev + 1 } }, { force: true });
  r = await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: r2.key });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test("the same week handed over again after a rollback: no E_OTHER_IMPORT / E_EXISTS, no key collision, spentOf = the new export, no claim counted twice", async () => {
  const ex1 = await X.handOver();
  await post("/api/policy/bot/spend", H.spendBody({ key: "beg:rh-1" }));
  await X.B.takeClaim({ claimId: "site-c2", flow: "incentives:levelup", userId: "u1", type: "x", amount: 400 });
  const r1 = (await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" })).body;
  const ret = JSON.parse(r1.text);
  const back = X.K.applyReturn((await X.ES.getDocs()).econ_treasury.doc, ret);
  await X.ES.putDocs({ econ_treasury: { doc: back, rev: (await X.ES.getDocs()).econ_treasury.rev + 1 } }, { force: true });
  await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: r1.key });
  // Pepe's own week after the unfreeze: the returned totals + one local spend
  const mine = JSON.parse(JSON.stringify(back));
  mine.week.spent.roomgames += 7;
  await X.push(mine);
  X.setNow(T0 + 120e3);
  await X.freeze(true);
  const ex2 = await X.exportOf({ treasury: mine });
  await X.stand(ex2);
  const imp = await X.imp(ex2);
  assert.equal(imp.ok, true);
  assert.notEqual(ex2.sha.slice(0, 12), ex1.sha.slice(0, 12));
  for (const w of [ex2.p.econ_treasury.week].concat(ex2.p.econ_treasury.weeks)) {
    const s = await X.B.spentOf(w.id);
    for (const g of X.B.GROUPS) assert.equal(s[g] || 0, Math.max(0, w.spent[g] || 0), `${w.id}.${g}`);
  }
  assert.equal(ex2.p.econ_treasury.week.spent.levelup, 50000 + 400, "the site's settled claim is in the totals it handed back");
  const counted = (await X.getQuery("SELECT claim_id FROM incentive_settled WHERE grp IS NOT NULL")).map((x) => x.claim_id);
  assert.deepEqual(counted, [], "site-c2 is a marker now: counted once, inside the totals");
  assert.equal((await X.BH.verifyBudget({})).ok, true);
  const f = await X.BH.flipBudget({ key: ex2.sha, actor: "owner_cf", note: "again" });
  assert.equal(f.owner, "site");
  assert.equal((await post("/api/policy/bot/spend-status", { key: "beg:rh-1" })).body.state, "paid");
});

test("while the week is being handed back the engines read the site's own record (+ the effects since), Pepe's doc once confirmed", async () => {
  const G = X.R("policy", "gather");
  const ex = await X.handOver();
  await post("/api/policy/bot/spend", H.spendBody({ key: "beg:gw-1" }));
  const stale = { week: { id: WEEK, budgets: {}, spent: { roomgames: 1 }, share: null, release_per_day: null } };
  assert.equal((await G.week(stale, T0 / 1000)).spent.roomgames, 14000, "site-owned: the site's record");
  const r1 = (await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf" })).body;
  await X.C.effect("bs-test-1", { engine: "monetary", period: "D2026-11-18", kind: "budget_spend", data: { week: WEEK, group: "activity", amount: 900 } });
  const w = await G.week(stale, T0 / 1000);
  assert.equal(w.spent.roomgames, 14000, "returning: still the site's record, not Pepe's stale doc");
  assert.equal(w.spent.activity, 900, "with the effects written since the hand-back");
  assert.equal(w.share, 642187);
  await X.runQuery("DELETE FROM policy_effects WHERE key = 'bs-test-1'");
  const back = X.K.applyReturn((await X.ES.getDocs()).econ_treasury.doc, JSON.parse(r1.text));
  await X.ES.putDocs({ econ_treasury: { doc: back, rev: (await X.ES.getDocs()).econ_treasury.rev + 1 } }, { force: true });
  await post("/api/policy/bot/handover/rollback", { feature: "budget", actor: "owner_cf", confirm_sha: r1.key });
  assert.equal((await G.week(stale, T0 / 1000)).spent.roomgames, 1, "Pepe's again: his doc");
  void ex;
});

test("frozen for the hand-over (cutting, nothing handed back) the engines still read Pepe's pushed week", async () => {
  const G = X.R("policy", "gather");
  await X.freeze(true);
  const own = await owner();
  assert.deepEqual([own.owner, own.return_sha || null], ["cutting", null]);
  const stale = { week: { id: WEEK, budgets: {}, spent: { roomgames: 1 }, share: null, release_per_day: null } };
  assert.equal((await G.week(stale, T0 / 1000)).spent.roomgames, 1, "frozen only: Pepe's doc is still the week");
});

test("the order guards: the config's rollback and the engines' are refused while the budget is frozen for its hand-over", async () => {
  await X.freeze(true);
  X.PC.forget();
  const SCH = X.R("policy", "scheduler");
  const r = await SCH.rollback({ key: "pr4-test-2", engines: ["treasury"], actor: "owner_cf" });
  assert.deepEqual([r.ok, r.code], [false, "order"]);
  const c = await post("/api/policy/bot/handover/rollback", { feature: "cfg", actor: "owner_cf" });
  assert.deepEqual([c.status, c.body.code], [409, "order"]);
  assert.match(c.body.error, /being handed over/);
});

test("drain: every line PASS on a clean freeze; FAIL with the item that isn't (no report, a stale one, a push before the freeze, an open effect)", async () => {
  await X.freeze(true);
  let d = await X.BH.drain();
  assert.equal(d.ok, false);
  assert.equal(d.lines.find((l) => l.check === "Pepe's report").level, "FAIL");
  const ex = await X.exportOf();
  await X.stand(ex);
  d = await X.BH.drain();
  assert.equal(d.ok, true, JSON.stringify(d.lines.filter((l) => l.level === "FAIL")));
  await X.C.effect("ws-test-1", { engine: "treasury", period: "W2026-11-16", kind: "week_share", data: { week: WEEK, share: 1 } });
  d = await X.BH.drain();
  assert.deepEqual(d.lines.filter((l) => l.level === "FAIL").map((l) => l.check), ["policy effects for Pepe"]);
  await X.runQuery("DELETE FROM policy_effects WHERE key = 'ws-test-1'");
  await X.tx(() => X.C.setMeta("budget_freeze", Object.assign({}, { at: T0, wall: Date.now() + 60000, by: "owner_cf" })));
  d = await X.BH.drain();
  assert.deepEqual(d.lines.filter((l) => l.level === "FAIL").map((l) => l.check), ["Pepe's econ_treasury pushed after the freeze and still the same since"]);
});

test("the smoke reads after the flip: a keyed !beg paid once, a level-up claim settled in one transaction, the gang tick INFO, Pepe since", async () => {
  await X.handOver();
  const T = Math.floor(Date.now() / 1000) - 5;
  let s = await X.BH.smokeLines({ since: T });
  assert.equal(s.lines.find((l) => l.check === "keyed !beg").level, "WAIT");
  X.setNow(Date.now());
  await post("/api/policy/bot/spend", H.spendBody({ key: "beg:smoke-1" }));
  X.FUND.sync(H.syncBody());
  await X.FUND.budgetAfterSync();
  await X.FUND.fundPayoutEx("u1", 3000, "levelup", "level up");
  X.setNow(T0);
  s = await X.BH.smokeLines({ since: T });
  assert.equal(s.lines.find((l) => l.check === "keyed !beg").level, "PASS", JSON.stringify(s.lines));
  assert.equal(s.lines.find((l) => l.check === "web level-up claim").level, "PASS", JSON.stringify(s.lines));
  assert.equal(s.lines.find((l) => l.check === "gang tick").level, "INFO");
});

test("a website claim over its group's weekly budget is refused inside its payout's transaction (settleClaimInTx's own check)", async () => {
  await X.handOver();
  const left = await X.B.remaining("misc");
  assert.equal(left, 350000 - 500, "misc: its budget less the imported total");
  const i0 = await X.P.balance("incentives");
  const r = await X.B.takeClaim({ claimId: "over-misc-1", flow: "incentives:redeem_codes", userId: "u1", type: "code", amount: left + 1 });
  assert.deepEqual([r.ok, r.code], [false, "E_OVER_BUDGET"]);
  assert.equal(await X.P.balance("incentives"), i0, "nothing debited");
  assert.equal(await count("reserve_claims", "claimId = 'over-misc-1'"), 0, "the claim row went with the refusal");
  assert.equal(await X.B.remaining("misc"), left, "nothing counted");
  const ok = await X.B.takeClaim({ claimId: "over-misc-2", flow: "incentives:redeem_codes", userId: "u1", type: "code", amount: left });
  assert.equal(ok.ok, true);
  assert.equal(await X.B.remaining("misc"), 0);
});

test("the owner's flip on /admin/economy#budgets: owners only, CSRF + same-site, a note, the password step-up; the panel's view says when it's ready", async () => {
  const ex = await X.handOver({ flip: false });
  let v = await getJ("/api/admin/policy/budget", WEB.owner);
  assert.equal(v.status, 200);
  assert.equal(v.body.handover.owner, "cutting"); assert.equal(v.body.handover.import.key, ex.sha);
  assert.equal(v.body.handover.flip_ready, true, JSON.stringify(v.body.handover.checks.filter((c) => c.level === "FAIL")));
  assert.equal(v.body.handover.can_flip, true);
  assert.ok(v.body.handover.drain.every((l) => l.level !== "FAIL"));
  assert.deepEqual(Object.keys(v.body.handover.verify_diff).sort(), X.B.GROUPS.slice().sort());
  assert.equal((await getJ("/api/admin/policy/budget", WEB.admin)).body.handover.can_flip, false, "an admin sees it, an owner flips it");
  const nonce = async () => (await web("/api/admin/econ/edit/nonce", WEB.owner, {})).body.nonce;
  const body = async (o = {}) => Object.assign({ key: ex.sha, note: "the hand-over, go", nonce: await nonce(), password: "pw-right" }, o);
  let r = await web("/api/admin/policy/budget/flip", WEB.admin, await body());
  assert.deepEqual([r.status, r.body.code], [403, "owner_only"]);
  r = await web("/api/admin/policy/budget/flip", WEB.owner, await body(), { csrf: false });
  assert.deepEqual([r.status, r.body.code], [403, "cross_site"]);
  r = await web("/api/admin/policy/budget/flip", WEB.owner, await body({ note: "x" }));
  assert.deepEqual([r.status, r.body.code], [400, "note"]);
  r = await web("/api/admin/policy/budget/flip", WEB.owner, await body({ password: "pw-wrong" }));
  assert.equal(r.status, 403);
  assert.equal((await owner()).owner, "cutting", "nothing flipped");
  r = await web("/api/admin/policy/budget/flip", WEB.owner, await body());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.owner, r.body.key], ["site", ex.sha]);
  assert.equal((await owner()).by, "wown (owner_cf)");
  assert.equal(await count("admin_audit", "action = 'policy.budget_flip' AND admin_id = ?", [WEB.owner]), 1);
  v = await getJ("/api/admin/policy/budget", WEB.owner);
  assert.equal(v.body.owner, "site"); assert.equal(v.body.handover.flip_ready, false);
});
