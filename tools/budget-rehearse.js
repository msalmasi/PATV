#!/usr/bin/env node
// tools/budget-rehearse.js - the rehearsal kit of the incentive week's hand-over (1.99apm; docs/policy-engines-cutover-runbook.md
// "The incentive budget's hand-over"). On a STAGING copy it runs the whole hand-over through the site's REAL code
// (policy/handover.js freeze / rollback, policy/budgethandover.js import / verify / flip, policy/budget.js spends and the legacy
// sweep) and the legs prod never had, with one PASS / FAIL line per step.
//
// COMMANDS (every one takes --db=<path to the staging copy's myapp.db>)
//   status                     read only: the owner, the freeze, the import, the flip, Pepe's report, the incentive pool, open legs
//   export --tag= --out=       a budget export v2 built from the copy's econ_docs (Pepe's pushed record), remaining / balance from the
//                              site's own engine, hold {by: "rehearsal:<tag>"}; the .sha256 beside it. For copies without a Pepe: it
//                              proves the site's half, not parity (that is the shared fixture and the PepeLab run)
//   sequence --tag= --actor=<an owner login on the copy> [--file= --sha= --size=] [--simulate-pepe] [--user=<a test account id>]
//            [--gang=<gang id>] [--until=drain|import|verify]
//                              freeze -> (with --simulate-pepe: the copy's docs vs the export listed as INFO, then Pepe's acked push
//                              and his report stood in) -> drain -> export (or --file) -> import dry run -> import -> verify -> flip ->
//                              legacy sweep -> smoke (a keyed spend paid once then dup; a website grant paid and settled in one tx;
//                              with --gang the gang tick). --until=<step> stops after that step with the budget still frozen: the rest
//                              by hand with tools/policy-backend.js (the runbook's commands) or a leg that runs before the flip (wrong-sha);
//                              the same command again stands Pepe's push and report in afresh (the freeze and the import answer dup)
//   leg --leg=<name> --tag= [--user= --actor= --gang= --flow= --amount=]
//       pool-refusal           the incentive pool emptied to amount - 1 (one keyed move between system pools): (a) a /spend paid by
//                              the pool refused E_INSUFFICIENT and terminal, (b) a website grant of a capped group refused "short",
//                              (c) the uncapped levelup refused "budget" and queued, never lost. `undo` puts the pools back
//       site-kill              a child process takes a /spend and is killed (SIGKILL) inside its transaction: nothing recorded, no
//                              move, the same key then paid once, then dup; the database's quick_check ok
//       rollback               after the sequence: two spends and a website claim, rollback step 1, a spend (423, nothing recorded),
//                              a void (refused E_VOIDED) and its key resent (still refused), Pepe's push stood in, step 2: totals =
//                              the site's, owner pepe, the engines read Pepe's week again. --late=<points>: a 04:00 UTC payout's
//                              effect written after step 1, counted by the stood-in Pepe (his site_spends) - the confirm takes it
//       rehandover            after `rollback`, on the same week: freeze -> push -> export -> import -> verify -> flip again
//       idempotent             the same export imported again: dup, nothing written
//       wrong-sha              (before the flip) a sha off by one: E_SHA; a second export over the first: refused, then --force
//       gangtick               --gang: a tagged turf tick with an incentive leg counted under its key (group turf), then reversed
//   undo --leg=pool-refusal --tag=   the setup's own keyed move reversed exactly
// Output: summary lines (PASS / FAIL / WAIT / INFO), then the evidence as JSON (--json: the JSON only). Exit codes: 0 ok, 2 refused,
// 3 a FAIL, 1 an error.
//
// SAFETY (the engines' rehearsal kit's guard, tools/policy-rehearse.js): PATV_ENV=staging + STAGING=1 + an existing myapp.db that is not prod's
// (never under /home/PATV or /home/PATV-backups, never a prod-shaped folder, never a hard link of prod's file) - checked before
// SQLite loads; no write between 03:30 and 04:30 UTC; setups move points only between the system pools, one keyed move
// (rehearse:<tag>:<leg>) + its receipt in one tx, with an exact undo; this process sends no alert (every alert is listed instead).
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const PR = require("./policy-rehearse");

const TAG_RE = /^[a-z][a-z0-9]{2,7}$/;
const LEGS = ["pool-refusal", "site-kill", "rollback", "rehandover", "idempotent", "wrong-sha", "gangtick"];
const UNTIL = ["drain", "import", "verify"];          // sequence --until=<step>: stop there, the budget still frozen (the steps after it by hand)
const KILL_WAIT_MS = 5000;
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const fmt = (n) => (n === null || n === undefined ? "-" : Number(n).toLocaleString("en-US"));
const int = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0; };
const k12 = (k) => String(k || "").slice(0, 12);
function refuse(message) { throw Object.assign(new Error(message), { refused: true }); }
const R = (...p) => require(path.join(__dirname, "..", ...p));
const BH = () => R("policy", "budgethandover");
const B = () => R("policy", "budget");
const HO = () => R("policy", "handover");
const PC = () => R("policy", "config");
const C = () => R("policy", "core");
const P = () => R("pools");
const nowS = () => Math.floor(C().nowMs() / 1000);
const alerts = [];
/** funding.js restores Pepe's last sync (the grant flows' routes) from the database asynchronously when it loads: in a fresh process
 *  (this CLI on a copy) its routes read "not routed" until that finishes - read them only after it. */
async function fundingReady() { const F = R("funding"); await F.init(); return F; }

function validTag(o) { if (!TAG_RE.test(o.tag || "")) refuse("--tag: 3-8 lowercase letters / digits, a letter first"); }
function noWindow() { if (PR.inWindow()) refuse("not between 03:30 and 04:30 UTC (the real 04:00 runs) - nothing written"); }
const idsOf = (x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.keys(x) : Array.isArray(x) ? x.map(String) : []).sort();
/** Pepe's week digest: sha256 of the canonical {week, settled ids, unsure ids} (pepe_budgetclient's, in this kit's own exports). */
function weekDigest(t) { return sha256(Buffer.from(BH().canon({ settled: idsOf(t.settled), unsure: idsOf(t.unsure), week: t.week || null }), "ascii")); }

