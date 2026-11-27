#!/usr/bin/env node
// tools/policy-backend.js — PO-0b (economy policy -> site plan, "Phase 6"): what the site knows about the economy policy
// hand-over, from the server's shell. status / preflight are READ-ONLY: they only SELECT (no init(), no CREATE, no write) -
// safe on prod at any time. Run in the site directory (it opens ./myapp.db). Modelled on tools/fed-backend.js.
//   node tools/policy-backend.js [status]     # engines + modes (+ paused), Pepe's policy push (age, bot_version, flags), recent
//                                             # runs, missed periods, the shadow comparisons (clean / boundary), the backends'
//                                             # live switches, owner changes waiting, website claims, closed stashes with no
//                                             # account to pay + waterfall stash legs refused lately
//   node tools/policy-backend.js preflight [--since=YYYY-MM-DD]   # the site half of the hand-over preflight (plan §6.2): every check PASS / WARN /
//                                             # FAIL, exit code 1 on any FAIL. Pepe's half (his outboxes, unsure lists, dead
//                                             # letters, the last W record's notices / audit / digest) is `!econ policy status`.
//   node tools/policy-backend.js --actor=<who> pause <treasury|monetary|burn|all> --note "why"
//   node tools/policy-backend.js --actor=<who> resume <treasury|monetary|burn|all> [--note "..."]
//                                             # PO-1 (T3): the owner's kill switch from the shell - no role sync, no Pepe needed.
//                                             # ONE dbUtils.tx (the flag + policy_audit + admin_audit "cli:<who>"), then every
//                                             # site admin is told (opsalerts). A paused engine runs nothing (a live one's due
//                                             # periods are recorded missed); resume lets only the current period run (late, D-18).
//                                             # WRITES - on prod only with the owner's explicit go.
//   node tools/policy-backend.js --actor=<who> pause|resume <cfg|budget|staking_ops|loans_desk|features> --note "why"
//                                             # PO-2: the same for a FEATURE (policy_ownership.paused): a paused cfg refuses every
//                                             # edit of the economy settings (423); the readers keep reading.
//   node tools/policy-backend.js budget drain                       # 1.99apm, the incentive week's hand-over (read-only): every drain
//                                             # check PASS / FAIL (frozen here, Pepe's report + his drain, no run moving, no open
//                                             # effect, his push since the freeze); exit 1 on any FAIL
//   node tools/policy-backend.js --actor=<an owner login> budget import --file=<export> --sha=<64 hex> --size=<bytes> [--dry-run]
//                                             # [--force --note "why"]: Pepe's export -> the site's week record as absolute totals, one
//                                             # transaction, idempotent by sha; --dry-run prints what it would write (no owner needed)
//   node tools/policy-backend.js budget verify [--key=<sha>]        # read-only: per group budget / spent / remaining at the export's
//                                             # instant = Pepe's, the week now, the legacy claims; exit 1 on any FAIL
//   node tools/policy-backend.js --actor=<an owner login> budget flip --key=<sha> --note "why" [--check] [--force=<group,group>]
//                                             # cutting -> site (every check must pass; --check prints them and writes nothing)
//   node tools/policy-backend.js budget export --out=<file>         # read-only: what a rollback would hand back now (owner site)
//   node tools/policy-backend.js budget smoke --since=<unix s>      # read-only: a keyed !beg paid once, a level-up claim settled in one
//                                             # transaction, the gang tick, Pepe's report since then
//   import / flip WRITE - on prod only with the owner's explicit go; --actor must hold Pepe's owner role.
//   --dir=<folder with myapp.db>              # run against that folder's database (default: the current directory)
// PO-1 review: it never opens a database that isn't there - with no ./myapp.db (the wrong directory) every command stops
// (exit 2) instead of creating an empty one, and pause / resume also refuse a database without the site's users and
// policy_engines tables: the kill switch must never report PAUSED while prod keeps running.
// PO-2: the config store - who owns each feature (pepe / cutting / site, paused, being handed back), the rev, every SPEC key present
// (FAIL if not), the mirror's daily diff counts (policy_meta cfg_mirror_days) and the dual read's last 7 days (policy_cfg_dualcheck /
// _dualread).
// Review of PO-2: the H1 evidence gates FAIL without evidence - `preflight [--since=YYYY-MM-DD]` checks every complete UTC day from
// --since (default: the last 4) to yesterday: the mirror diff CHECKED and empty that day (gate 1), and the dual read RECORDED for
// every daily reader that day - capital.cutoff (capital live), policy.source (an engine on), funding.monetary (Pepe pushing) - with
// no difference (gate 2). A difference today fails too. For H1: --since=2026-10-30.
// PO-4 (1.99aju): the derived dual read (policy_sims engine 'derived', one row a day: Pepe's pushed targets / fl_room / credit / flows
// vs the site's policy/derived.js) and the weekly shadow audit (policy_epoch_audit: the site's audit + digest of Pepe's settled
// week vs his own notices) - status lines and the H2a gate-5 preflight lines ("derived dual read recorded every day", "derived
// dual read clean since <day>", "shadow audit = Pepe's"); "last W" and the staking readers' source follow policy_runs once the
// treasury engine is live. Every read is guarded by its table (a database without policy_epoch_audit still works).
"use strict";
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
// dbUtils opens ./myapp.db (creating it) the moment it loads: loaded only after main() checked the directory
const getQuery = (sql, params) => require(path.join(__dirname, "..", "dbUtils")).getQuery(sql, params);

