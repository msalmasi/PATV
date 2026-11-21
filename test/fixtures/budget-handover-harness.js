// Helper for the incentive week's hand-over tests (not a test itself): the budget harness (test/fixtures/budget-harness.js) plus what a
// hand-over needs - every config key on the site and the site owning the settings, the engines live, Pepe's owner role, Pepe's pushed
// record, and his export / report as the rehearsal kit stands them in (tools/budget-rehearse.js).
"use strict";
const path = require("path");
const H = require("./budget-harness");

const DOC = (over = {}) => Object.assign({
  week: { id: H.WEEK, budgets: {}, spent: { roomgames: 12000, levelup: 50000, welcome: 3000, misc: 500 }, share: 642187, release_per_day: 91741 },
  weeks: [{ id: "W2026-11-09", budgets: {}, spent: { roomgames: 9000, misc: 100, levelup: 70000 }, share: 600000, release_per_day: 85714 },
          { id: "W2026-11-02", budgets: {}, spent: { welcome: 4500 }, share: null, release_per_day: null }],
  days: { "D2026-11-16": { done: 1 }, "D2026-11-17": { done: 1 } }, settled: { "claim-p1": 1795310000, "claim-p2": 1795320000.25, "claim-p3": 1795330000 },
  unsure: {}, site_spends: {}, bank_lent: [], flag_log: [], armed_at: 1790000000 }, over);
const MON = (over = {}) => Object.assign({ days: { "D2026-11-17": {} }, activity: {}, paused: false, notified: {}, house_retry: {}, flash_repaid: {}, uncovered: {}, refund_cover: {} }, over);

async function boot(repo, opts = {}) {
  const X = await H.boot(repo, opts);
  const S = X.R("policy", "cfgspec");
  const snap = await X.PC.load();
  const missing = S.KEYS.filter((k) => !(k in snap.cfg));
  if (missing.length) await X.tx(() => X.PC.writeChanges(missing.map((k) => [k, undefined, S.SPEC[k].default]), { by: "test", via: "migration", snap }));
  await X.tx(() => X.PC.putOwner("cfg", "site", { by: "test" }));
  X.PC.forget();
  X.B = X.R("policy", "budget");
  await X.B.init();
  await X.C.setMode("treasury", "live", { by: "test" });
  await X.C.setMode("monetary", "live", { by: "test" });
  const SR = X.R("staffroles");
  await SR.init();
  await X.runQuery("INSERT OR REPLACE INTO pepe_roles (login, role, ts) VALUES ('owner_cf', 'owner', 1), ('admin_cf', 'admin', 1)");
  await X.R("adminaudit").init();
  X.HO = X.R("policy", "handover");
  X.BH = X.R("policy", "budgethandover");
  X.K = X.R("tools", "budget-rehearse");
  X.alerts = [];
  X.R("opsalerts").alert = async (a) => { X.alerts.push(a); return { admins: 0 }; };
  X.doc = DOC;
  /** Pepe's pushed record (econ_docs), the next rev. */
  X.push = async (treasury = DOC(), monetary = MON()) => {
    const docs = await X.ES.getDocs();
    await X.ES.putDocs({ econ_treasury: { doc: treasury, rev: ((docs.econ_treasury || {}).rev || 0) + 1 }, econ_monetary: { doc: monetary, rev: ((docs.econ_monetary || {}).rev || 0) + 1 } }, { force: true });
  };
  /** Pepe's export v2 (the kit's builder, from the pushed record), optionally changed by `edit(p)` - then re-encoded. */
  X.exportOf = async ({ edit = null, at, treasury } = {}) => {
    const ex = await X.K.buildExport({ tag: "tst", at, treasury });
    if (!edit) return ex;
    const p = JSON.parse(ex.text);
    edit(p);
    const text = X.BH.canon(p);
    const crypto = require("crypto");
    return { p, text, sha: crypto.createHash("sha256").update(Buffer.from(text, "ascii")).digest("hex"), size: Buffer.byteLength(text, "ascii") };
  };
  X.stand = (ex) => X.K.standInPepe(ex, { tag: "tst" });
  X.imp = (ex, o = {}) => X.BH.importBudget(Object.assign({ text: Buffer.from(ex.text, "ascii"), sha: ex.sha, size: ex.size, actor: "owner_cf" }, o));
  X.freeze = (on = true, o = {}) => X.HO.freeze(Object.assign({ feature: "budget", actor: "owner_cf", on, via: "chat" }, o));
  /** freeze -> export -> Pepe stood in -> import (-> flip): the whole hand-over. -> the export */
  X.handOver = async ({ flip = true, treasury } = {}) => {
    await X.freeze(true);
    const ex = await X.exportOf({ treasury });
    await X.stand(ex);
    await X.imp(ex);
    if (flip) await X.BH.flipBudget({ key: ex.sha, actor: "owner_cf", note: "test" });
    return ex;
  };
  /** Back to the start: Pepe owns the week, no hand-over row of any kind, no incentive_* row. */
  X.wipe = async () => {
    await X.tx(async () => {
      for (const t of ["incentive_spends", "incentive_settled", "incentive_weeks", "reserve_claims"]) await X.runQuery(`DELETE FROM ${t}`);
      await X.runQuery("DELETE FROM policy_handovers WHERE feature IN ('budget', 'budget_return')");
      await X.runQuery("DELETE FROM policy_meta WHERE key LIKE 'budget_%' OR key = 'returned:budget'");
      await X.PC.putOwner("budget", "pepe", { by: "test" });
      await X.runQuery("UPDATE policy_ownership SET handover_key = NULL, paused = 0, return_sha = NULL, return_at = NULL WHERE feature = 'budget'");
    });
    X.PC.forget();
    await X.PC.snapshot({ fresh: true });
    X.setNow(H.T0);
    await X.push();
  };
  /** Row counts of every table (a dry run / a refusal must leave them all equal). */
  X.allCounts = async () => {
    const out = {};
    for (const r of await X.getQuery("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")) {
      out[r.name] = Number((await X.getQuery(`SELECT COUNT(*) AS n FROM "${r.name}"`))[0].n);
    }
    return out;
  };
  await X.push();
  return X;
}
module.exports = Object.assign({}, H, { boot, DOC, MON, budgetBoot: H.boot });