// ── the export a copy without a Pepe stands in ──
async function docsNow() {
  const out = {};
  for (const r of await R("dbUtils").getQuery("SELECT name, doc, rev, updated FROM econ_docs WHERE name IN ('econ_treasury', 'econ_monetary')")) {
    out[r.name] = { doc: JSON.parse(r.doc), rev: Number(r.rev) || 0, updated: Number(r.updated) || 0 };
  }
  return out;
}
/** A budget export v2 from the copy's econ_docs (or `treasury` / `monetary` given). -> {p, text, sha, size} */
async function buildExport({ tag, at = nowS(), treasury = null, monetary = null, holdSince = null }) {
  const E = R("policy", "engines");
  const docs = await docsNow();
  const t0 = treasury || (docs.econ_treasury || {}).doc;
  const m0 = monetary || (docs.econ_monetary || {}).doc || {};
  if (!t0 || typeof t0 !== "object") refuse("the copy has no econ_treasury doc (Pepe's pushed record) - nothing to export");
  const k = await B().configNow();
  const hour = k.hour;
  const eid = E.epochId(at, hour);
  const t = JSON.parse(JSON.stringify(t0));
  let week = t.week && typeof t.week === "object" ? t.week : null;
  if (!week || week.id !== eid) {                                   // the week rolled on the copy: as Pepe's _tr_week opens one
    if (week) { t.weeks = (Array.isArray(t.weeks) ? t.weeks : []).concat([week]).slice(-12); }
    week = { id: eid, budgets: {}, spent: Object.fromEntries(E.GROUPS.map((g) => [g, 0])), share: null, release_per_day: null };
  }
  const balance = await P().balance("incentives");
  const inp = { cfg: k.cfg, consts: k.consts, flags: k.flags, mints: await B().mintsFor(k.c, at), pools: { incentives: balance },
                week: { id: eid, budgets: {}, spent: Object.fromEntries(E.GROUPS.map((g) => [g, int((week.spent || {})[g])])), share: null, release_per_day: null } };
  const w = E.resolveWeek(inp, k.c, at);
  week.budgets = w.budgets;
  for (const g of E.GROUPS) week.spent = Object.assign({}, week.spent, { [g]: int((week.spent || {})[g]) });
  const treasuryOut = {};
  for (const f of ["weeks", "days", "settled", "unsure", "site_spends", "bank_lent", "flag_log", "armed_at"]) treasuryOut[f] = t[f] === undefined ? null : t[f];
  treasuryOut.week = week;
  const monetaryOut = {};
  for (const f of ["days", "activity", "paused", "notified", "house_retry", "flash_repaid", "uncovered", "refund_cover"]) monetaryOut[f] = m0[f] === undefined ? null : m0[f];
  const size = (x) => (Array.isArray(x) ? x.length : x && typeof x === "object" ? Object.keys(x).length : 0);
  const groups = {};
  for (const g of E.GROUPS) groups[g] = { budget: E.pyInt(w.budgets[g]), remaining: E.budgetLeft(inp, k.c, g, at), spent: int(week.spent[g]) };
  // balance_at on the wall clock, as Pepe's refresh time: the site reads the pool's legs (wall-clock ts) after it
  const p = { at: int(at), balance: int(balance), balance_at: Date.now() / 1000, bot_version: `rehearsal:${tag}`, by: `rehearsal:${tag}`,
              counts: { activity: size(monetaryOut.activity), days: size(treasuryOut.days), monetary_days: size(monetaryOut.days), settled: size(treasuryOut.settled),
                        site_spends: size(treasuryOut.site_spends), unsure: size(treasuryOut.unsure), weeks: size(treasuryOut.weeks) },
              docs: { at: int(at) }, econ_monetary: monetaryOut, econ_treasury: treasuryOut, feature: "budget", groups,
              hold: { by: `rehearsal:${tag}`, since: int(holdSince === null ? at - 60 : holdSince) }, hour, pending: { launchpad: [], topups: [] },
              v: 2, week_digest: weekDigest(treasuryOut) };
  const text = BH().canon(p);
  return { p, text, sha: sha256(Buffer.from(text, "ascii")), size: Buffer.byteLength(text, "ascii") };
}
/** Pepe's acked push stood in (the export's own docs) and his report while held, with a PASS drain at the push. */
async function standInPepe(ex, { tag }) {
  const ES = R("econstore");
  const docs = await docsNow();
  const t = Date.now();
  await ES.putDocs({ econ_treasury: { doc: ex.p.econ_treasury, rev: ((docs.econ_treasury || {}).rev || 0) + 1 },
                     econ_monetary: { doc: ex.p.econ_monetary, rev: ((docs.econ_monetary || {}).rev || 0) + 1 } }, { force: true });
  await report(ex, { tag, docsAt: Math.floor(t / 1000) });
}
async function report(ex, { tag, docsAt = nowS(), mode = "hold", switchOn = false, hold = true }) {
  const p = ex.p;
  const rep = BH().cleanReport({
    v: 1, at: nowS(), version: `rehearsal:${tag}`, mode, switch: switchOn,
    hold: hold ? { on: true, since: int(p.hold && p.hold.since), by: `rehearsal:${tag}`, why: "handover", state: "frozen" } : null,
    export: { sha: ex.sha, size: ex.size, at: p.at, week_digest: p.week_digest }, exports: [ex.sha], week_digest: p.week_digest,
    week_changed_at: Math.min(int(p.at), int(p.hold && p.hold.since)),
    drain: { ok: true, at: Math.max(int(docsAt), int(p.hold && p.hold.since)), docs_at: int(docsAt), items: [["held", 1, true], ["quiet", 60, true], ["docs pushed", 1, true]] },
    held: 0, outbox: 0, unknown: 0, hold_refusals: 0, guard: { total: 0, days: {} }, on_days: [], ret: null });
  await R("dbUtils").tx(() => BH().storeReport(rep));
}
/** The INFO list of how the copy's own econ_docs differ from an export (the two-copy gap - counts and totals, never names). */
async function copyGap(ex) {
  const docs = await docsNow();
  const own = (docs.econ_treasury || {}).doc;
  if (!own) return ["INFO the copy has no econ_treasury doc of its own"];
  const d = BH().docsDiff(ex.p.econ_treasury, own);
  const a = new Set(idsOf(ex.p.econ_treasury.settled)), b = new Set(idsOf(own.settled));
  const onlyExport = [...a].filter((x) => !b.has(x)).length, onlyCopy = [...b].filter((x) => !a.has(x)).length;
  const out = [`INFO the copy's econ_docs vs the export: ${d.length ? d.length + " field(s) differ" : "the same"} (settled only in the export ${onlyExport}, only in the copy ${onlyCopy})`];
  for (const x of d.filter((f) => /^week\./.test(f))) out.push(`INFO   ${x}  (copy / export)`);
  return out;
}