const parse = (s, d = null) => { if (s == null) return d; try { const v = JSON.parse(s); return v == null ? d : v; } catch (e) { return d; } };
const ago = (ms) => { if (!ms) return "never"; const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 120 ? s + " s ago" : s < 7200 ? Math.round(s / 60) + " min ago" : s < 172800 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " d ago"; };
let tables = null;
async function has(t) {
  if (!tables) tables = new Set((await getQuery("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name));
  return tables.has(t);
}
async function q(sql, params = [], table = null) {
  if (table && !(await has(table))) return [];
  return getQuery(sql, params);
}
async function meta(table, key) {
  const r = (await q(`SELECT value FROM ${table} WHERE key = ?`, [key], table))[0];
  return r ? parse(r.value, r.value) : null;
}
// The i18n bot's commits ("i18n: translate new strings for <sha> [skip ci]") land on top of every release on staging / main: the
// version is the newest commit subject that ISN'T one of them (its own release letter, e.g. "1.99adu site: ..."), never "?" because
// the translations came last.
const I18N_SUBJECT = /^i18n:/i;
/** The release letter of the newest non-i18n commit subject among `subjects` (newest first: [{sha, subject}]). */
function versionOf(subjects) {
  const top = (subjects || []).find((s) => s && !I18N_SUBJECT.test(String(s.subject || "").trim()));
  if (!top) return { version: null, version_sha: null, subject: null };
  const m = /^(\d+\.\d+[a-z]*)\b/.exec(String(top.subject).trim());
  return { version: m ? m[1] : null, version_sha: top.sha || null, subject: String(top.subject).slice(0, 120) };
}
function siteVersion() {
  const git = (args) => { try { return execFileSync("git", args, { cwd: path.join(__dirname, ".."), timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch (e) { return ""; } };
  const sha = git(["rev-parse", "--short", "HEAD"]);
  const subjects = git(["log", "-n", "40", "--format=%h%x09%s"]).split("\n").filter(Boolean).map((l) => {
    const i = l.indexOf("\t");
    return { sha: i < 0 ? l : l.slice(0, i), subject: i < 0 ? "" : l.slice(i + 1) };
  });
  return Object.assign({ sha: sha || null }, versionOf(subjects));
}

/** Does a stash owner key (a login, or "u:<userId>") have a PATV account to pay? stashes.holderInfo's rule, in SELECTs only:
 *  an account key follows merges (account_merges, then account_merge_log - usernames.resolveUserId); a login needs exactly
 *  one linked account. */
async function ownerHasAccount(owner) {
  const k = String(owner || "").trim();
  const m = /^u:([A-Za-z0-9_-]{1,64})$/.exec(k);
  if (!m) {
    if (!k || !(await has("users"))) return false;
    return (await getQuery("SELECT userId FROM users WHERE lower(trim(camfrogUsername)) = ? LIMIT 2", [k.toLowerCase()])).length === 1;
  }
  let cur = m[1];
  for (let hop = 0; hop < 8; hop++) {
    if ((await q("SELECT 1 FROM users WHERE userId = ?", [cur], "users")).length) return true;
    let next = ((await q("SELECT new_id FROM account_merges WHERE old_id = ?", [cur], "account_merges"))[0] || {}).new_id || null;
    if (!next) next = ((await q("SELECT to_id FROM account_merge_log WHERE from_id = ? ORDER BY at DESC LIMIT 1", [cur], "account_merge_log"))[0] || {}).to_id || null;
    if (!next || next === cur) return false;
    cur = next;
  }
  return false;
}

const DAY_MS = 86400e3;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
/** The complete UTC days the evidence gates read: --since (YYYY-MM-DD) .. yesterday; by default the last 4. */
function evidenceDays(since, now = Date.now()) {
  const today = utcDay(now);
  let from = since && /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : utcDay(now - 4 * DAY_MS);
  if (from > today) from = today;
  const days = [];
  for (let t = Date.parse(from + "T00:00:00Z"); utcDay(t) < today && days.length < 60; t += DAY_MS) days.push(utcDay(t));
  return { from, today, days };
}

async function gather(opts = {}) {
  const out = { site: siteVersion(), staging: !!process.env.STAGING };
  out.engines = {};
  for (const e of ["treasury", "monetary", "burn"]) out.engines[e] = { mode: "off", armed_at: null, by: null, updated: null, paused: 0 };
  // PO-1: the pause columns exist once a PO-1 site started (core.init adds them) - read them only then
  const pcols = (await has("policy_engines")) ? new Set((await getQuery("PRAGMA table_info(policy_engines)")).map((c) => c.name)) : new Set();
  const psel = pcols.has("paused") ? ", paused, paused_by, paused_at, pause_note" : "";
  for (const r of await q(`SELECT engine, mode, armed_at, by, updated, note${psel} FROM policy_engines`, [], "policy_engines")) out.engines[r.engine] = r;
  out.missed7 = await q("SELECT key, engine, period, error, created FROM policy_runs WHERE state = 'missed' AND created >= ? ORDER BY created", [Date.now() - 7 * 86400e3], "policy_runs");
  // the shadow comparisons of the last 14 days: clean (ok = 1), compared against a boundary snapshot (PO-1) or not
  const scols = (await has("policy_sims")) ? new Set((await getQuery("PRAGMA table_info(policy_sims)")).map((c) => c.name)) : new Set();
  // (the engines' rows only - PO-4's derived dual read has its own lines below)
  out.shadow14 = await q(`SELECT key, engine, period, ok, ${scols.has("boundary_ts") ? "boundary_ts" : "NULL AS boundary_ts"}, pepe_plan IS NOT NULL AS reported, updated
                          FROM policy_sims WHERE mode = 'shadow' AND engine IN ('treasury', 'monetary', 'burn') AND updated >= ? ORDER BY updated`,
                         [Date.now() - 14 * 86400e3], "policy_sims");
  // PO-4: the derived dual read (every row: one a day) and the weekly audits
  out.derived = (await q("SELECT period, ok, blocking, site_plan, site_inputs, updated FROM policy_sims WHERE engine = 'derived' ORDER BY period", [], "policy_sims"))
    .map((r) => { const si = parse(r.site_inputs, {}) || {}; return { period: r.period, ok: r.ok, blocking: (parse(r.blocking, {}) || {}).plan || [], site: parse(r.site_plan, null),
                                                                        attempts: (si.attempts || []).length, final: si.final || null, updated: r.updated }; });
  // 1.99aop: the incentive week's read-only comparison (one row per policy day + one per closed week)
  out.budgetShadow = (await q("SELECT period, ok, blocking, whitelisted, site_inputs, updated FROM policy_sims WHERE engine = 'budget' ORDER BY period", [], "policy_sims"))
    .map((r) => { const si = parse(r.site_inputs, {}) || {}; return { period: r.period, ok: r.ok, blocking: (parse(r.blocking, {}) || {}).plan || [], notes: (parse(r.whitelisted, {}) || {}).plan || [],
                                                                        attempts: si.n || (si.attempts || []).length, final: si.final || null, updated: r.updated }; });
  out.epochAudits = await q("SELECT eid, via, state, audit_match, digest_match, audit_sent_at, digest_sent_at, updated FROM policy_epoch_audit ORDER BY eid", [], "policy_epoch_audit");
  const push = await meta("policy_meta", "cfg");
  out.push = push ? { age_s: push.at ? Math.round(Date.now() / 1000 - Number(push.at)) : null, bot_version: push.bot_version || "",
                      flags: push.flags || {}, hour: (push.consts || {}).VAULT_EPOCH_UTC_HOUR } : null;
  out.runs = await q(`SELECT engine, period, state, via, error, created, done FROM policy_runs ORDER BY created DESC LIMIT 12`, [], "policy_runs");
  out.moving = await q("SELECT key, engine, period, created FROM policy_runs WHERE state = 'moving'", [], "policy_runs");
  out.failed7 = await q("SELECT key, engine, period, error, created FROM policy_runs WHERE state = 'failed' AND created >= ?", [Date.now() - 7 * 86400e3], "policy_runs");
  out.effectsOld = (await q("SELECT COUNT(*) AS n FROM policy_effects WHERE acked_at IS NULL AND created < ?", [Date.now() - 3600e3], "policy_effects"))[0] || { n: 0 };
  out.backends = {
    pools: { enabled: await meta("pools_meta", "enabled"), live: !!(await meta("pools_meta", "live")) },
    stashes: { enabled: await meta("stash_meta", "enabled"), live: !!(await meta("stash_meta", "imported")) },
    capital: { enabled: await meta("capital_meta", "enabled"), live: !!(await meta("capital_meta", "live")) },
    fed: { enabled: await meta("fed_meta", "enabled"), live: !!(await meta("fed_meta", "live")) },
    escrow: { enabled: await meta("escrow_meta", "enabled"), live: !!(await meta("escrow_meta", "live")) },
    gangs: { enabled: await meta("gangs_meta", "enabled"), live: !!(await meta("gangs_meta", "live")) },
  };
  out.owners = (await q("SELECT login FROM pepe_roles WHERE role = 'owner' ORDER BY login", [], "pepe_roles")).map((r) => r.login);
  out.rolesPending = await q("SELECT login, role, was, updated FROM pepe_roles_pending ORDER BY created", [], "pepe_roles_pending");
  const claims = await q(`SELECT CASE WHEN flow LIKE 'incentives:%' THEN 'incentives' WHEN flow LIKE 'flash:%' THEN 'flash' WHEN flow LIKE 'mint:%' THEN 'mint'
                                      WHEN flow LIKE 'room:%' THEN 'room' ELSE 'site' END AS kind, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS t,
                                 MIN(created) AS oldest
                          FROM reserve_claims WHERE settled = 0 AND COALESCE(queued, 0) = 0 GROUP BY kind ORDER BY kind`, [], "reserve_claims");
  out.claims = claims;
  out.turfInbox = (await q("SELECT COUNT(*) AS n FROM turf_inbox WHERE applied_at IS NULL", [], "turf_inbox"))[0] || { n: 0 };
  // PO-0b (a) + its review: a credit that reaches a CLOSED stash is paid to its owner's wallet; with no PATV account to pay it
  // is refused (409 E_STASH_CLOSED, recorded under its key). Until PO-0c, Pepe's _tr_finish resends a refused waterfall
  // stash leg every tick (the week's record never finishes) - so: which closed stashes can't be paid, and which waterfall
  // legs were refused lately
  out.closedNoAccount = [];
  for (const s of await q("SELECT id, name, owner FROM stashes WHERE closed IS NOT NULL ORDER BY id", [], "stashes")) {
    if (!(await ownerHasAccount(s.owner))) out.closedNoAccount.push({ id: s.id, name: s.name, owner: s.owner });
  }
  out.refusedWf = await q("SELECT key, stash_id, ts, result FROM stash_moves WHERE kind = 'refused' AND key LIKE 'wf-%' AND ts >= ? ORDER BY ts",
                          [Date.now() - 14 * 86400e3], "stash_moves");
  // the last weekly record Pepe pushed with his capital config (per-vault totals only)
  const ccfg = await meta("capital_meta", "cfg");
  const wf = ccfg && Array.isArray(ccfg.waterfall) ? ccfg.waterfall.slice().sort((a, b) => Number(a.boundary || 0) - Number(b.boundary || 0)) : [];
  out.lastW = wf.length ? wf[wf.length - 1] : null;
  // PO-4: once the treasury engine is live, the weekly records are the site's (policy_runs; capital/vaults.js wfView)
  out.readers = out.engines.treasury && out.engines.treasury.mode === "live" ? "policy_runs" : "capital push";
  if (out.readers === "policy_runs") {
    const r = (await q("SELECT period, state, via, done, boundary FROM policy_runs WHERE engine = 'treasury' AND period LIKE 'W%' AND state IN ('done', 'handed') ORDER BY boundary DESC, created DESC LIMIT 1",
                       [], "policy_runs"))[0];
    out.lastW = r ? { epoch: r.period, state: "done", via: r.via, done: r.done ? Number(r.done) / 1000 : null, source: "policy_runs" } : null;
  }
  // PO-2: the policy config store (cfgspec is a pure module - no database)
  const SPEC = require(path.join(__dirname, "..", "policy", "cfgspec"));
  out.features = {};
  for (const f of ["cfg", "budget", "staking_ops", "loans_desk"]) out.features[f] = { owner: "pepe", paused: 0 };
  const ocols = (await has("policy_ownership")) ? new Set((await getQuery("PRAGMA table_info(policy_ownership)")).map((c) => c.name)) : new Set();
  const osel = ocols.has("return_sha") ? ", return_sha, return_at" : "";
  for (const r of await q(`SELECT feature, owner, paused, paused_by, paused_at, note, since, handover_key${osel} FROM policy_ownership`, [], "policy_ownership")) out.features[r.feature] = r;
  const rev = (await q("SELECT rev, sha, updated FROM policy_cfg_rev WHERE id = 1", [], "policy_cfg_rev"))[0] || null;
  const have = new Set((await q("SELECT key FROM policy_cfg", [], "policy_cfg")).map((r) => r.key));
  out.cfg = { rev: rev ? rev.rev : null, sha: rev ? rev.sha : null, updated: rev ? rev.updated : null, keys: have.size, store: await has("policy_cfg"),
              missing: SPEC.KEYS.filter((k) => !have.has(k)) };
  const days = (await meta("policy_meta", "cfg_mirror_days")) || {};
  out.mirrorDays = Object.keys(days).sort().slice(-7).map((d) => Object.assign({ day: d }, days[d]));
  const since = new Date(Date.now() - 6 * 86400e3).toISOString().slice(0, 10);
  out.dualChecks = await q("SELECT day, consumer, checks, diffs FROM policy_cfg_dualcheck WHERE day >= ? ORDER BY day, consumer", [since], "policy_cfg_dualcheck");
  out.dualDiffs = await q("SELECT day, consumer, key, push, site, n FROM policy_cfg_dualread WHERE day >= ? ORDER BY last_ts DESC LIMIT 20", [since], "policy_cfg_dualread");
  // 1.99apm: the incentive week's hand-over (the budget row, the freeze, Pepe's reports, the imports, the flips) - SELECTs only
  try { out.budgetHandover = await require(path.join(__dirname, "..", "policy", "budgethandover")).readState({ q, full: true }); } catch (e) { out.budgetHandover = null; }
  out.mttGuarantees = ((await q("SELECT value FROM casino_settings WHERE key = 'mtt_guarantees'", [], "casino_settings"))[0] || {}).value || "off";
  // review of PO-2: the evidence window (every day in it must carry its evidence)
  const ev = evidenceDays(opts.since);
  out.evidence = { from: ev.from, today: ev.today, days: ev.days, since: opts.since || null,
                   mirror: Object.fromEntries([...ev.days, ev.today].map((d) => [d, days[d] || null])),
                   dual: await q("SELECT day, consumer, checks, diffs FROM policy_cfg_dualcheck WHERE day >= ? ORDER BY day, consumer", [ev.from], "policy_cfg_dualcheck") };
  return out;
}

function printStatus(s) {
  const vAt = s.site.version_sha && s.site.version_sha !== s.site.sha ? ` at ${s.site.version_sha}` : "";
  console.log(`site     ${s.site.version || "?"}${vAt} (${s.site.sha || "no git"})${s.staging ? " STAGING" : ""}`);
  for (const [e, r] of Object.entries(s.engines)) {
    console.log(`engine   ${e.padEnd(9)} ${String(r.mode).padEnd(7)} armed ${r.armed_at ? new Date(Number(r.armed_at) * 1000).toISOString().slice(0, 16) : "-"}  by ${r.by || "-"} ${r.updated ? ago(r.updated) : ""}` +
                (Number(r.paused) ? `  PAUSED by ${r.paused_by || "?"} ${ago(r.paused_at)}${r.pause_note ? " (" + r.pause_note + ")" : ""}` : ""));
  }
  for (const m of s.missed7) console.log(`missed   ${m.engine}:${m.period} (${ago(m.created)}) - ${m.error || "?"}`);
  const rep = s.shadow14.filter((x) => Number(x.reported));
  if (rep.length) {
    const bad = rep.filter((x) => !Number(x.ok));
    console.log(`shadow   ${rep.length} period(s) compared in 14 days: ${rep.length - bad.length} clean, ${bad.length} not` +
                (bad.length ? ` (${bad.slice(-8).map((x) => `${x.engine}:${x.period}${x.boundary_ts == null ? " no boundary" : ""}`).join(", ")})` : ""));
  }
  if (!s.push) console.log("push     Pepe's policy push: never received");
  else console.log(`push     Pepe's policy push ${s.push.age_s == null ? "?" : s.push.age_s + " s"} old · bot_version ${s.push.bot_version || "(empty)"} · flags ${JSON.stringify(s.push.flags)} · epoch hour ${s.push.hour ?? "?"}`);
  for (const r of s.runs) console.log(`run      ${r.engine}:${r.period} ${r.state}${r.via ? " via " + r.via : ""}${r.error ? " - " + r.error : ""} (${ago(r.created)})`);
  for (const [k, v] of Object.entries(s.backends)) console.log(`backend  ${k.padEnd(8)} enabled=${v.enabled === null ? "default" : v.enabled} live=${v.live}`);
  console.log(`owners   ${s.owners.join(", ") || "(none)"}`);
  for (const p of s.rolesPending) console.log(`pending  owner change ${p.login}: ${p.was || "none"} -> ${p.role || "none"} (${ago(p.updated)}) - confirm on /admin/roles#pending`);
  for (const c of s.claims) console.log(`claims   ${c.kind.padEnd(10)} ${c.n} unsettled, ${c.t} PAT, oldest ${c.oldest || "-"}`);
  if (s.lastW) console.log(`last W   ${s.lastW.epoch} state=${s.lastW.state || "?"} done=${s.lastW.done ? new Date(Number(s.lastW.done) * 1000).toISOString().slice(0, 16) : "-"}${s.lastW.source ? " (policy_runs, via " + s.lastW.via + ")" : ""}`);
  // PO-4: the derived dual read of the last 7 days and the weekly audits
  const fmtN = (n) => (n === null || n === undefined ? "?" : Number(n).toLocaleString("en-US"));
  for (const d of (s.derived || []).slice(-7)) {
    const v = d.site || {};
    const t = v.targets || {};
    console.log(`derived  ${d.period} ${d.ok === null || d.ok === undefined ? "pending" : Number(d.ok) ? "clean" : "NOT clean"} (bank ${fmtN(t.bank)} · house ${fmtN(t.house)} · mm ${fmtN(t.mm)} · fl_room ${fmtN(v.fl_room)}) attempts ${d.attempts}` +
                (d.ok !== null && d.ok !== undefined && Number(d.ok) === 0 ? ` - ${(d.blocking || []).slice(0, 3).join(" | ") || d.final || "?"}` : ""));
  }
  const mk = (m, pending) => (m === null || m === undefined ? (pending ? "pending" : "-") : Number(m) ? "✓" : "✗");
  if (s.budgetHandover) console.log(budgetStatusLine(s.budgetHandover));      // 1.99apm
  for (const b of (s.budgetShadow || []).slice(-7)) {               // 1.99aop
    console.log(`budget   ${b.period} ${b.ok === null || b.ok === undefined ? "open" : Number(b.ok) ? "clean" : "NOT clean"} (${b.attempts} attempt(s))${b.final ? " " + b.final : ""}${(b.blocking || []).length ? ": " + b.blocking.slice(0, 3).join(" | ") : ""}`);
  }
  for (const a of (s.epochAudits || []).slice(-4)) {
    const pend = a.state !== "final";
    console.log(`audit    ${a.eid} ${a.via}: audit = Pepe's ${a.via === "shadow" ? mk(a.audit_match, pend) : "-"} · digest = Pepe's ${a.via === "shadow" ? mk(a.digest_match, pend) : "-"}` +
                (a.via === "site" ? ` · sent: audit ${a.audit_sent_at ? ago(a.audit_sent_at) : "no"}, digest ${a.digest_sent_at ? ago(a.digest_sent_at) : "no"}` : ""));
  }
  console.log(`stashes  ${s.closedNoAccount.length} closed stash(es) with no account to pay${s.closedNoAccount.length ? ": " + s.closedNoAccount.map((x) => `${x.id} (${x.owner})`).join(", ") : ""}`);
  for (const r of s.refusedWf) console.log(`refused  ${r.key} (stash ${r.stash_id || "?"}, ${ago(r.ts)}): ${(parse(r.result, {}) || {}).code || (parse(r.result, {}) || {}).error || "?"}`);
  for (const [f, r] of Object.entries(s.features)) {
    console.log(`feature  ${f.padEnd(11)} ${String(r.owner).padEnd(7)}${r.since ? " since " + ago(r.since) : ""}${r.handover_key ? " (hand-over " + String(r.handover_key).slice(0, 12) + ")" : ""}` +
                (r.return_sha ? `  BEING HANDED BACK (sha ${String(r.return_sha).slice(0, 12)}, ${ago(r.return_at)}) - edits refused until Pepe confirms` : "") +
                (Number(r.paused) ? `  PAUSED by ${r.paused_by || "?"} ${ago(r.paused_at)}${r.note ? " (" + r.note + ")" : ""}` : ""));
  }
  if (!s.cfg.store) console.log("config   the policy config store isn't there yet (a site before PO-2)");
  else console.log(`config   rev ${s.cfg.rev ?? 0} · ${s.cfg.keys} key(s) · ${s.cfg.missing.length ? "MISSING " + s.cfg.missing.length + ": " + s.cfg.missing.slice(0, 10).join(", ") : "every SPEC key present"} · changed ${ago(s.cfg.updated)}`);
  for (const d of s.mirrorDays) console.log(`mirror   ${d.day} ${d.pushes} push(es), ${d.changes} change(s), diff ${d.max ? JSON.stringify(d.max) : "not checked"}`);
  for (const c of s.dualChecks) console.log(`dual     ${c.day} ${c.consumer.padEnd(16)} ${c.checks} check(s), ${c.diffs} difference(s)`);
  for (const x of s.dualDiffs.slice(0, 8)) console.log(`dualdiff ${x.day} ${x.consumer} ${x.key}: push ${x.push} / site ${x.site} (x${x.n})`);
}

/** The site half of the plan §6.2 preflight. -> [{level: PASS|WARN|FAIL|INFO, check, detail}] */
function preflight(s, { budget = false, requireGuard = false } = {}) {
  const out = [];
  const add = (level, check, detail) => out.push({ level, check, detail });
  add(s.site.sha ? "PASS" : "WARN", "site version", `${s.site.version || "?"}${s.site.version_sha && s.site.version_sha !== s.site.sha ? ` (release ${s.site.version_sha}, head ${s.site.sha})` : ` (${s.site.sha || "no git checkout"})`}`);
  if (!s.push) add("FAIL", "Pepe's policy push", "never received (/api/policy/bot/config)");
  else {
    add(s.push.age_s != null && s.push.age_s < 1800 ? "PASS" : "FAIL", "Pepe's policy push is fresh", `${s.push.age_s == null ? "?" : s.push.age_s + " s"} old (< 30 min)`);
    add(s.push.bot_version ? "PASS" : "FAIL", "bot_version in the push", s.push.bot_version || "empty - Pepe sends it from PO-0c (pepe_policyclient._p4_cfg)");
  }
  add(s.moving.length ? "FAIL" : "PASS", "no policy run in 'moving'", s.moving.map((r) => r.key).join(", ") || "none");
  add(s.failed7.length ? "WARN" : "PASS", "no failed policy run in 7 days", s.failed7.map((r) => `${r.key}: ${r.error || "?"}`).join("; ") || "none");
  add(Number(s.effectsOld.n) ? "WARN" : "PASS", "policy effects acked by Pepe", `${Number(s.effectsOld.n)} older than 1 h not acked`);
  add(s.owners.length ? "PASS" : "FAIL", "Pepe has an owner on the site", s.owners.join(", ") || "none");
  add(s.rolesPending.length ? "FAIL" : "PASS", "no owner change waiting", s.rolesPending.map((p) => `${p.login} -> ${p.role || "none"}`).join(", ") || "none");
  add(Number(s.turfInbox.n) ? "WARN" : "PASS", "pools turf inbox drained", `${Number(s.turfInbox.n)} leg(s) not applied by Pepe`);
  const old = s.claims.filter((c) => c.oldest && Date.now() - Date.parse(String(c.oldest).replace(" ", "T") + (String(c.oldest).endsWith("Z") ? "" : "Z")) > 86400e3);
  add(old.length ? "WARN" : "PASS", "no website claim unsettled for a day", old.map((c) => `${c.kind}: ${c.n} (${c.t} PAT)`).join(", ") || "none");
  for (const k of ["pools", "stashes", "capital"]) add(s.backends[k].live ? "PASS" : "FAIL", `${k} live on the site`, s.backends[k].live ? "yes" : "no - the policy hand-over moves after the money");
  // PO-0b's review: until PO-0c, a refused waterfall stash leg is resent by Pepe every tick (his week never finishes)
  add(s.refusedWf.length ? "WARN" : "PASS", "no waterfall stash leg refused in 14 days",
      s.refusedWf.map((r) => `${r.key} (${(parse(r.result, {}) || {}).code || "?"})`).join(", ") || "none");
  add(s.closedNoAccount.length ? "WARN" : "PASS", "every closed stash has an account to pay",
      s.closedNoAccount.length ? `${s.closedNoAccount.length}: ${s.closedNoAccount.slice(0, 12).map((x) => `${x.id} (${x.owner})`).join(", ")} - a credit to one is refused (409)` : "yes");
  for (const k of ["fed", "escrow", "gangs"]) add("INFO", `${k} live on the site`, String(s.backends[k].live));
  for (const e of ["treasury", "monetary", "burn"]) add("INFO", `engine ${e}`, s.engines[e].mode);
  // PO-1: a paused engine is refused at the cutover; a missed period (D-18) and an unclean shadow period need reading first
  const paused = Object.entries(s.engines).filter(([, r]) => Number(r.paused));
  add(paused.length ? "FAIL" : "PASS", "no policy engine paused", paused.map(([e, r]) => `${e} by ${r.paused_by || "?"}${r.pause_note ? " (" + r.pause_note + ")" : ""}`).join(", ") || "none");
  add(s.missed7.length ? "WARN" : "PASS", "no policy period missed in 7 days", s.missed7.map((m) => `${m.engine}:${m.period}`).join(", ") || "none");
  const unclean = s.shadow14.filter((x) => Number(x.reported) && !Number(x.ok));
  add(unclean.length ? "WARN" : "PASS", "shadow periods clean (14 days, D-15)",
      unclean.length ? unclean.slice(-12).map((x) => `${x.engine}:${x.period}${x.boundary_ts == null ? " (no boundary snapshot)" : ""}`).join(", ")
                     : `${s.shadow14.filter((x) => Number(x.reported)).length} compared, all clean`);
  add("INFO", "last W record", s.lastW ? `${s.lastW.epoch} ${s.lastW.state || "?"}${s.lastW.source ? " (policy_runs)" : " (notified / audit / digest_sent: Pepe's half)"}` : "none pushed");
  for (const r of derivedChecks(s)) add(r.level, r.check, r.detail);
  for (const r of budgetChecks(s, { strict: budget })) add(r.level, r.check, r.detail);
  for (const r of budgetHandoverChecks(s, { strict: budget, requireGuard })) add(r.level, r.check, r.detail);
  add("INFO", "Pepe's half", "!econ policy status: pvault unsure/outbox, corrections unsure/paying, pools outbox/uncertain/inbox, policy outbox + dead letters, capital outbox, the last W record");
  // PO-2: the config store
  if (!s.cfg.store) add("FAIL", "config store", "policy_cfg isn't there - a site before PO-2");
  else add(s.cfg.missing.length ? "FAIL" : "PASS", "every config key present (policy_cfg)", s.cfg.missing.length ? `${s.cfg.missing.length} missing: ${s.cfg.missing.join(", ")}` : `${s.cfg.keys} keys, rev ${s.cfg.rev}`);
  const pausedF = Object.entries(s.features).filter(([, r]) => Number(r.paused));
  add(pausedF.length ? "FAIL" : "PASS", "no feature paused", pausedF.map(([f, r]) => `${f} by ${r.paused_by || "?"}`).join(", ") || "none");
  add("INFO", "feature owners", Object.entries(s.features).map(([f, r]) => `${f}=${r.owner}`).join(" "));
  const returning = Object.entries(s.features).filter(([, r]) => r.return_sha);
  add(returning.length ? "FAIL" : "PASS", "no feature being handed back", returning.map(([f]) => f).join(", ") || "none");
  for (const r of evidenceChecks(s)) add(r.level, r.check, r.detail);
  return out;
}
/** 1.99aop: the incentive week's comparison (policy/budgetshadow.js). Information for every other hand-over; with --for=budget (the
 *  hand-over of the week itself) a gap or an unclean day is a FAIL. -> [{level, check, detail}] */
const BUDGET_STREAK_DAYS = 7;
function budgetChecks(s, { strict = false, now = Date.now() } = {}) {
  const out = [];
  const bad = strict ? "FAIL" : "WARN";
  const add = (level, check, detail) => out.push({ level, check, detail });
  // 1.99apm: once the site owns the week no shadow row is written (budgetshadow.pass skips) - the drift gate is retired, one INFO line
  const bo = (s.features || {}).budget || {};
  if (bo.owner === "site") {
    add("INFO", "budget drift gate", `the site owns the week since ${bo.since ? isoZ(bo.since) : "?"}${bo.handover_key ? ` (hand-over ${k12(bo.handover_key)})` : ""} - the drift gate is retired`);
    return out;
  }
  // 1.99apm: after a rollback the policy days the site owned (flip day .. return day) carry no shadow row: left out, never counted as missing
  const siteDays = siteOwnedDays(s);
  const rows = (s.budgetShadow || []).filter((r) => !(/^D/.test(String(r.period)) && siteDays.has(String(r.period).slice(1))));
  const days = rows.filter((r) => /^D\d{4}-\d{2}-\d{2}$/.test(String(r.period)));
  if (!days.length) {
    add(strict ? "FAIL" : "INFO", "budget drift recorded every day", "not running yet (no shadow:budget row)");
    return out;
  }
  const today = utcDay(now - 4 * 3600e3);                             // the policy day in progress (04:00 UTC to 04:00 UTC)
  const have = new Map(days.map((r) => [r.period.slice(1), r]));
  const span = [];
  for (let t = Date.parse(days[0].period.slice(1) + "T00:00:00Z"); utcDay(t) < today && span.length < 120; t += DAY_MS) if (!siteDays.has(utcDay(t))) span.push(utcDay(t));
  const missing = span.filter((d) => !have.has(d));
  const skipped = [...siteDays].filter((d) => d >= days[0].period.slice(1) && d < today).sort();
  add(missing.length ? bad : span.length ? "PASS" : "INFO", `budget drift recorded every day ${span.length ? `${span[0]}..${span[span.length - 1]}` : ""}`.trim(),
      (missing.length ? `no row: ${missing.slice(0, 14).join(", ")}` : span.length ? `${span.length} day(s)` : "no complete day yet") +
      (skipped.length ? ` · site-owned: ${skipped.join(", ")}` : ""));
  const lastN = span.slice(-BUDGET_STREAK_DAYS);
  const notOk = lastN.filter((d) => !have.has(d) || Number(have.get(d).ok) !== 1);
  if (lastN.length < BUDGET_STREAK_DAYS) add(strict ? "FAIL" : "INFO", `budget drift 0 per group for ${BUDGET_STREAK_DAYS} consecutive days`, `only ${lastN.length} complete day(s) so far`);
  else if (notOk.length) {
    const d = notOk[0], r = have.get(d);
    add(bad, `budget drift 0 per group for ${BUDGET_STREAK_DAYS} consecutive days`, `${d}: ${r ? (r.blocking || []).slice(0, 4).join(" | ") || r.final || "open" : "no row"}`);
  } else add("PASS", `budget drift 0 per group for ${BUDGET_STREAK_DAYS} consecutive days`, `${lastN[0]}..${lastN[lastN.length - 1]}`);
  const weeks = rows.filter((r) => /^W\d{4}-\d{2}-\d{2}$/.test(String(r.period))).filter((r) => !lastN.length || r.period.slice(1) >= utcDay(Date.parse(lastN[0] + "T00:00:00Z") - 6 * DAY_MS));
  const open = weeks.filter((r) => Number(r.ok) !== 1);
  if (!weeks.length) add("INFO", "closed weeks reconcile", "no closed week compared yet");
  else add(open.length ? bad : "PASS", "closed weeks reconcile", open.length ? `${open[0].period}: ${(open[0].blocking || []).slice(0, 4).join(" | ") || "open"}` : weeks.map((r) => r.period).join(", "));
  return out;
}
/** 1.99apm: the policy days the site owned the week in a hand-over that was rolled back (budget_flip:<key> with returned_at):
 *  flip day .. return day. -> Set of YYYY-MM-DD */
function siteOwnedDays(s) {
  const out = new Set();
  const flips = (s.budgetHandover || {}).flips || {};
  const pday = (ms) => utcDay(Number(ms) - 4 * 3600e3);                 // the policy day (04:00 UTC to 04:00 UTC)
  for (const f of Object.values(flips)) {
    if (!f || !f.at || !f.returned_at) continue;
    for (let t = Date.parse(pday(f.at) + "T00:00:00Z"); utcDay(t) <= pday(f.returned_at) && out.size < 400; t += DAY_MS) out.add(utcDay(t));
  }
  return out;
}
const k12 = (k) => String(k || "").slice(0, 12);
const isoZ = (ms) => (ms ? new Date(Number(ms)).toISOString().slice(0, 19).replace("T", " ") + "Z" : "-");
/** 1.99apm: the `status` line of the incentive week's hand-over. */
function budgetStatusLine(h) {
  const o = h.own || {};
  const p = h.pepe;
  const age = p && p.received_at ? Math.round((h.now - Number(p.received_at)) / 1000) : null;
  const flip = Object.entries(h.flips || {}).filter(([, f]) => f && !f.returned_at).map(([k]) => k12(k))[0] || "-";
  return `budget   owner ${o.owner || "pepe"}${o.since ? " since " + isoZ(o.since) : ""}${o.by ? " by " + o.by : ""}` +
         ` · Pepe ${p ? `${p.mode || "?"} (report ${age} s old)` : "no report"} · export ${k12(p && p.export && p.export.sha) || "-"} · import ${k12(h.imp && h.imp.key) || "-"} · flip ${flip}` +
         (o.return_sha ? ` · BEING HANDED BACK ${k12(o.return_sha)}` : "");
}
const GUARD_DAYS = 7;
/** 1.99apm: the go / no-go lines of the incentive week's hand-over (`preflight --for=budget` = strict). -> [{level, check, detail}] */
function budgetHandoverChecks(s, { strict = false, now = Date.now(), requireGuard = false } = {}) {
  const out = [];
  const add = (level, check, detail) => out.push({ level, check, detail });
  const h = s.budgetHandover;
  if (!h) { add(strict ? "FAIL" : "INFO", "budget hand-over", "the hand-over state can't be read on this site"); return out; }
  const BH = require(path.join(__dirname, "..", "policy", "budgethandover"));
  const own = h.own || {};
  const pre = [];
  if (h.engines.treasury.mode !== "live" || h.engines.monetary.mode !== "live") pre.push(`engines treasury ${h.engines.treasury.mode} / monetary ${h.engines.monetary.mode}`);
  if (h.cfgOwner !== "site") pre.push(`settings ${h.cfgOwner}`);
  if (!h.poolsLive) pre.push("pools not live");
  if (!h.fedLive) pre.push("Fed not live");
  add(pre.length ? (strict ? "FAIL" : "INFO") : "PASS", "budget hand-over prerequisites: engines on the site, settings on the site, pools and Fed live", pre.join(", ") || "yes");
  // guard hits: Pepe's per-day counts over the last 7 complete UTC days, each with the switch on
  const days = [];
  for (let i = GUARD_DAYS; i >= 1; i--) days.push(utcDay(now - i * DAY_MS));
  const pd = h.pepeDays || { guard: {}, on: [] };
  const on = new Set(Array.isArray(pd.on) ? pd.on : []);
  const covered = days.filter((d) => on.has(d));
  const gTitle = `budget guard hits 0 for ${GUARD_DAYS} days (Pepe's reports)`;
  if (covered.length === GUARD_DAYS) {
    const hits = {};
    for (const d of days) for (const [k, n] of Object.entries((pd.guard || {})[d] || {})) if (Number(n)) hits[k] = (hits[k] || 0) + Number(n);
    add(Object.keys(hits).length ? "FAIL" : "PASS", gTitle,
        Object.keys(hits).length ? Object.entries(hits).map(([k, n]) => `${k} ${n}`).join(", ") : `${days[0]}..${days[days.length - 1]}, the switch on every day`);
  } else {
    // strict: where Pepe's switch has been on here at all (staging), or with --require-guard (the staging read), too few days is a FAIL -
    // the evidence should be here and isn't. Prod is dark until the flip: no day with the switch on, so it stays INFO there.
    const closed = strict && (on.size > 0 || requireGuard);
    add(closed ? "FAIL" : "INFO", gTitle, covered.length ? `only ${covered.length} of ${GUARD_DAYS} days with the switch on reported here (${covered.join(", ")})`
      : requireGuard ? "no report with the budget on here - the switch isn't on (or Pepe's version doesn't report the days yet)"
      : "no report with the budget on here (prod is dark until the flip) - read it on staging: node tools/policy-backend.js --dir=/home/PATV-staging preflight --for=budget --require-guard, or budget_client.json guard_hits on the staging bot's machine");
  }
  const p = h.pepe;
  const age = p && p.received_at ? Math.round((h.now - Number(p.received_at)) / 1000) : null;
  const held = !!(p && p.hold && p.hold.on && p.hold.state === "frozen");
  const fresh = held && age !== null && age <= BH.REPORT_FRESH_IMPORT_S;
  if (own.return_sha) add("WARN", "budget freeze", `being handed back (${k12(own.return_sha)}) - finish the rollback (confirm) or cancel it`);
  else if (own.owner === "pepe") add("INFO", "budget freeze", "not frozen (Pepe owns the week)");
  else if (own.owner === "site") add("INFO", "budget freeze", `the site owns the week since ${isoZ(own.since)} (hand-over ${k12(own.handover_key)})`);
  else add(fresh ? "PASS" : "FAIL", "budget freeze", fresh ? `frozen since ${isoZ(own.since)} by ${own.by || "?"} (Pepe held, report ${age} s old)`
                                                          : `cutting since ${isoZ(own.since)}, but Pepe's report is ${p ? `${age} s old${held ? "" : ", not held"}` : "missing"}`);
  const cutting = own.owner === "cutting" && !own.return_sha;
  if (cutting) {
    const dl = BH.drainLines(h);
    const bad = dl.filter((l) => l.level === "FAIL");
    add(bad.length ? "FAIL" : "PASS", "budget drain", bad.length ? bad.map((l) => `${l.check}: ${l.detail}`).join(" | ") : dl.filter((l) => l.level === "PASS").map((l) => l.check).join(" · "));
    const imp = h.imp, ex = h.export;
    if (!imp || !ex) add(strict ? "FAIL" : "WARN", "budget import = Pepe's export", "no import yet (tools/policy-backend.js budget import)");
    else {
      const why = [];
      if (!p || !p.export || p.export.sha !== imp.key) why.push(`Pepe reports export ${k12(p && p.export && p.export.sha) || "-"}, the import is ${k12(imp.key)}`);
      if (p && p.week_digest !== ex.week_digest) why.push("his week digest differs from the import's");
      if (p && Number(p.week_changed_at) > Number(ex.at)) why.push("his week changed after the export");
      add(why.length ? "FAIL" : "PASS", "budget import = Pepe's export", why.join("; ") || `${k12(imp.key)} = his report's export, the same week digest`);
      const dd = BH.docsDiff(ex.econ_treasury || {}, h.docs ? h.docs.treasury : null);
      add(dd.length ? "FAIL" : "PASS", "budget: Pepe's pushed record = the import", dd.slice(0, 8).join(", ") || "the same week, spent per group, settled and unsure ids");
      const differs = (imp.verify || {}).differs || [];
      add(differs.length ? "FAIL" : "PASS", "budget verify at the export = 0 diff", differs.length ? `differs on ${differs.join(", ")} (the flip refuses unless forced on exactly those)` : "0 on every group (at the import)");
    }
  } else {
    add("INFO", "budget drain", `not frozen (owner ${own.owner})`);
    add("INFO", "budget import = Pepe's export", own.owner === "site" ? `the site owns the week (hand-over ${k12(own.handover_key)})` : "not frozen");
  }
  let guaranteesAt = null;
  try { guaranteesAt = require(path.join(__dirname, "..", "casino", "mttbudget")).H2B_AT; } catch (e) { guaranteesAt = null; }
  add("INFO", "casino guarantees", `their start (casino/mttbudget.js) ${guaranteesAt ? isoZ(guaranteesAt) : "?"}${guaranteesAt ? (now >= guaranteesAt ? " (past)" : " (ahead)") : ""} · mtt_guarantees ${s.mttGuarantees || "off"}`);
  return out;
}
/** PO-4: the derived dual read + the weekly shadow audit (H2a gate 5: "PO-4's derived dual read clean on a Monday and the shadow
 *  audit = Pepe's"). -> [{level, check, detail}] */
function derivedChecks(s, now = Date.now()) {
  const out = [];
  const add = (level, check, detail) => out.push({ level, check, detail });
  const rows = (s.derived || []).filter((r) => /^D\d{4}-\d{2}-\d{2}$/.test(String(r.period)));      // the real days (a tagged rehearsal aside)
  const yesterday = utcDay(now - DAY_MS);
  if (!rows.length) add("INFO", "derived dual read recorded every day", "not running yet (no shadow:derived row)");
  else {
    // from the first derived row, or --since when that is later (review of PO-4: an older --since, e.g. H1's 2026-10-30, would
    // FAIL every day before PO-4 was deployed)
    const since = s.evidence && s.evidence.since ? s.evidence.since : null;
    const first = rows[0].period.slice(1);
    const from = since && /^\d{4}-\d{2}-\d{2}$/.test(since) && since > first ? since : first;
    const have = new Set(rows.map((r) => r.period.slice(1)));
    const days = [];
    for (let t = Date.parse(from + "T00:00:00Z"); utcDay(t) <= yesterday && days.length < 120; t += DAY_MS) days.push(utcDay(t));
    const missing = days.filter((d) => !have.has(d));
    const span = days.length ? `${days[0]}..${days[days.length - 1]}` : `(from ${from})`;
    add(missing.length ? "FAIL" : days.length ? "PASS" : "INFO", `derived dual read recorded every day ${span}`,
        missing.length ? `no row: ${missing.slice(0, 14).join(", ")}${missing.length > 14 ? ` (+${missing.length - 14})` : ""}` : days.length ? `${days.length} day(s)` : "no complete day yet");
    const fin = rows.filter((r) => r.ok !== null && r.ok !== undefined);
    if (!fin.length) add("INFO", "derived dual read clean", "no final row yet");
    else {
      const last = fin[fin.length - 1];
      if (!Number(last.ok)) add("FAIL", `derived dual read clean since -`, `${last.period} not clean: ${(last.blocking || []).slice(0, 6).join(" | ") || last.final || "?"}`);
      else {
        let i = fin.length - 1;
        while (i > 0 && Number(fin[i - 1].ok)) i--;
        const streak = fin.slice(i);
        const mondays = streak.map((r) => r.period.slice(1)).filter((d) => new Date(d + "T00:00:00Z").getUTCDay() === 1);
        add("PASS", `derived dual read clean since ${streak[0].period.slice(1)}`, `${streak.length} day(s) in a row, Mondays: ${mondays.join(", ") || "none yet"}`);
      }
    }
  }
  const sh = (s.epochAudits || []).filter((a) => a.via === "shadow");
  if (!sh.length) add("INFO", "shadow audit = Pepe's", "no shadow audit yet (it runs 10 min after Pepe settles a week)");
  else {
    const a = sh[sh.length - 1];
    const am = a.audit_match, dm = a.digest_match;
    const is = (m, v) => m !== null && m !== undefined && Number(m) === v;          // null = not compared yet
    const lvl = is(am, 0) || is(dm, 0) ? "FAIL" : is(am, 1) && is(dm, 1) && a.state === "final" ? "PASS" : "WARN";
    add(lvl, `shadow audit = Pepe's (${a.eid})`, `audit ${am === null || am === undefined ? "pending" : Number(am) ? "= Pepe's" : "differs"} · digest ${dm === null || dm === undefined ? "pending" : Number(dm) ? "= Pepe's" : "differs"} (${a.state})`);
  }
  add("INFO", "staking readers", s.readers === "policy_runs" ? "policy_runs (the treasury runs on the site)" : "Pepe's capital push (the treasury isn't live here)");
  return out;
}
/** Review of PO-2: the H1 evidence gates (plan section 4) - no evidence is a FAIL, never a PASS. -> [{level, check, detail}] */
function evidenceChecks(s) {
  const out = [];
  const add = (level, check, detail) => out.push({ level, check, detail });
  const ev = s.evidence;
  const span = ev.days.length ? `${ev.days[0]}..${ev.days[ev.days.length - 1]}` : `(no complete day since ${ev.from})`;
  const dirtyCounts = (x) => !!(x && x.max && Object.values(x.max).some((n) => Number(n) > 0));
  // gate 1: the mirror diff - checked AND empty every day (and not dirty today)
  const unchecked = ev.days.filter((d) => !ev.mirror[d] || !ev.mirror[d].max);
  const dirty = [...ev.days, ev.today].filter((d) => dirtyCounts(ev.mirror[d]));
  add(!ev.days.length || unchecked.length || dirty.length ? "FAIL" : "PASS", `mirror diff empty every day ${span}`,
      !ev.days.length ? "no complete day in the window - no evidence"
        : [unchecked.length ? `not checked: ${unchecked.join(", ")}` : "", dirty.map((d) => `${d}: ${JSON.stringify(ev.mirror[d].max)}`).join("; ")].filter(Boolean).join("; ")
          || `${ev.days.length} day(s) checked, all empty`);
  // gate 2: the dual read - every daily reader compared every day, and no difference
  const need = [];
  if (s.backends.capital.live) need.push("capital.cutoff");
  if (Object.values(s.engines).some((e) => e.mode && e.mode !== "off")) need.push("policy.source");
  if (s.push) need.push("funding.monetary");
  const by = {};
  for (const c of ev.dual) by[c.day + "|" + c.consumer] = c;
  const missing = [];
  for (const d of ev.days) for (const c of need) if (!(by[d + "|" + c] && Number(by[d + "|" + c].checks) > 0)) missing.push(`${d} ${c}`);
  // 1.99aom: H1 is done once the site owns the economy settings (policy_ownership cfg = site). The readers then read policy_cfg
  // and compare no push any more (policy/config.js capitalCfg / sourceView return before noteDual), so this H1 gate can never
  // record again - it is retired (INFO), never a FAIL. While Pepe owns the settings (or they are frozen for the hand-over) it
  // stands as before.
  const cfgOwn = (s.features || {}).cfg || {};
  if (cfgOwn.owner === "site") {
    const since = Number(cfgOwn.since) > 0 ? ` since ${new Date(Number(cfgOwn.since)).toISOString().slice(0, 16).replace("T", " ")}Z` : "";
    add("INFO", "H1 done (cfg=site): dual read retired",
        `the site owns the economy settings${since}${cfgOwn.handover_key ? ` (hand-over ${String(cfgOwn.handover_key).slice(0, 12)})` : ""}: its readers read policy_cfg and compare no push, so "dual read recorded every day" has nothing left to record`);
  } else {
    add(!ev.days.length || missing.length ? "FAIL" : "PASS", `dual read recorded every day ${span} (${need.join(", ") || "no daily reader expected"})`,
        !ev.days.length ? "no complete day in the window - no evidence"
          : missing.length ? `no comparison recorded: ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ` (+${missing.length - 20})` : ""}`
          : `${ev.dual.filter((c) => ev.days.includes(c.day)).reduce((t, c) => t + Number(c.checks), 0)} comparison(s)`);
  }
  const diffs = ev.dual.filter((c) => Number(c.diffs) > 0);
  add(diffs.length ? "FAIL" : "PASS", `dual read clean ${ev.from}..${ev.today} (today included)`,
      diffs.length ? diffs.map((c) => `${c.day} ${c.consumer}: ${c.diffs}`).join(", ") + " - see policy_cfg_dualread / the card" : "no difference");
  const other = ev.dual.filter((c) => !need.includes(c.consumer));
  if (other.length) add("INFO", "dual read, other readers", other.map((c) => `${c.day} ${c.consumer}: ${c.checks} check(s)`).join(", "));
  return out;
}

/** `--note "text"` or `--note=text` */
function noteArg(argv) {
  const eq = argv.find((a) => a.startsWith("--note="));
  if (eq) return eq.slice(7);
  const i = argv.indexOf("--note");
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : "";
}
/** PO-1 (T3): pause / resume from the shell (writes; policy/scheduler.setPause - one transaction, audited, admins alerted). */
async function pauseCmd(cmd, target, argv) {
  const actor = (argv.find((a) => a.startsWith("--actor=")) || "").slice(8).trim();
  if (!actor) throw new Error("say who is doing it: --actor=<name>");
  const ENG = ["treasury", "monetary", "burn"];
  const FEAT = ["cfg", "budget", "staking_ops", "loans_desk"];
  if (!target || !(target === "all" || target === "features" || ENG.includes(target) || FEAT.includes(target))) {
    throw new Error(`usage: node tools/policy-backend.js --actor=<who> ${cmd} <treasury|monetary|burn|all | cfg|budget|staking_ops|loans_desk|features> --note "why"`);
  }
  const note = String(noteArg(argv) || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (cmd === "pause" && note.length < 3) throw new Error('say why: --note "..." (every pause is logged and every admin is told)');
  if (target === "features" || FEAT.includes(target)) {
    // PO-2: a feature (policy_ownership.paused) - policy/config.setPause: one transaction, audited, admins alerted
    const PCF = require(path.join(__dirname, "..", "policy", "config"));
    const res = await PCF.setPause(target === "features" ? FEAT : [target], cmd === "pause", { by: `${actor} (cli)`.slice(0, 60), auditId: `cli:${actor}`.slice(0, 64), via: "cli", note: note || null });
    for (const r of res) console.log(r.unchanged ? `${r.feature}: already ${r.paused ? "paused" : "running"} - nothing changed` : `${r.feature}: ${r.paused ? "PAUSED" : "resumed"} by ${actor}`);
    return;
  }
  const SCH = require(path.join(__dirname, "..", "policy", "scheduler"));
  const res = await SCH.setPause(target === "all" ? ENG : [target], cmd === "pause", { by: `${actor} (cli)`.slice(0, 60), auditId: `cli:${actor}`.slice(0, 64), via: "cli", note: note || null });
  for (const r of res) {
    if (r.unchanged) console.log(`${r.engine}: already ${r.paused ? "paused" : "running"} - nothing changed`);
    else console.log(`${r.engine}: ${r.paused ? "PAUSED" : "resumed"} by ${actor}${r.released && r.released.length ? ` - may run late now: ${r.released.join(", ")}` : ""}`);
  }
}

/** The site's database is here (PO-1 review): ./myapp.db exists - checked BEFORE dbUtils loads (it would create an empty one).
 *  -> the absolute path; exits 2 when it isn't there. */
function siteDb(argv) {
  const dir = (argv.find((a) => a.startsWith("--dir=")) || "").slice(6);
  if (dir) process.chdir(path.resolve(dir));
  const db = path.join(process.cwd(), "myapp.db");
  if (!fs.existsSync(db)) {
    console.error(`no myapp.db in ${process.cwd()} - run it in the site directory (cd /home/PATV) or pass --dir=<folder with myapp.db>; nothing was done`);
    process.exit(2);
  }
  return db;
}
/** pause / resume write: only into the site's own database (its users - the admins the alert goes to - and policy_engines). */
async function requireSiteTables(db) {
  const names = new Set((await getQuery("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name));
  const missing = ["users", "policy_engines"].filter((t) => !names.has(t));
  if (missing.length) {
    console.error(`${db} has no ${missing.join(" / ")} table - is this the site's database? Nothing was paused or resumed.`);
    process.exit(2);
  }
}

// ── 1.99apm: the incentive week's hand-over (budget drain | import | verify | flip | export | smoke) ──
const arg = (argv, name) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const fmtN = (n) => (n === null || n === undefined ? "-" : Number(n).toLocaleString("en-US"));
function printLines(lines) { for (const l of lines) console.log(`${l.level.padEnd(4)}  ${l.check}: ${l.detail}`); }
/** The import's answer as the runbook shows it (section 4.3 of the hand-over notes: checks, writes, the per-group table). */
function printImport(r) {
  const v = r.verify || {};
  const ex = r.export || {};
  const head = r.dup ? `budget import ${k12(r.key)} (already imported at ${isoZ(r.at)} by ${r.by || "?"} - nothing written)` : `budget import ${k12(r.key)} (${r.dry_run ? "dry run" : "written"})`;
  console.log(head);
  if (r.dup) return;
  console.log(`  export   ${fmtN(ex.size)} bytes · taken ${isoZ(ex.at * 1000)} by ${ex.by || "?"} under the hold since ${ex.hold ? isoZ(Number(ex.hold.since) * 1000) : "-"} · bot ${ex.bot_version || "?"}`);
  console.log(`  checks   PASS size · PASS sha256 · PASS v2 · ${(r.checks || []).map(([n, d]) => `PASS ${n}${d ? ` (${d})` : ""}`).join(" · ")}`);
  const rows = r.rows || {};
  console.log(`  writes   incentive_weeks ${rows.weeks} · incentive_spends ${rows.spends} (absolute totals) · incentive_settled ${fmtN(rows.settled_new)} (uncounted markers; ${fmtN(rows.settled_kept)} already there)` +
              `${rows.replaced ? ` · replaced ${k12(rows.replaced.key)} (${rows.replaced.spends} rows, ${rows.replaced.settled} markers)` : ""} · policy_handovers 1 · points rows 0 · balances unchanged`);
  console.log(`  week ${v.week} at the export (${isoZ(ex.at * 1000)}, incentive pool ${fmtN((v.balance || {}).site)}${(v.balance || {}).site !== (v.balance || {}).pepe ? ` - Pepe's ${fmtN((v.balance || {}).pepe)}` : ""}):`);
  console.log(`    ${"group".padEnd(13)}${"budget".padStart(13)}${"spent".padStart(13)}${"remaining".padStart(13)}${"Pepe's remaining".padStart(19)}${"diff".padStart(9)}`);
  for (const [g, x] of Object.entries(v.values || {})) {
    const d = (v.diff || {})[g] || {};
    const diff = d.budget || d.spent || d.remaining ? `${d.budget ? "b" + d.budget + " " : ""}${d.spent ? "s" + d.spent + " " : ""}${d.remaining ? d.remaining : ""}`.trim() : "0";
    console.log(`    ${g.padEnd(13)}${fmtN(x.site.budget).padStart(13)}${fmtN(x.site.spent).padStart(13)}${fmtN(x.site.remaining).padStart(13)}${fmtN(x.pepe.remaining).padStart(19)}${diff.padStart(9)}`);
  }
  console.log(`  closed weeks  ${(v.weeks || []).slice(1).join(" · ") || "-"} (spent per group in the verify record)`);
  console.log(r.dry_run ? "  -> nothing written (dry run)" : `  -> next: budget verify, then the flip (budget flip --key=${r.key} --check)`);
}
async function budgetCmd(sub, argv, db) {
  const BH = require(path.join(__dirname, "..", "policy", "budgethandover"));
  const actor = (arg(argv, "actor") || "").trim();
  const fail = (e) => {
    if (e && e.code && e.status) { console.error(`REFUSED ${e.code}: ${e.message}`); return e.status >= 500 ? 1 : 2; }
    throw e;
  };
  if (sub === "drain") {
    const d = await BH.drain();
    printLines(d.lines);
    console.log(`drain: ${d.ok ? "PASS" : "FAIL"}`);
    return d.ok ? 0 : 1;
  }
  if (sub === "verify") {
    try {
      const v = await BH.verifyBudget({ key: arg(argv, "key") });
      printLines(v.lines);
      console.log(`verify ${k12(v.key)} (${v.state}): ${v.ok ? "PASS" : "FAIL"}`);
      return v.ok ? 0 : 1;
    } catch (e) { return fail(e); }
  }
  if (sub === "export") {
    const out = arg(argv, "out");
    if (!out) throw new Error("usage: budget export --out=<file>");
    try {
      const ex = await BH.exportNow({ actor: actor || "operator" });
      fs.writeFileSync(path.resolve(out), ex.text, "ascii");
      console.log(`budget export (what a rollback would hand back now): ${path.resolve(out)} · ${fmtN(ex.size)} bytes · sha256 ${ex.sha} · week ${ex.p.week.id} · ${ex.p.weeks.length} closed week(s) · ${ex.p.counts.settled} settled claim(s) - nothing changed`);
      return 0;
    } catch (e) { return fail(e); }
  }
  if (sub === "smoke") {
    const since = Number(arg(argv, "since"));
    if (!Number.isFinite(since) || since <= 0) throw new Error("usage: budget smoke --since=<unix seconds of the flip>");
    const r = await BH.smokeLines({ since });
    printLines(r.lines);
    console.log(`smoke: ${r.ok ? "no FAIL" : "FAIL"}`);
    return r.ok ? 0 : 1;
  }
  if (sub === "import") {
    const file = arg(argv, "file"), sha = arg(argv, "sha"), size = arg(argv, "size");
    if (!file || !sha || !size) throw new Error("usage: --actor=<an owner login> budget import --file=<export> --sha=<64 hex> --size=<bytes> [--dry-run] [--force --note \"why\"]");
    const dryRun = argv.includes("--dry-run");
    if (!actor) throw new Error("say who is doing it: --actor=<an owner login> (any name for a --dry-run)");
    if (!dryRun) await requireSiteTables(db);
    let bytes;
    try { bytes = fs.readFileSync(path.resolve(file)); } catch (e) { throw new Error(`can't read ${file}: ${e.message}`); }
    try {
      const r = await BH.importBudget({ text: bytes, sha: String(sha).toLowerCase(), size: Number(size), actor, dryRun, force: argv.includes("--force"), note: noteArg(argv) || null });
      printImport(r);
      return 0;
    } catch (e) { return fail(e); }
  }
  if (sub === "flip") {
    const key = arg(argv, "key");
    if (!key) throw new Error("usage: --actor=<an owner login> budget flip --key=<sha> --note \"why\" [--check] [--force=<group,group>]");
    const check = argv.includes("--check");
    const force = (arg(argv, "force") || "").split(",").map((x) => x.trim()).filter(Boolean);
    let who = actor || "check";
    try {
      if (!check) {
        await requireSiteTables(db);
        who = await require(path.join(__dirname, "..", "policy", "handover")).ownerActor(actor);
        if (String(noteArg(argv) || "").trim().length < 3) throw new Error('say why: --note "..." (the flip is logged with it and every admin is told)');
      }
      const r = await BH.flipBudget({ key, actor: `${who} (cli)`.slice(0, 60), auditId: `cli:${who}`, via: "cli", note: noteArg(argv) || null, check, force });
      for (const c of r.checks || []) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.code}: ${c.detail}`);
      if (check) { console.log(r.dup ? "flip: already done (dup)" : `flip --check: ${r.ok ? "every check PASS - nothing written" : "REFUSED - nothing written"}`); return r.ok ? 0 : 2; }
      console.log(r.dup ? "flip: already done (dup)" : `flip: done - the site owns the week ${r.week} (hand-over ${k12(r.key)})${r.forced && r.forced.length ? ` FORCED on ${r.forced.join(", ")}` : ""}` +
                  ` · claims to sweep: incentives ${r.claims.incentives.n} (${fmtN(r.claims.incentives.sum)} PAT), flash ${r.claims.flash.n}`);
      return 0;
    } catch (e) {
      if (e && e.code && e.status) {
        for (const c of ((e.extra || {}).checks) || []) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.code}: ${c.detail}`);
        console.error(`flip: REFUSED ${e.code}: ${e.message}`);
        return e.status >= 500 ? 1 : 2;
      }
      throw e;
    }
  }
  throw new Error("usage: node tools/policy-backend.js budget <drain|import|verify|flip|export|smoke> (see the header)");
}

async function main() {
  const argv = process.argv.slice(2);
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--note") { i++; continue; }
    if (!argv[i].startsWith("--")) words.push(argv[i]);
  }
  const [cmd = "status", target] = words;
  const sinceArg = (argv.find((a) => a.startsWith("--since=")) || "").slice(8) || null;
  const db = siteDb(argv);
  if (cmd === "budget") {                            // 1.99apm: the incentive week's hand-over tools
    const code = await budgetCmd(target, argv, db);
    await require(path.join(__dirname, "..", "policy", "budgethandover")).flushAlerts();
    process.exit(code);
  }
  if (cmd === "pause" || cmd === "resume") {
    await requireSiteTables(db);
    await pauseCmd(cmd, target, argv);
    tables = null;                                   // the pause created the policy tables if this site never had them
    printStatus(await gather());
    process.exit(0);
  }
  if (!["status", "preflight"].includes(cmd)) throw new Error('usage: node tools/policy-backend.js [status|preflight]   (read-only) | --actor=<who> pause|resume <engine|all|feature|features> --note "why"');
  const s = await gather({ since: sinceArg });
  const pfOpts = { budget: argv.includes("--for=budget"), requireGuard: argv.includes("--require-guard") };
  if (process.argv.includes("--json")) { console.log(JSON.stringify(cmd === "preflight" ? preflight(s, pfOpts) : s, null, 2)); process.exit(0); }
  if (cmd === "status") { printStatus(s); process.exit(0); }
  const res = preflight(s, pfOpts);
  for (const r of res) console.log(`${r.level.padEnd(4)}  ${r.check}: ${r.detail}`);
  const fails = res.filter((r) => r.level === "FAIL").length;
  console.log(fails ? `\npreflight: ${fails} FAIL - not ready` : "\npreflight: the site's half is ready (now Pepe's: !econ policy status)");
  process.exit(fails ? 1 : 0);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { gather, preflight, printStatus, evidenceChecks, evidenceDays, versionOf, siteVersion, derivedChecks, budgetChecks, budgetHandoverChecks, siteOwnedDays,
                   budgetStatusLine, budgetCmd };