// ── the steps ──
const L = (ok, s) => `${ok ? "PASS" : "FAIL"} ${s}`;
async function step(lines, name, fn) {
  try { return await fn(); } catch (e) {
    if (e.refused) throw e;
    lines.push(`FAIL ${name}: ${e.code ? e.code + " " : ""}${e.message}`);
    const err = new Error(`${name}: ${e.message}`);
    err.stop = true;
    throw err;
  }
}
async function freezeStep(lines, actor) {
  const r = await HO().freeze({ feature: "budget", actor, on: true, via: "chat", note: "rehearsal" });
  lines.push(L(r.ok, `freeze: ${r.dup ? "already cutting" : `${r.was} -> ${r.owner}`}`));
  return r;
}
async function importStep(lines, ex, actor, { force = false, note = null } = {}) {
  const dry = await BH().importBudget({ text: Buffer.from(ex.text, "ascii"), sha: ex.sha, size: ex.size, actor, dryRun: true });
  if (dry.dup) lines.push(L(dry.ok, `import dry run ${k12(ex.sha)}: imported already (dup) - nothing to write`));
  else lines.push(L(dry.ok && dry.dry_run, `import dry run ${k12(ex.sha)}: would write ${dry.rows.weeks} week(s), ${dry.rows.spends} total row(s), ${fmt(dry.rows.settled_new)} marker(s)`));
  const r = await BH().importBudget({ text: Buffer.from(ex.text, "ascii"), sha: ex.sha, size: ex.size, actor, force, note });
  lines.push(L(r.ok && !r.dry_run, `import ${k12(ex.sha)}${r.dup ? " (dup)" : ""}: ${r.rows ? `${r.rows.weeks} week(s) · ${r.rows.spends} absolute totals · ${fmt(r.rows.settled_new)} uncounted marker(s)${r.rows.replaced ? ` · replaced ${k12(r.rows.replaced.key)}` : ""}` : "-"}`));
  return r;
}
async function verifyStep(lines, key) {
  const v = await BH().verifyBudget({ key });
  const bad = v.lines.filter((l) => l.level === "FAIL");
  lines.push(L(!bad.length, `verify ${k12(key)}: ${bad.length ? bad.map((l) => `${l.check}: ${l.detail}`).slice(0, 6).join(" | ") : "every group = Pepe's at the export, balance equal"}`));
  return v;
}
async function flipStep(lines, key, actor) {
  const c = await BH().flipBudget({ key, actor, via: "cli", check: true });
  const bad = (c.checks || []).filter((x) => !x.ok);
  lines.push(L(c.ok, `flip --check: ${bad.length ? bad.map((x) => `${x.code}: ${x.detail}`).join(" | ") : `${(c.checks || []).length} check(s) PASS`}`));
  if (!c.ok) return c;
  const r = await BH().flipBudget({ key, actor, via: "cli", note: "rehearsal" });
  lines.push(L(r.ok && r.owner === "site", `flip: ${r.dup ? "already" : "done"} - owner ${r.owner}, week ${r.week || "-"}`));
  return r;
}
async function sweepStep(lines) {
  let n = 0;
  for (let i = 0; i < 50; i++) { const r = await B().sweepLegacyClaims(); n += r.settled; if (!r.settled) break; }
  const open = await BH().claimsOpen();
  lines.push(L(!open.incentives.n && !open.flash.n, `legacy sweep: ${n} claim(s) settled, open now incentives ${open.incentives.n} / flash ${open.flash.n}`));
  return n;
}
async function smokeStep(lines, o) {
  if (!o.user) { lines.push("INFO smoke: no --user (a test account id) - the keyed spend and the website grant are skipped"); return; }
  const key = `beg:rehearse-${o.tag}-${Date.now().toString(36)}`;
  const body = { key, flow: o.flow || "beg", amount: int(o.amount) || 100, dest: { kind: "user", userId: String(o.user), type: o.flow || "beg" }, room: `rehearsal-${o.tag}`, why: "rehearsal smoke", actor: `rehearsal:${o.tag}`, keep: 0, at: nowS() };
  const a = await B().spend(body);
  const b2 = await B().spend(body);
  lines.push(L(a.json.state === "paid" && b2.json.dup === true && b2.json.state === "paid", `keyed spend ${k12(key)}...: ${a.json.state}${a.json.code ? " " + a.json.code : ""}, again ${b2.json.dup ? "dup" : "NOT dup"}`));
  const F = await fundingReady();
  if (F.vaultFor("levelup") !== "incentives") {
    lines.push(`INFO website grant: levelup isn't paid by the incentive budget on this copy (its route: ${F.vaultFor("levelup") || "none"} - Pepe's funding sync sets it) - skipped`);
    if (o.gang) await gangtick(o, lines);
    return;
  }
  const t = await F.takeFundsRef("levelup", int(o.amount) || 100, String(o.user), "levelup");
  const row = t.ok ? (await R("dbUtils").getQuery("SELECT settled FROM reserve_claims WHERE claimId = ?", [t.claimId]))[0] : null;
  const counted = t.ok ? (await R("dbUtils").getQuery("SELECT grp, source FROM incentive_settled WHERE claim_id = ?", [t.claimId]))[0] : null;
  lines.push(L(t.ok && row && Number(row.settled) === 1 && counted && counted.grp === "levelup", `website grant: ${t.ok ? `claim ${k12(t.claimId)} settled ${row && row.settled}, counted ${counted ? counted.grp + "/" + counted.source : "no"} (one transaction)` : `refused (${t.reason || "?"})`}`));
  if (t.ok && t.undo) { await t.undo(); lines.push("INFO website grant taken back (its undo): the copy's pool as before"); }
  if (o.gang) await gangtick(o, lines);
}
async function sequence(o) {
  validTag(o); noWindow();
  if (!o.actor) refuse("--actor=<an owner login on the copy> is required");
  if (o.until !== undefined && !UNTIL.includes(o.until)) refuse("--until: " + UNTIL.join(" | "));
  const stop = (lines, ev, at) => {
    lines.push(`INFO stopped after the ${at} (--until=${at}): the budget stays frozen - the next steps by hand (tools/policy-backend.js budget ` +
               `${at === "drain" ? "import / verify / flip" : at === "import" ? "verify / flip" : "flip"}, or a leg that runs before the flip); ` +
               "running the same command again stands Pepe's push and report in afresh");
    return { summary: lines, evidence: ev };
  };
  const actor = await HO().ownerActor(o.actor);
  const lines = [];
  const ev = {};
  try {
    await step(lines, "freeze", () => freezeStep(lines, actor));
    let ex;
    if (o.file) {
      const buf = fs.readFileSync(path.resolve(o.cwd || process.cwd(), o.file));
      ex = { text: buf.toString("utf8"), sha: o.sha || sha256(buf), size: o.size ? int(o.size) : buf.length, p: JSON.parse(buf.toString("utf8")) };
      lines.push(`INFO export from ${path.basename(o.file)}: ${fmt(ex.size)} bytes, sha256 ${ex.sha}`);
    } else ex = await buildExport({ tag: o.tag });
    ev.export = { sha: ex.sha, size: ex.size, at: ex.p.at, week: ex.p.econ_treasury && ex.p.econ_treasury.week ? ex.p.econ_treasury.week.id : null };
    if (o.simulatePepe) {
      lines.push(...await copyGap(ex));
      await standInPepe(ex, { tag: o.tag });
      lines.push("INFO Pepe's acked push and his report stood in (--simulate-pepe)");
    }
    const d = await BH().drain();
    for (const l of d.lines) lines.push(`${l.level === "FAIL" ? "FAIL" : l.level === "PASS" ? "PASS" : l.level} drain ${l.check}: ${l.detail}`);
    if (!d.ok) { lines.push("FAIL drain: not drained - stop"); return { summary: lines, evidence: ev }; }
    if (o.until === "drain") return stop(lines, ev, "drain");
    const imp = await step(lines, "import", () => importStep(lines, ex, actor));
    ev.import = { key: imp.key, rows: imp.rows };
    if (o.until === "import") return stop(lines, ev, "import");
    await step(lines, "verify", () => verifyStep(lines, ex.sha));
    if (o.until === "verify") return stop(lines, ev, "verify");
    const f = await step(lines, "flip", () => flipStep(lines, ex.sha, actor));
    if (!f.ok) return { summary: lines, evidence: ev };
    ev.flip = { key: ex.sha, week: f.week };
    await step(lines, "legacy sweep", () => sweepStep(lines));
    await step(lines, "verify after the flip", () => verifyStep(lines, ex.sha));
    await step(lines, "smoke", () => smokeStep(lines, o));
  } catch (e) { if (!e.stop) throw e; }
  return { summary: lines, evidence: ev };
}

// ── legs ──
async function setupMove(o, leg, legs, why) {
  const D = R("dbUtils");
  const key = `rehearse:${o.tag}:${leg}`;
  return D.tx(async () => {
    const old = await C().meta(key);
    if (old) refuse(`tag ${o.tag} already has a ${leg} setup - use a fresh tag (or undo it)`);
    const before = await PR_tracked();
    let moved = false;
    if (legs.length) {
      const r = await P().move({ key, legs, flow: "policy_rehearsal", why: why.slice(0, 120), via: "staging" });
      if (!r || !r.ok) refuse(`the setup move was refused (${(r && (r.error || r.code)) || "?"}) - nothing moved`);
      moved = true;
    }
    const rec = { v: 1, key, leg, tag: o.tag, ts: Date.now(), legs, before, after: await PR_tracked(), moved, undone: false };
    await C().setMeta(key, rec);
    return rec;
  });
}
async function PR_tracked() { const out = {}; for (const p of PR.TRACKED) out[p] = await P().balance(p); return out; }
async function undo(o) {
  validTag(o); noWindow();
  if (o.leg !== "pool-refusal") refuse("undo: --leg=pool-refusal (the only leg with a setup move)");
  const D = R("dbUtils");
  const key = `rehearse:${o.tag}:${o.leg}`;
  const r = await D.tx(async () => {
    const rec = await C().meta(key);
    if (!rec) refuse(`no setup ${key}`);
    if (rec.undone) return { dup: true, rec };
    const now = await PR_tracked();
    const moved = PR.TRACKED.filter((p) => now[p] !== int(rec.after[p]));
    if (moved.length) refuse(`the system pools moved since the setup (${moved.join(", ")}) - restore the copy`);
    const rev = rec.legs.map(([p, n]) => [p, -n]).sort((a, z) => a[1] - z[1]);
    if (rev.length) {
      const m = await P().move({ key: key + ":undo", legs: rev, flow: "policy_rehearsal", why: `undo ${o.leg} (rehearsal ${o.tag})`.slice(0, 120), via: "staging" });
      if (!m || !m.ok) refuse("the undo move was refused - nothing moved");
    }
    const after = await PR_tracked();
    for (const p of PR.TRACKED) if (after[p] !== int(rec.before[p])) refuse(`undo balance mismatch on ${p} - rolled back`);
    await C().setMeta(key, Object.assign({}, rec, { undone: true, undo_at: Date.now() }));
    return { rec, after };
  });
  return { summary: [r.dup ? "undo: done before" : `PASS undo ${o.leg}: every system pool back to the PAT it held (${fmt(int((r.rec.before || {}).incentives))} in incentives)`], evidence: r };
}
async function poolRefusal(o) {
  validTag(o); noWindow();
  if (!o.user) refuse("--user=<a test account id> is required (the refused spends name it)");
  if (!(await B().isSite())) refuse("pool-refusal: the site must own the week (run it after the sequence)");
  const F0 = await fundingReady();
  const routes = ["new_account", "levelup"].filter((f) => F0.vaultFor(f) !== "incentives");
  if (routes.length) refuse(`pool-refusal: ${routes.join(", ")} isn't paid by the incentive budget on this copy (Pepe's funding sync sets the routes) - nothing moved`);
  const amount = Math.max(2, int(o.amount) || 1000);
  const inc = await P().balance("incentives");
  const lines = [];
  const legs = inc > amount - 1 ? [["incentives", -(inc - (amount - 1))], ["reserve", inc - (amount - 1)]] : [];
  const rec = await setupMove(o, "pool-refusal", legs, `incentives to ${amount - 1} (rehearsal ${o.tag})`);
  lines.push(`INFO setup: incentives ${fmt(inc)} -> ${fmt(await P().balance("incentives"))} (keyed move ${rec.key}${legs.length ? "" : ", nothing to move"})`);
  // (a) a spend paid by the incentive pool
  const key = `act-rehearse-${o.tag}-pool`;
  const body = { key, flow: "activity_rewards", amount, dest: { kind: "user", userId: String(o.user), type: "activity" }, why: "rehearsal pool refusal", keep: 0 };
  const moves0 = await count("pool_moves");
  const a = await B().spend(body);
  const a2 = await B().spend(body);
  lines.push(L(a.json.code === "E_INSUFFICIENT" && a.json.vault === "incentives" && a.json.terminal === true && a2.json.dup === true && a2.json.code === "E_INSUFFICIENT" && (await count("pool_moves")) === moves0,
               `(a) /spend ${amount} from the pool: ${a.json.state} ${a.json.code || ""} (vault ${a.json.vault || "-"}, terminal ${a.json.terminal}); again ${a2.json.dup ? "dup" : "NOT dup"} ${a2.json.code || ""}; no pool move`));
  // (b) / (c) a website grant whose pre-check saw the pool before it emptied (the race the debit itself refuses)
  const F = R("funding");
  const realBlock = B().fundingBlock;
  const stale = async (...x) => { const blk = await realBlock(...x); if (!blk) return blk; blk.balance = int(blk.balance) + amount + 1; blk.remaining = Object.assign({}, blk.remaining, { levelup: int(blk.balance) }); return blk; };
  let b, c, cq;
  const claims0 = await count("reserve_claims", "settled = 1");
  B().fundingBlock = stale;
  try {
    b = await F.takeFundsRef("new_account", amount, String(o.user), "new_account");
    c = await F.takeFundsRef("levelup", amount, String(o.user), "levelup");
  } finally { B().fundingBlock = realBlock; }
  lines.push(L(b.ok === false && b.reason === "short" && (await count("reserve_claims", "settled = 1")) === claims0, `(b) a website grant of a capped group (welcome): ok ${b.ok}, reason ${b.reason || "-"}; no claim left settled`));
  lines.push(L(c.ok === false && c.reason === "budget", `(c) the uncapped levelup: ok ${c.ok}, reason ${c.reason || "-"} (E_OVER_BUDGET: its remaining is the pool)`));
  cq = await F.fundPayoutEx(String(o.user), amount, "levelup", "levelup");
  const q = cq.claimId ? (await R("dbUtils").getQuery("SELECT queued, settled FROM reserve_claims WHERE claimId = ?", [cq.claimId]))[0] : null;
  lines.push(L(cq.ok && cq.queued && q && Number(q.queued) === 1 && Number(q.settled) === 0, `(c) through fundPayoutEx: queued ${cq.queued} as a claim (${k12(cq.claimId)}), not lost`));
  if (q) {
    await R("dbUtils").tx(() => R("dbUtils").runQuery("DELETE FROM reserve_claims WHERE claimId = ? AND queued = 1 AND settled = 0", [cq.claimId]));
    lines.push("INFO the queued rehearsal claim removed (it was never paid)");
  }
  lines.push(`INFO next: undo --leg=pool-refusal --tag=${o.tag}`);
  return { summary: lines, evidence: { setup: rec, a: a.json, b: { ok: b.ok, reason: b.reason }, c: { ok: c.ok, reason: c.reason }, queued: cq } };
}
async function count(t, where = "1=1") { return Number((await R("dbUtils").getQuery(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`))[0].n) || 0; }
async function quickCheck() { return (await R("dbUtils").getQuery("PRAGMA quick_check"))[0]; }
function killBody(o) {
  return { key: `act-rehearse-${o.tag}-kill`, flow: o.flow || "activity_rewards", amount: int(o.amount) || 500, dest: { kind: "user", userId: String(o.user), type: o.flow === "beg" ? "beg" : "activity" },
           why: "rehearsal site kill", keep: 0, at: nowS() };
}
async function siteKill(o) {
  validTag(o); noWindow();
  if (!o.user) refuse("--user=<a test account id> is required");
  if (!(await B().isSite())) refuse("site-kill: the site must own the week (run it after the sequence)");
  const lines = [];
  const body = killBody(o);
  const sup0 = await supply(), inc0 = await P().balance("incentives"), rows0 = await count("incentive_spends");
  const { spawn } = require("child_process");
  const child = spawn(process.execPath, [__filename, "_kill-child", `--db=${o.db}`, `--tag=${o.tag}`, `--user=${o.user}`].concat(o.flow ? [`--flow=${o.flow}`] : []).concat(o.amount ? [`--amount=${o.amount}`] : []),
                      { env: Object.assign({}, process.env, o.childEnv || {}), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const inTx = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 60000);
    child.stdout.on("data", (d) => { out += d; if (/IN-TX/.test(out)) { clearTimeout(t); resolve(true); } });
    child.on("exit", () => { clearTimeout(t); resolve(/IN-TX/.test(out)); });
  });
  if (inTx) child.kill("SIGKILL");
  await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.on("exit", r)));
  lines.push(L(inTx, `the child was inside the spend's transaction (legs applied) and was killed (${child.signalCode || child.exitCode})`));
  const qc = await quickCheck();
  const rec = await count("incentive_spends", `key = '${body.key}'`), mv = await count("pool_moves", `key = 'spend:${body.key}'`);
  lines.push(L(rec === 0 && mv === 0 && (await count("incentive_spends")) === rows0, `nothing recorded: incentive_spends ${rec}, move spend:... ${mv}`));
  lines.push(L((await P().balance("incentives")) === inc0, `balances unchanged: incentives ${fmt(inc0)} -> ${fmt(await P().balance("incentives"))}`));
  lines.push(L(Object.values(qc || {})[0] === "ok", `PRAGMA quick_check ${Object.values(qc || {})[0]}`));
  const a = await B().spend(body);
  const b2 = await B().spend(body);
  const sup1 = await supply();
  lines.push(L(a.json.state === "paid" && (await count("pool_moves", `key = 'spend:${body.key}'`)) === 1, `the same key sent again: ${a.json.state}${a.json.code ? " " + a.json.code : ""} (paid once)`));
  lines.push(L(b2.json.dup === true, `again: ${b2.json.dup ? "dup" : "NOT dup"}`));
  lines.push(L(PR.supplyMatches(sup1, sup0), `points conserved: supply ${fmt(sup0)} -> ${fmt(sup1)}`));
  return { summary: lines, evidence: { body, child_out: out.slice(-400), quick_check: qc, paid: a.json } };
}
async function killChild(o) {
  const X = P()._inTx;
  const real = X.applyLegs;
  X.applyLegs = async (...a) => {
    const r = await real(...a);
    process.stdout.write("IN-TX\n");
    await new Promise((res) => setTimeout(res, KILL_WAIT_MS));
    return r;
  };
  const r = await B().spend(killBody(o));
  return { summary: [`child: ${r.json.state} (not killed?)`], evidence: r.json };
}
async function supply() { const A = R("policy", "apply"); const w = Number((await R("dbUtils").getQuery("SELECT COALESCE(SUM(points_balance), 0) AS w FROM users"))[0].w) || 0; return (await A.base()) + w; }
/** The returned week stood in as Pepe's push (his absolute import of the hand-back: the week by id, the settled claims noted). */
function applyReturn(doc, ret) {
  const d = JSON.parse(JSON.stringify(doc || {}));
  const put = (w) => ({ id: w.id, budgets: (d.week && d.week.id === w.id ? d.week.budgets : null) || {}, spent: Object.assign({}, w.spent), share: w.share, release_per_day: w.release_per_day });
  const weeks = (Array.isArray(d.weeks) ? d.weeks : []).filter((x) => x && !(ret.weeks || []).some((w) => w.id === x.id));
  for (const w of ret.weeks || []) weeks.push(put(w));
  weeks.sort((a, z) => (a.id < z.id ? -1 : 1));
  d.weeks = weeks.slice(-12);
  d.week = put(ret.week);
  d.settled = Object.assign({}, d.settled || {});
  for (const [id, ts] of ret.settled || []) d.settled[id] = ts;
  return d;
}
async function rollbackLeg(o) {
  validTag(o); noWindow();
  if (!o.actor) refuse("--actor=<an owner login on the copy> is required");
  if (!o.user) refuse("--user=<a test account id> is required");
  const actor = await HO().ownerActor(o.actor);
  const own = (await PC().ownership()).budget;
  if (own.owner !== "site") refuse(`rollback: the site must own the week (owner ${own.owner}) - run the sequence first`);
  const lines = [];
  const D = R("dbUtils");
  const mk = (n) => ({ key: `act-rehearse-${o.tag}-rb${n}`, flow: "activity_rewards", amount: 100 + n, dest: { kind: "user", userId: String(o.user), type: "activity" }, why: "rehearsal rollback", keep: 0 });
  const s1 = await B().spend(mk(1)), s2 = await B().spend(mk(2));
  const g = await (await fundingReady()).takeFundsRef("levelup", 50, String(o.user), "levelup");
  lines.push(L(s1.json.state === "paid" && s2.json.state === "paid" && g.ok, `two spends and a website claim on the site: ${s1.json.state}, ${s2.json.state}, ${g.ok ? "settled" : "refused " + (g.reason || "")}`));
  const eid = R("policy", "engines").epochId(nowS(), await R("policy", "source").hour());
  const spentBefore = await B().spentOf(eid);
  const r1 = await HO().rollback({ feature: "budget", actor, via: "chat" });
  const ret = JSON.parse(r1.text);
  const same = R("policy", "engines").GROUPS.every((gr) => int(ret.week.spent[gr]) === int(spentBefore[gr]));
  lines.push(L(r1.ok && sha256(Buffer.from(r1.text, "ascii")) === r1.key && same, `step 1: hand-back ${k12(r1.key)} (${fmt(r1.size)} bytes), week ${ret.week.id} totals = spentOf before it`));
  const late = await B().spend(mk(3));
  lines.push(L(late.status === 423 && (await count("incentive_spends", `key = '${mk(3).key}'`)) === 0, `a spend after step 1: ${late.status} ${late.json.state} (nothing recorded)`));
  const vkey = `act-rehearse-${o.tag}-never`;
  const v = await B().spend({ key: vkey, void: true, reason: "gave_up", flow: "activity_rewards" });
  lines.push(L(v.json.code === "E_VOIDED", `a void of a key never sent: ${v.json.state} ${v.json.code || ""}`));
  // the voided key sent again as a real spend (Pepe's resend after a lost answer): its recorded refusal, never a payment
  const vr = await B().spend({ key: vkey, flow: "activity_rewards", amount: 100, dest: { kind: "user", userId: String(o.user), type: "activity" }, why: "rehearsal rollback", keep: 0 });
  lines.push(L(vr.json.state === "refused" && vr.json.code === "E_VOIDED" && vr.json.dup === true && (await count("pool_moves", `key = 'spend:${vkey}'`)) === 0,
               `the voided key sent again as a spend: ${vr.json.state} ${vr.json.code || ""}${vr.json.dup ? " (dup)" : ""} - never paid`));
  // --late=<points>: a 04:00 UTC activity payout while the week is being handed back, stood in as the effect the site writes for Pepe then
  // (the payout itself isn't made on the copy); Pepe stood in as he is after his step 7: counted in his week, named in his site_spends
  const lateAmt = int(o.late);
  const lateKey = lateAmt > 0 ? `budget_spend:act-rehearse-${o.tag}` : null;
  if (lateKey) {
    await D.tx(() => C().effect(lateKey, { engine: "monetary", period: `D-rehearse-${o.tag}`, kind: "budget_spend", data: { week: ret.week.id, group: "activity", amount: lateAmt } }));
    lines.push(`INFO a 04:00 UTC payout while the week is handed back stood in: effect ${lateKey} (activity ${fmt(lateAmt)}), written after the hand-back`);
  }
  const docs = await docsNow();
  const back = applyReturn((docs.econ_treasury || {}).doc, ret);
  if (lateKey) {
    back.week.spent.activity = int(back.week.spent.activity) + lateAmt;
    back.site_spends = Object.assign({}, back.site_spends || {}, { [lateKey]: { week: ret.week.id, group: "activity", amount: lateAmt, ts: nowS() } });
  }
  await R("econstore").putDocs({ econ_treasury: { doc: back, rev: ((docs.econ_treasury || {}).rev || 0) + 1 } }, { force: true });
  lines.push(`INFO Pepe's push with the returned totals stood in${lateKey ? " (+ the payout, named in his site_spends)" : ""}`);
  const r2 = await HO().rollback({ feature: "budget", actor, via: "chat", confirm_sha: r1.key });
  const own2 = (await PC().ownership()).budget;
  lines.push(L(r2.ok && own2.owner === "pepe", `step 2: owner ${own2.owner}; retired ${r2.retired ? `${r2.retired.spends} spend row(s), ${r2.retired.settled} settled row(s)` : "-"}`));
  if (lateKey) {
    const done = (await C().meta("returned:budget")) || {};
    lines.push(L(r2.ok && Array.isArray(done.late) && done.late.includes(lateKey), `the confirm took the hand-back + the payout Pepe's push names: returned.late ${JSON.stringify(done.late || [])}`));
    await D.tx(() => C().ack([lateKey]));                 // Pepe's ack: he applied it
  }
  const left = await B().spentOf(eid);
  lines.push(L(Object.values(left).every((x) => !x), `the returned week counts nothing on the site now (${JSON.stringify(left)})`));
  const st = await B().status({ key: mk(1).key });
  lines.push(L(st.json.state === "paid", `spend-status of a key paid before the rollback: ${st.json.state}`));
  // what the engines and the budget shadow read now: Pepe's pushed week again (= the hand-back's totals), not the site's retired rows
  const ew = await R("policy", "gather").week(((await docsNow()).econ_treasury || {}).doc || {}, nowS());
  const want = (gr) => int(ret.week.spent[gr]) + (gr === "activity" && lateKey ? lateAmt : 0);
  const same2 = !!ew && ew.id === ret.week.id && R("policy", "engines").GROUPS.every((gr) => int((ew.spent || {})[gr]) === want(gr));
  lines.push(L((await B().ownerRow()).owner === "pepe" && same2, `the engines read Pepe's week again: ${ew ? ew.id : "-"} = the hand-back's totals${lateKey ? " + the payout" : ""}${same2 ? "" : ` (got ${JSON.stringify((ew || {}).spent || {})})`}`));
  return { summary: lines, evidence: { ret_key: r1.key, ret_week: ret.week, retired: r2.retired } };
}
async function rehandover(o) {
  validTag(o); noWindow();
  if (!o.actor) refuse("--actor=<an owner login on the copy> is required");
  const actor = await HO().ownerActor(o.actor);
  if ((await PC().ownership()).budget.owner !== "pepe") refuse("rehandover: after the rollback leg (owner pepe)");
  const lines = [];
  await step(lines, "freeze", () => freezeStep(lines, actor)).catch((e) => { if (!e.stop) throw e; });
  if (lines.some((l) => l.startsWith("FAIL"))) return { summary: lines };
  const docs = await docsNow();
  const t = JSON.parse(JSON.stringify((docs.econ_treasury || {}).doc || {}));
  // one local spend of Pepe's on top of the returned totals (his own week, after the rollback)
  if (t.week && t.week.spent) t.week.spent.roomgames = int(t.week.spent.roomgames) + 7;
  const ex = await buildExport({ tag: o.tag, treasury: t });
  await standInPepe(ex, { tag: o.tag });
  lines.push("INFO Pepe's push stood in: the returned totals + one local spend of his (roomgames +7)");
  const D = R("dbUtils");
  try {
    const imp = await step(lines, "import", () => importStep(lines, ex, actor));
    const keys = await D.getQuery("SELECT COUNT(*) AS n FROM incentive_spends WHERE key LIKE ?", [`import:${k12(ex.sha)}:%`]);
    lines.push(L(Number(keys[0].n) === imp.rows.spends, `the new import's keys import:${k12(ex.sha)}:... (${keys[0].n}) don't collide with the first's`));
    const E = R("policy", "engines");
    const bad = [];
    for (const w of [ex.p.econ_treasury.week].concat(ex.p.econ_treasury.weeks || [])) {
      const s = await B().spentOf(w.id);
      for (const g of E.GROUPS) if (int(s[g]) !== Math.max(0, int((w.spent || {})[g]))) bad.push(`${w.id}.${g} ${int(s[g])}/${int((w.spent || {})[g])}`);
    }
    lines.push(L(!bad.length, `spentOf = the export per group for every week${bad.length ? ": " + bad.slice(0, 6).join(", ") : ""}`));
    const counted = new Set((await D.getQuery("SELECT claim_id FROM incentive_settled WHERE grp IS NOT NULL")).map((r) => r.claim_id));
    const twice = idsOf(ex.p.econ_treasury.settled).filter((id) => counted.has(id));
    lines.push(L(!twice.length, `no claim counted twice (${twice.length} of Pepe's settled ids also counted here)`));
    await step(lines, "verify", () => verifyStep(lines, ex.sha));
    await step(lines, "flip", () => flipStep(lines, ex.sha, actor));
  } catch (e) { if (!e.stop) throw e; }
  return { summary: lines, evidence: { key: ex.sha } };
}
async function lastImport() {
  const r = (await R("dbUtils").getQuery("SELECT key, blob FROM policy_handovers WHERE feature = 'budget' ORDER BY created DESC, rowid DESC LIMIT 1"))[0];
  if (!r) refuse("no budget import on this copy - run the sequence first");
  return { sha: r.key, text: r.blob, size: Buffer.byteLength(r.blob, "utf8") };
}
async function tableCounts() {
  const out = {};
  for (const t of ["incentive_weeks", "incentive_spends", "incentive_settled", "policy_handovers"]) out[t] = await count(t);
  return out;
}
async function idempotent(o) {
  validTag(o); noWindow();
  const ex = await lastImport();
  const before = await tableCounts();
  const r = await BH().importBudget({ text: Buffer.from(ex.text, "utf8"), sha: ex.sha, size: ex.size, actor: o.actor || "rehearsal", dryRun: !o.actor });
  const after = await tableCounts();
  return { summary: [L(r.dup === true && JSON.stringify(before) === JSON.stringify(after), `the same export ${k12(ex.sha)} again: ${r.dup ? "dup" : "NOT dup"}, row counts ${JSON.stringify(before) === JSON.stringify(after) ? "unchanged" : "CHANGED"}`)],
           evidence: { before, after } };
}
async function wrongSha(o) {
  validTag(o); noWindow();
  if (!o.actor) refuse("--actor=<an owner login on the copy> is required");
  const actor = await HO().ownerActor(o.actor);
  const own = (await PC().ownership()).budget;
  if (own.owner !== "cutting") refuse(`wrong-sha: before the flip, with the budget frozen (owner ${own.owner})`);
  const lines = [];
  const first = await lastImport().catch(() => null);
  const ex1 = first ? { sha: first.sha, text: first.text, size: first.size } : null;
  const ex = ex1 || await buildExport({ tag: o.tag });
  const flip1 = ex.sha.slice(0, 63) + (ex.sha[63] === "0" ? "1" : "0");
  const before = await tableCounts();
  const e1 = await BH().importBudget({ text: Buffer.from(ex.text, "utf8"), sha: flip1, size: ex.size, actor }).then(() => null, (e) => e);
  lines.push(L(e1 && e1.code === "E_SHA" && JSON.stringify(before) === JSON.stringify(await tableCounts()), `a sha off by one hex: ${e1 ? e1.code : "imported?!"}, nothing written`));
  if (!ex1) { await standInPepe(ex, { tag: o.tag }); await BH().importBudget({ text: Buffer.from(ex.text, "ascii"), sha: ex.sha, size: ex.size, actor }); }
  const at2 = nowS() + 1;
  const docs = await docsNow();
  const ex2 = await buildExport({ tag: o.tag, at: at2, treasury: (docs.econ_treasury || {}).doc });
  await standInPepe(ex2, { tag: o.tag });
  const e2 = await BH().importBudget({ text: Buffer.from(ex2.text, "ascii"), sha: ex2.sha, size: ex2.size, actor }).then(() => null, (e) => e);
  lines.push(L(e2 && e2.code === "E_OTHER_IMPORT", `a second export over the first without --force: ${e2 ? e2.code : "imported?!"}`));
  const r = await BH().importBudget({ text: Buffer.from(ex2.text, "ascii"), sha: ex2.sha, size: ex2.size, actor, force: true, note: "rehearsal: the second export" });
  const old = (await R("dbUtils").getQuery("SELECT state FROM policy_handovers WHERE key = ?", [ex.sha]))[0];
  const oldRows = await count("incentive_spends", `key LIKE 'import:${k12(ex.sha)}:%'`);
  const audited = await count("policy_audit", `note LIKE 'import ${k12(ex2.sha)} over ${k12(ex.sha)}%'`);
  lines.push(L(r.ok && old && old.state === "replaced" && oldRows === 0 && audited === 1, `--force --note: ${k12(ex2.sha)} replaced ${k12(ex.sha)} (state ${old && old.state}, its rows ${oldRows}, audited ${audited})`));
  return { summary: lines, evidence: { first: ex.sha, second: ex2.sha } };
}
async function gangtick(o, lines0) {
  validTag(o); noWindow();
  if (!o.gang) refuse("--gang=<a gang id on the copy> is required");
  if (!(await B().isSite())) refuse("gangtick: the site must own the week");
  const lines = lines0 || [];
  const GG = R("gangs");
  const day = new Date(C().nowMs()).toISOString().slice(0, 10);
  const key = `turf-tick:${day}-${o.tag}:${o.gang}`;
  const amount = int(o.amount) || 100;
  const E = R("policy", "engines");
  const eid = E.epochId(nowS(), await R("policy", "source").hour());
  const s0 = int((await B().spentOf(eid)).turf);
  const r = await GG.move({ key, gid: String(o.gang), legs: [["incentives", -amount], ["gang", amount]], why: `rehearsal gang tick ${o.tag}`, flow: "turf_tick" }, "staging");
  const row = (await R("dbUtils").getQuery("SELECT grp, status, amount FROM incentive_spends WHERE key = ?", ["g:" + key]))[0];
  const s1 = int((await B().spentOf(eid)).turf);
  lines.push(L(r.ok && row && row.grp === "turf" && row.status === "paid" && s1 === s0 + amount, `gang tick ${key}: ${row ? `${row.grp} ${row.status} ${row.amount}` : "no row"}, turf spent ${fmt(s0)} -> ${fmt(s1)}`));
  const back = await GG.move({ key: key + ":undo", gid: String(o.gang), legs: [["gang", -amount], ["incentives", amount]], why: `undo rehearsal gang tick ${o.tag}`, flow: "policy_rehearsal" }, "staging");
  lines.push(`INFO the tick's points given back (${back.ok ? "keyed move " + key + ":undo" : "refused: " + (back.error || "?")}); its counted row stays as the evidence`);
  return lines0 ? undefined : { summary: lines };
}
const LEG_FN = { "pool-refusal": poolRefusal, "site-kill": siteKill, rollback: rollbackLeg, rehandover, idempotent, "wrong-sha": wrongSha, gangtick };
async function leg(o) {
  if (!LEGS.includes(o.leg || "")) refuse("--leg: " + LEGS.join(" | "));
  return LEG_FN[o.leg](o);
}

// ── status / export ──
async function status() {
  const st = await BH().readState({ full: false });
  const s = [];
  const own = st.own;
  s.push(`budget owner ${own.owner}${own.since ? ` since ${new Date(Number(own.since)).toISOString()}` : ""}${own.handover_key ? ` (hand-over ${k12(own.handover_key)})` : ""}${own.return_sha ? ` · being handed back ${k12(own.return_sha)}` : ""}${own.paused ? " · PAUSED" : ""}`);
  s.push(`import ${st.imp ? `${k12(st.imp.key)} (${st.imp.state})` : "-"} · flips ${Object.keys(st.flips).map((k) => `${k12(k)}${st.flips[k].returned_at ? " (returned)" : ""}`).join(", ") || "-"}`);
  s.push(`Pepe's report ${st.pepe ? `${Math.round((st.now - st.pepe.received_at) / 1000)} s old, mode ${st.pepe.mode}, hold ${st.pepe.hold ? st.pepe.hold.state : "-"}, export ${k12(st.pepe.export && st.pepe.export.sha) || "-"}` : "none"}`);
  s.push(`engines treasury ${st.engines.treasury.mode} · monetary ${st.engines.monetary.mode} · cfg ${st.cfgOwner} · pools live ${st.poolsLive} · Fed live ${st.fedLive} · incentives ${fmt(await P().balance("incentives"))}`);
  s.push(`claims open: incentives ${st.claims.incentives.n} (${fmt(st.claims.incentives.sum)}), flash ${st.claims.flash.n}`);
  const open = (await R("dbUtils").getQuery("SELECT key, value FROM policy_meta WHERE key LIKE 'rehearse:%:pool-refusal'")).map((r) => JSON.parse(r.value)).filter((r) => !r.undone && r.moved);
  for (const r of open) s.push(`WARN open setup ${r.key}: undo --leg=pool-refusal --tag=${r.tag}`);
  return { summary: s, evidence: { own, imp: st.imp ? st.imp.key : null } };
}
async function exportCmd(o) {
  validTag(o);
  if (!o.out) refuse("--out=<file> is required");
  const ex = await buildExport({ tag: o.tag });
  const out = path.resolve(o.cwd || process.cwd(), o.out);
  fs.writeFileSync(out, ex.text, "ascii");
  fs.writeFileSync(out + ".sha256", `${ex.sha}  ${path.basename(out)}\n`, "ascii");
  return { summary: [`export written: ${path.basename(out)}, ${fmt(ex.size)} bytes, sha256 ${ex.sha} (built from the copy's econ_docs - the site's half, not parity)`],
           evidence: { sha: ex.sha, size: ex.size, at: ex.p.at, week: ex.p.econ_treasury.week.id } };
}

// ── the CLI ──
function usage() {
  return "usage: PATV_ENV=staging STAGING=1 node tools/budget-rehearse.js <status|export|sequence|leg|undo> --db=<staging copy>/myapp.db [--tag=] [--actor=] [--leg=" + LEGS.join("|") + "] " +
         "[--file= --sha= --size=] [--simulate-pepe] [--until=" + UNTIL.join("|") + "] [--user=] [--gang=] [--flow=] [--amount=] [--late=] [--out=] [--json]";
}
function parseArgs(argv) {
  const o = {};
  // the command is the one word that isn't an option, before or after them (`KIT="... --db=<copy>"; $KIT leg --leg=...`, as with
  // tools/policy-backend.js --dir=); an option given twice with two values is refused, never silently the last one (a second --db)
  const words = argv.filter((a) => !String(a).startsWith("--"));
  if (words.length > 1) refuse(`one command, not ${words.length} (${words.join(", ")}) - ${usage()}`);
  const command = words[0];
  for (const a of argv) {
    if (!String(a).startsWith("--")) continue;
    if (a === "--json") { o.json = true; continue; }
    if (a === "--simulate-pepe") { o.simulatePepe = true; continue; }
    const m = /^--(db|tag|actor|leg|file|sha|size|user|gang|flow|amount|out|until|late)=(.+)$/.exec(a);
    if (!m) refuse(`unknown option ${a} - ${usage()}`);
    if (Object.hasOwn(o, m[1]) && o[m[1]] !== m[2]) refuse(`--${m[1]} given twice (${o[m[1]]}, ${m[2]}) - give it once`);
    o[m[1]] = m[2];
  }
  return { command, o };
}
const COMMANDS = { status, export: exportCmd, sequence, leg, undo, "_kill-child": killChild };
async function main(argv) {
  const { command, o } = parseArgs(argv);
  if (!Object.hasOwn(COMMANDS, command || "")) refuse(usage());
  const cwd = process.cwd();
  const db = PR.guard(o.db);                               // every check before SQLite loads
  o.db = db;
  process.chdir(path.dirname(db));
  o.cwd = cwd;
  const out = (s) => process.stdout.write(s + "\n");
  const util = require("util");
  console.log = console.info = (...a) => process.stderr.write(util.format(...a) + "\n");
  const OA = R("opsalerts");
  OA.alert = async (a) => { alerts.push({ ref: a.ref, title: a.title }); return { admins: 0 }; };
  const D = R("dbUtils");
  try {
    const tables = new Set((await D.getQuery("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name));
    for (const t of ["users", "pools", "pool_moves", "policy_engines", "policy_meta", "policy_ownership"]) if (!tables.has(t)) refuse(`not an initialized site database: no ${t} table`);
    // A fresh process loads the policy modules lazily: a first spend would run their table setup INSIDE its transaction, each such
    // write waiting the write gate out (5 s apiece - the site-kill child then reaches its legs a minute late). Set them up first, and
    // let funding.js restore Pepe's last sync (the grant flows' routes) before any command reads it. `status` stays read only.
    if (command !== "status") { await BH().init(); await fundingReady(); }
    const r = await PR.noTelegram(() => COMMANDS[command](o));
    const lines = (r.summary || []).concat(alerts.map((a) => `INFO alert (not sent): ${a.title}`));
    if (command === "_kill-child") { out(lines.join("\n")); return; }
    if (o.json) out(JSON.stringify(Object.assign({}, r, { summary: lines }), null, 2));
    else {
      for (const l of lines) out(l);
      out("--- evidence (JSON) ---");
      out(JSON.stringify(r.evidence || {}, null, 2));
    }
    if (lines.some((l) => /^FAIL /.test(l))) process.exitCode = 3;
  } finally {
    await new Promise((resolve) => D.db.close(() => resolve()));
  }
}
if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error((e.refused ? "REFUSED: " : "ERROR: ") + (e.code ? e.code + " " : "") + e.message);
    process.exitCode = e.refused || e.status === 409 || e.status === 403 ? 2 : 1;
  });
}
module.exports = { main, parseArgs, buildExport, standInPepe, report, copyGap, sequence, smokeStep, leg, undo, status, exportCmd, poolRefusal, siteKill, rollbackLeg, rehandover,
                   idempotent, wrongSha, gangtick, applyReturn, weekDigest, LEGS, alerts };
