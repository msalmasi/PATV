// policy/budgethandover.js - the incentive week's hand-over between Pepe and the site (1.99apm): the tools that move the week
// record (policy/budget.js) from Pepe to the site and back, each step one dbUtils.tx, every step audited. Nothing here runs by
// itself: with no budget row on the site (owner = pepe) and no report from Pepe, every route answers and no table changes.
//
//   freeze        POST /api/policy/bot/handover/freeze {feature: "budget", on}   (policy/handover.js calls freeze() here)
//                 pepe <-> cutting. While "cutting" the site behaves as Pepe-owned everywhere (/spend 423, website grants book
//                 claims for Pepe, the engines read his pushed week) - his own week record stays the week until the flip.
//   report        POST /api/policy/bot/budget/report      Pepe's state while he is held / on (stored in policy_meta, moves nothing)
//   drain         drainLines(): the site's read of everything that must be quiet before the export (also the flip's and the
//                 preflight's)
//   import        importBudget(): Pepe's export (v2) -> incentive_weeks, incentive_spends as ABSOLUTE per-group totals (keys
//                 import:<sha12>:<eid>:<grp>), his settled claim ids as uncounted markers, policy_handovers - one tx, idempotent
//                 by sha, a dry run that rolls the same writes back
//   verify        verifyBudget(): per group budget / spent / remaining at the export's instant = Pepe's, and the week now
//   flip          flipBudget(): cutting -> site with the import's key, only when every check passes (an owner: /admin with the
//                 password, or the shell tool). Then the legacy claim sweep (budget.sweepLegacyClaims) settles the claims booked
//                 before it, and Pepe follows (his report answer names the key)
//   rollback      rollbackBudget() step 1: site -> cutting + return_sha, the site's week as absolute totals (built in the same tx);
//                 step 2 {confirm_sha}: once Pepe's push carries those totals, -> pepe and the returned weeks retired (their spend
//                 rows status 'returned', their settled rows uncounted markers) so the week can be handed over again; cancel
//   smoke         smokeLines(): the reads after the flip (a keyed spend paid once, a website claim settled in one tx, a gang tick)
// No new table: policy_meta (budget_freeze, budget_pepe, budget_pepe_days, budget_import, budget_flip:<key>, budget_return:<key>,
// returned:budget), policy_handovers (feature budget = an import, budget_return = a hand-back), incentive_*.
"use strict";
const crypto = require("crypto");
const { runQuery, getQuery, tx } = require("../dbUtils");
const C = require("./core");
const E = require("./engines");

const PC = () => require("./config");
const B = () => require("./budget");
const H = () => require("./handover");
const S = () => require("./source");

const KEY_RE = /^[0-9a-f]{64}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const BLOB_MAX = 16 * 1024 * 1024;
const REPORT_MAX = 32 * 1024;
const REPORT_FRESH_FLIP_S = 120;
const REPORT_FRESH_IMPORT_S = 300;
const DAYS_KEPT = 30;
const IMPORT_PREFIX = "import:";
const RETURN_PREFIX = "return:";
const RESERVED_PREFIXES = [IMPORT_PREFIX, RETURN_PREFIX];
const MAX_WEEKS = 13;                         // Pepe's current week + the 12 he keeps
const GROUPS = E.GROUPS;

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const str = (v, n) => (v === undefined || v === null || v === "" ? null : String(v).slice(0, n));
const int = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0; };
const hex64 = (v) => (typeof v === "string" && KEY_RE.test(v) ? v : null);
const k12 = (k) => String(k || "").slice(0, 12);
const iso = (ms) => (ms ? new Date(Number(ms)).toISOString().replace(/\.\d{3}Z$/, "Z") : "-");
const hhmm = (ms) => (ms ? new Date(Number(ms)).toISOString().slice(11, 19) + "Z" : "-");
const parse = (s, d = null) => { if (s === null || s === undefined) return d; try { const v = JSON.parse(s); return v === null || v === undefined ? d : v; } catch (e) { return d; } };
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const sizeOf = (x) => (Array.isArray(x) ? x.length : isObj(x) ? Object.keys(x).length : 0);
const fmt = (n) => (n === null || n === undefined ? "-" : Number(n).toLocaleString("en-US"));
const nowMs = () => Math.round(C.nowMs());
const sixty = (ms) => Math.floor(Number(ms) / 1000);

/** A refusal: an HTTP status, a code and the words - nothing was written. */
class Refuse extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || null; }
}
const refuse = (status, code, message, extra) => new Refuse(status, code, message, extra);

/** Canonical JSON: keys sorted, `,` / `:` separators, no spaces, ASCII only (\uXXXX escapes) - Pepe's export_text. */
const asciiJson = (s) => JSON.stringify(String(s)).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
function canon(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error("canon: not a finite number"); return JSON.stringify(v); }
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "string") return asciiJson(v);
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return "{" + keys.map((k) => asciiJson(k) + ":" + canon(v[k])).join(",") + "}";
}

/** The freeze / flip / rollback-start window: never 03:00-05:00 UTC (the daily runs) or Sunday 20:00 - Monday 05:00 UTC (the week's
 *  boundary). -> the reason, or null when outside it. */
function windowWhy(ms = nowMs()) {
  const d = new Date(ms);
  const h = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  const wd = d.getUTCDay();
  if (h >= 3 && h < 5) return "within an hour of the 04:00 UTC runs (03:00-05:00 UTC)";
  if ((wd === 0 && h >= 20) || (wd === 1 && h < 5)) return "between Sunday 20:00 and Monday 05:00 UTC (the week's boundary)";
  return null;
}
/** A week id -> its start (s) at the epoch hour. */
function weekStartOf(eid, hour) {
  const m = /^W(\d{4}-\d{2}-\d{2})$/.exec(String(eid || ""));
  if (!m) return null;
  return Date.parse(m[1] + "T00:00:00Z") / 1000 + Math.trunc(hour) * 3600;
}

// ── reading the state (SELECTs only: the preflight runs it on prod; a missing table reads as empty) ──
function guardedQ(get = getQuery) {
  let names = null;
  return async (sql, params = [], table = null) => {
    if (table) {
      if (!names) names = new Set((await get("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name));
      if (!names.has(table)) return [];
    }
    return get(sql, params);
  };
}
async function metaOf(q, key) {
  const r = (await q("SELECT value FROM policy_meta WHERE key = ?", [key], "policy_meta"))[0];
  return r ? parse(r.value, null) : null;
}
/**
 * Everything the drain, the flip's checks, the preflight and the panel read. `full`: also the live import's blob (its export).
 * -> {own, cfgOwner, engines, poolsLive, fedLive, freeze, pepe, pepeDays, imports, imp, export, flips, moving, effectsOpen, docs,
 *     claims, ownRows, settledOpen, now}
 */
async function readState({ q = guardedQ(), full = true, now = nowMs() } = {}) {
  const st = { now };
  const own = (await q("SELECT * FROM policy_ownership WHERE feature = 'budget'", [], "policy_ownership"))[0] || null;
  st.own = Object.assign({ feature: "budget", owner: "pepe", paused: 0, since: null, by: null, handover_key: null, note: null, return_sha: null, return_at: null }, own || {});
  st.own.paused = st.own.paused ? 1 : 0;
  st.cfgOwner = ((await q("SELECT owner FROM policy_ownership WHERE feature = 'cfg'", [], "policy_ownership"))[0] || {}).owner || "pepe";
  st.engines = {};
  for (const e of ["treasury", "monetary", "burn"]) st.engines[e] = { mode: "off", paused: 0 };
  for (const r of await q("SELECT * FROM policy_engines", [], "policy_engines")) st.engines[r.engine] = { mode: r.mode, paused: r.paused ? 1 : 0 };
  const live = async (table) => { const r = (await q(`SELECT value FROM ${table} WHERE key = 'live'`, [], table))[0]; return !!(r && parse(r.value, false)); };
  st.poolsLive = await live("pools_meta");
  st.fedLive = await live("fed_meta");
  st.freeze = await metaOf(q, "budget_freeze");
  st.pepe = await metaOf(q, "budget_pepe");
  st.pepeDays = (await metaOf(q, "budget_pepe_days")) || { guard: {}, on: [] };
  st.returned = await metaOf(q, "returned:budget");
  st.lastImport = await metaOf(q, "budget_import");
  st.imports = (await q("SELECT key, state, size, verify, by, created, imported_at FROM policy_handovers WHERE feature = 'budget' ORDER BY created DESC, rowid DESC LIMIT 20", [], "policy_handovers"))
    .map((r) => Object.assign(r, { verify: parse(r.verify, {}) }));
  st.imp = st.imports.find((r) => r.state === "imported") || null;
  st.export = null;
  if (st.imp && full) {
    const b = (await q("SELECT blob FROM policy_handovers WHERE key = ?", [st.imp.key], "policy_handovers"))[0];
    st.export = b ? parse(b.blob, null) : null;
  }
  st.flips = {};
  for (const r of await q("SELECT key, value FROM policy_meta WHERE key LIKE 'budget_flip:%'", [], "policy_meta")) st.flips[r.key.slice("budget_flip:".length)] = parse(r.value, {});
  st.returns = {};
  for (const r of await q("SELECT key, value FROM policy_meta WHERE key LIKE 'budget_return:%'", [], "policy_meta")) st.returns[r.key.slice("budget_return:".length)] = parse(r.value, {});
  st.moving = await q("SELECT key FROM policy_runs WHERE state = 'moving'", [], "policy_runs");
  st.effectsOpen = Number(((await q("SELECT COUNT(*) AS n FROM policy_effects WHERE acked_at IS NULL", [], "policy_effects"))[0] || {}).n) || 0;
  const d = (await q("SELECT doc, rev, updated FROM econ_docs WHERE name = 'econ_treasury'", [], "econ_docs"))[0];
  st.docs = d ? { treasury: parse(d.doc, null), rev: Number(d.rev) || 0, updated: Number(d.updated) || 0 } : null;
  st.claims = { incentives: { n: 0, sum: 0, oldest: null }, flash: { n: 0, sum: 0, oldest: null } };
  for (const r of await q(`SELECT CASE WHEN flow LIKE 'incentives:%' THEN 'incentives' ELSE 'flash' END AS kind, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS t, MIN(created) AS oldest
                           FROM reserve_claims WHERE settled = 0 AND COALESCE(queued, 0) = 0 AND (flow LIKE 'incentives:%' OR flow LIKE 'flash:%') GROUP BY kind`, [], "reserve_claims")) {
    st.claims[r.kind] = { n: Number(r.n) || 0, sum: Number(r.t) || 0, oldest: r.oldest || null };
  }
  const own2 = (await q(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS t FROM incentive_spends WHERE status = 'paid' AND grp IS NOT NULL AND key NOT LIKE 'import:%'`, [], "incentive_spends"))[0] || {};
  const own3 = (await q("SELECT COUNT(*) AS n FROM incentive_settled WHERE grp IS NOT NULL", [], "incentive_settled"))[0] || {};
  st.ownRows = { spends: Number(own2.n) || 0, spent: Number(own2.t) || 0, settled: Number(own3.n) || 0 };
  // claims Pepe settled (his pushed record) that are still open here: the sweep closes each without counting it again
  st.settledOpen = 0;
  const settledIds = st.docs && st.docs.treasury && isObj(st.docs.treasury.settled) ? Object.keys(st.docs.treasury.settled) : [];
  if (settledIds.length) {
    const open = await q("SELECT claimId FROM reserve_claims WHERE settled = 0 AND flow LIKE 'incentives:%'", [], "reserve_claims");
    const set = new Set(settledIds);
    st.settledOpen = open.filter((r) => set.has(String(r.claimId))).length;
  }
  return st;
}
const reportAge = (st) => (st.pepe && st.pepe.received_at ? Math.max(0, Math.round((st.now - Number(st.pepe.received_at)) / 1000)) : null);
const liveImport = (st) => (st.imp ? st.imp.key : null);
const flippedNotReturned = (st, key) => !!(st.flips[key] && !st.flips[key].returned_at);

// ── Pepe's report ──
function cleanItems(list) {
  return (Array.isArray(list) ? list : []).slice(0, 40).map((x) => (Array.isArray(x) ? [String(x[0] === undefined ? "" : x[0]).slice(0, 40), int(x[1]), x[2] === true] : null)).filter(Boolean);
}
function cleanReport(b) {
  const hold = isObj(b.hold) ? { on: b.hold.on === true, since: int(b.hold.since), by: str(b.hold.by, 60), why: str(b.hold.why, 20), state: str(b.hold.state, 20) } : null;
  const ex = isObj(b.export) ? { sha: hex64(b.export.sha), size: int(b.export.size), at: int(b.export.at), week_digest: hex64(b.export.week_digest) } : null;
  const drain = isObj(b.drain) ? { ok: b.drain.ok === true, at: int(b.drain.at), docs_at: int(b.drain.docs_at), items: cleanItems(b.drain.items) } : null;
  const guard = { total: 0, days: {} };
  if (isObj(b.guard)) {
    guard.total = int(b.guard.total);
    for (const [d, m] of Object.entries(isObj(b.guard.days) ? b.guard.days : {}).slice(0, 31)) {
      if (!DAY_RE.test(d) || !isObj(m)) continue;
      guard.days[d] = {};
      for (const [k, n] of Object.entries(m).slice(0, 40)) guard.days[d][String(k).slice(0, 40)] = int(n);
    }
  }
  const ret = isObj(b.ret) ? { sha: hex64(b.ret.sha), applied: b.ret.applied === true, confirmed: b.ret.confirmed === true } : null;
  return { v: int(b.v), at: int(b.at), version: str(b.version, 40), mode: str(b.mode, 12), switch: b.switch === true ? true : b.switch === "cutting" ? "cutting" : false,
           hold, export: ex, exports: (Array.isArray(b.exports) ? b.exports : []).map(hex64).filter(Boolean).slice(-50), week_digest: hex64(b.week_digest),
           week_changed_at: int(b.week_changed_at), drain, held: int(b.held), outbox: int(b.outbox), unknown: int(b.unknown), hold_refusals: int(b.hold_refusals),
           guard, on_days: (Array.isArray(b.on_days) ? b.on_days : []).filter((d) => DAY_RE.test(String(d))).map(String).slice(-31), ret };
}
/** In the caller's transaction: Pepe's latest report + the per-day merge (30 days kept). */
async function storeReport(rep, at = nowMs()) {
  await C.setMeta("budget_pepe", Object.assign({}, rep, { received_at: at }));
  const days = (await C.meta("budget_pepe_days")) || { guard: {}, on: [] };
  const guard = isObj(days.guard) ? days.guard : {};
  for (const [d, m] of Object.entries(rep.guard.days || {})) guard[d] = m;
  const on = new Set(Array.isArray(days.on) ? days.on : []);
  for (const d of rep.on_days || []) on.add(d);
  const keep = (list) => list.sort().slice(-DAYS_KEPT);
  const gk = keep(Object.keys(guard));
  await C.setMeta("budget_pepe_days", { guard: Object.fromEntries(gk.map((d) => [d, guard[d]])), on: keep([...on]), updated: at });
}
async function claimsOpen() {
  const out = { incentives: { n: 0, sum: 0 }, flash: { n: 0, sum: 0 } };
  for (const r of await getQuery(`SELECT CASE WHEN flow LIKE 'incentives:%' THEN 'incentives' ELSE 'flash' END AS kind, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS t
                                  FROM reserve_claims WHERE settled = 0 AND COALESCE(queued, 0) = 0 AND (flow LIKE 'incentives:%' OR flow LIKE 'flash:%') GROUP BY kind`).catch(() => [])) {
    out[r.kind] = { n: Number(r.n) || 0, sum: Number(r.t) || 0 };
  }
  return out;
}
/** POST /api/policy/bot/budget/report. Stores Pepe's state; moves nothing. -> what Pepe follows (the owner, the key, the import). */
async function report(b) {
  await PC().init(); await C.init();
  const size = Buffer.byteLength(JSON.stringify(b || {}), "utf8");
  if (size > REPORT_MAX) throw refuse(413, "too_big", `a report is at most ${REPORT_MAX} bytes`);
  const rep = cleanReport(b || {});
  return tx(async () => {
    await storeReport(rep);
    const own = (await PC().ownership()).budget;
    const imp = (await getQuery("SELECT key FROM policy_handovers WHERE feature = 'budget' AND state = 'imported' ORDER BY created DESC, rowid DESC LIMIT 1"))[0];
    const fz = await C.meta("budget_freeze");
    return { ok: true, owner: own.owner, paused: !!own.paused, handover_key: own.handover_key || null, return_sha: own.return_sha || null,
             import_key: imp ? imp.key : null, frozen_since: own.owner === "cutting" && fz ? sixty(fz.at) : null, claims: await claimsOpen() };
  });
}

// ── the freeze (the site's half; Pepe holds his side first) ──
async function readiness(st) {
  const out = [];
  if (st.engines.treasury.mode !== "live" || st.engines.monetary.mode !== "live") out.push(["not_ready", "the engines run on publicaccess.tv first (treasury and monetary live)"]);
  if (st.cfgOwner !== "site") out.push(["not_ready", "the economy settings are on publicaccess.tv first"]);
  if (!st.poolsLive) out.push(["not_ready", "the pools aren't live on the site"]);
  if (!st.fedLive) out.push(["not_ready", "the Fed's books aren't live on the site (flash claims need them)"]);
  return out;
}
async function freeze(b, actor) {
  await PC().init();
  await require("../adminaudit").init();
  const on = b.on !== false;
  const note = str(b.note, 300);
  const r = await tx(async () => {
    const own = (await PC().ownership()).budget;
    if (on) {
      if (own.owner === "cutting") return { ok: true, dup: true, owner: "cutting" };
      if (own.owner === "site") throw refuse(409, "site_owned", "the budget is the site's - nothing to freeze");
      const st = await readState({ q: guardedQ(), full: false });
      const nr = await readiness(st);
      if (nr.length) throw refuse(409, nr[0][0], nr.map((x) => x[1]).join("; "));
      if (own.paused) throw refuse(409, "paused", "the budget is paused - resume it first");
      const w = windowWhy();
      if (w) throw refuse(409, "window", `not ${w}`);
      await PC().putOwner("budget", "cutting", { by: actor, note: note || "frozen for the hand-over" });
      const t = nowMs();
      await C.setMeta("budget_freeze", { since: (await PC().ownership()).budget.since, at: t, wall: Date.now(), by: actor });
    } else {
      if (own.owner === "pepe") return { ok: true, dup: true, owner: "pepe" };
      if (own.owner === "site") throw refuse(409, "site_owned", "the budget is the site's - roll it back instead");
      if (own.return_sha) throw refuse(409, "returning", "a rollback is in progress - finish it (confirm) or cancel it");
      await PC().putOwner("budget", "pepe", { by: actor, note: note || "unfrozen" });
    }
    await C.audit({ by: actor, via: "handover", engine: "feature:budget", old: own.owner, new: on ? "cutting" : "pepe", note: note || (on ? "freeze" : "unfreeze") });
    await H().audit(actor, on ? "freeze" : "unfreeze", { feature: "budget" });
    return { ok: true, owner: on ? "cutting" : "pepe", was: own.owner };
  });
  await PC().refresh().catch(() => {});
  return r;
}

// ── the drain (read-only; also the flip's and the preflight's) ──
/** -> [{level: PASS|FAIL|WARN|INFO, check, detail}] for the state `st` (readState). */
function drainLines(st) {
  const out = [];
  const add = (level, check, detail) => out.push({ level, check, detail });
  const own = st.own;
  const cutting = own.owner === "cutting" && !own.return_sha;
  const fz = st.freeze || {};
  add(cutting ? "PASS" : "FAIL", "budget frozen on the site",
      cutting ? `cutting since ${iso(own.since)} by ${own.by || "?"}` : `owner ${own.owner}${own.return_sha ? " (being handed back)" : ""} - freeze it first (!econ policy freeze budget confirm)`);
  const p = st.pepe;
  const age = reportAge(st);
  const held = p && p.hold && p.hold.on && p.hold.state === "frozen";
  const fresh = age !== null && age <= REPORT_FRESH_FLIP_S;
  add(p && held && fresh && p.switch === false ? "PASS" : "FAIL", "Pepe's report",
      !p ? "none yet (Pepe reports every 30 s while held)"
         : `${age} s old · hold ${p.hold ? `${p.hold.state || "?"} since ${hhmm(p.hold.since * 1000)} by ${p.hold.by || "?"}` : "none"} · switch ${p.switch} · version ${p.version || "?"}` +
           (!fresh ? ` - older than ${REPORT_FRESH_FLIP_S} s` : "") + (!held ? " - not held (frozen)" : ""));
  const dr = p && p.drain;
  const drOk = !!(dr && dr.ok && p.hold && dr.at >= int(p.hold.since));
  add(drOk ? "PASS" : "FAIL", "Pepe's drain",
      !dr ? "not run yet (!econ policy drain budget)"
          : `${dr.ok ? "PASS" : "NOT drained"} at ${hhmm(dr.at * 1000)}: ${dr.items.map(([n, c, ok]) => `${ok ? "" : "FAIL "}${n} ${fmt(c)}`).join(" · ") || "-"}` +
            (dr.ok && !drOk ? " - taken before this hold" : ""));
  add(st.moving.length ? "FAIL" : "PASS", "no policy run moving", st.moving.map((r) => r.key).join(", ") || "none");
  add(st.effectsOpen ? "FAIL" : "PASS", "policy effects for Pepe", `${st.effectsOpen} open`);
  const doc = st.docs;
  const fzWall = Number(fz.wall || fz.at) || 0;                     // econ_docs.updated is the wall clock
  const pushed = doc && fzWall && doc.updated >= fzWall;
  const same = pushed && p && int(p.week_changed_at) * 1000 <= doc.updated;
  add(pushed && same ? "PASS" : "FAIL", "Pepe's econ_treasury pushed after the freeze and still the same since",
      !doc ? "never pushed" : `pushed ${iso(doc.updated)}${fzWall ? `, frozen ${iso(fzWall)}` : ""}` +
        (!pushed ? " - not since the freeze (the drain's docs push)" : !same ? ` - Pepe's week changed after it (${iso(int(p && p.week_changed_at) * 1000)})` : ""));
  add(st.settledOpen ? "WARN" : "PASS", "claims Pepe settled that are still open here",
      `${st.settledOpen} (each would be closed by the sweep without being counted again)`);
  add("INFO", "website claims waiting", `incentives ${st.claims.incentives.n} (${fmt(st.claims.incentives.sum)} PAT), flash ${st.claims.flash.n} (${fmt(st.claims.flash.sum)} PAT) - settled by the site after the flip`);
  add("INFO", "incentive_spends rows of the site's own", `${st.ownRows.spends} counted spend(s), ${st.ownRows.settled} counted settled claim(s)`);
  return out;
}
const linesPass = (lines) => !lines.some((l) => l.level === "FAIL");
/** The tables every step uses (each step also calls it): the config store's, the policy core's, the week's. */
async function init() { await PC().init(); await C.init(); await B().init(); }
async function drain() {
  const st = await readState({ full: false });
  const lines = drainLines(st);
  return { ok: linesPass(lines), lines, state: st };
}

// ── the export's checks (the import's and the flip's) ──
const WEEK_FIELDS = ["share", "release_per_day"];
const nullNum = (v) => (v === null || v === undefined || v === "" ? null : int(v));
/** The fields of Pepe's pushed record that differ from the export (the week, its spent per group, share, the settled / unsure ids). */
function docsDiff(exTreasury, pushed) {
  if (!isObj(pushed)) return ["no econ_treasury pushed"];
  const out = [];
  const a = exTreasury.week || {}, b = isObj(pushed.week) ? pushed.week : {};
  if (String(a.id || "") !== String(b.id || "")) out.push(`week.id ${b.id || "-"} / ${a.id || "-"}`);
  for (const g of GROUPS) if (int((a.spent || {})[g]) !== int((b.spent || {})[g])) out.push(`week.spent.${g} ${int((b.spent || {})[g])} / ${int((a.spent || {})[g])}`);
  for (const f of WEEK_FIELDS) if (nullNum(a[f]) !== nullNum(b[f])) out.push(`week.${f}`);
  const ids = (x) => new Set(isObj(x) ? Object.keys(x) : Array.isArray(x) ? x.map(String) : []);
  for (const f of ["settled", "unsure"]) {
    const x = ids(exTreasury[f]), y = ids(pushed[f]);
    const only = [...x].filter((i) => !y.has(i)).length + [...y].filter((i) => !x.has(i)).length;
    if (only) out.push(`${f} (${only} id(s) in one only)`);
  }
  return out;
}
/** The export's weeks: [current, ...closed] as {id, spent, share, release_per_day}. Throws E_FORMAT on a bad / duplicate week. */
function weeksOf(p) {
  const t = p.econ_treasury;
  const list = [t.week].concat(Array.isArray(t.weeks) ? t.weeks : []);
  const seen = new Set();
  const out = [];
  for (const w of list) {
    if (!isObj(w) || !/^W\d{4}-\d{2}-\d{2}$/.test(String(w.id || ""))) throw refuse(400, "E_FORMAT", "not a budget export v2: econ_treasury weeks (an id)");
    if (seen.has(w.id)) throw refuse(400, "E_FORMAT", `not a budget export v2: week ${w.id} twice`);
    seen.add(w.id);
    if (w.spent !== undefined && !isObj(w.spent)) throw refuse(400, "E_FORMAT", `not a budget export v2: ${w.id}.spent`);
    out.push({ id: w.id, spent: Object.fromEntries(GROUPS.map((g) => [g, Math.max(0, int((w.spent || {})[g]))])), share: nullNum(w.share), release_per_day: nullNum(w.release_per_day) });
  }
  if (out.length > MAX_WEEKS + 2) throw refuse(400, "E_FORMAT", `not a budget export v2: ${out.length} weeks`);
  return out;
}
function checkFormat(p) {
  const bad = (f) => refuse(400, "E_FORMAT", `not a budget export v2: ${f}`);
  if (!isObj(p)) throw bad("not a JSON object");
  if (p.v !== 2) throw bad(`v ${JSON.stringify(p.v)}`);
  if (p.feature !== "budget") throw bad(`feature ${JSON.stringify(p.feature)}`);
  for (const f of ["at", "balance", "hour"]) if (!Number.isSafeInteger(p[f])) throw bad(f);
  if (!Number.isFinite(Number(p.balance_at)) || p.balance_at === null) throw bad("balance_at");
  if (!KEY_RE.test(String(p.week_digest || ""))) throw bad("week_digest");
  if (!isObj(p.econ_treasury) || !isObj(p.econ_treasury.week)) throw bad("econ_treasury.week");
  if (!isObj(p.econ_treasury.settled) && p.econ_treasury.settled !== null && p.econ_treasury.settled !== undefined) throw bad("econ_treasury.settled");
  if (!isObj(p.econ_monetary)) throw bad("econ_monetary");
  if (!isObj(p.groups)) throw bad("groups");
  if (!isObj(p.counts)) throw bad("counts");
  if (!isObj(p.pending)) throw bad("pending");
  if (p.hold !== null && !isObj(p.hold)) throw bad("hold");
  if (p.docs !== null && !isObj(p.docs)) throw bad("docs");          // null: an export taken outside a hold (E_NOT_HELD next)
  for (const g of Object.keys(p.groups)) {
    const x = p.groups[g];
    if (!isObj(x) || !Number.isSafeInteger(x.budget) || !Number.isSafeInteger(x.spent) || !Number.isSafeInteger(x.remaining)) throw bad(`groups.${g}`);
  }
  weeksOf(p);
}
function checkCounts(p) {
  const t = p.econ_treasury, m = p.econ_monetary, c = p.counts;
  const want = { weeks: sizeOf(t.weeks), days: sizeOf(t.days), settled: sizeOf(t.settled), unsure: sizeOf(t.unsure), site_spends: sizeOf(t.site_spends),
                 monetary_days: sizeOf(m.days), activity: sizeOf(m.activity) };
  const bad = Object.keys(want).filter((k) => int(c[k]) !== want[k]).map((k) => `counts.${k} ${int(c[k])} / ${want[k]}`);
  const gs = Object.keys(p.groups).sort(), want2 = GROUPS.slice().sort();
  if (gs.join(",") !== want2.join(",")) bad.push(`the groups (${gs.join(", ")}) are not the 10 budget groups`);
  for (const g of GROUPS) if (p.groups[g] && int(p.groups[g].spent) !== int(((t.week || {}).spent || {})[g])) bad.push(`groups.${g}.spent ${p.groups[g].spent} / week ${int(((t.week || {}).spent || {})[g])}`);
  return bad;
}

// ── the verify (per group at the export's instant) ──
/** The incentive pool's balance at `atS`: today's minus every leg on it after that moment. */
async function balanceAt(atS) {
  const P = require("../pools");
  const now = await P.balance("incentives");
  const later = Number((await getQuery("SELECT COALESCE(SUM(amount), 0) AS s FROM pool_move_legs WHERE pool = 'incentives' AND ts > ?", [Math.round(Number(atS) * 1000)]))[0].s) || 0;
  return now - later;
}
async function importSpent(sha12, eid) {
  const out = Object.fromEntries(GROUPS.map((g) => [g, 0]));
  for (const r of await getQuery("SELECT grp, COALESCE(SUM(amount), 0) AS t FROM incentive_spends WHERE key LIKE ? AND status = 'paid' AND grp IS NOT NULL GROUP BY grp",
                                 [`${IMPORT_PREFIX}${sha12}:${eid}:%`])) out[r.grp] = Number(r.t) || 0;
  return out;
}
/** Per group, the site's budget / spent / remaining at the export's instant against Pepe's (groups[g]), the balance, the closed weeks. */
async function verifyAt(p, key) {
  const k = await B().configNow();
  const at = Number(p.at);
  const eid = p.econ_treasury.week.id;
  const spent = await importSpent(k12(key), eid);
  const bal = await balanceAt(p.balance_at);
  const inp = { cfg: k.cfg, consts: k.consts, flags: k.flags, mints: await B().mintsFor(k.c, at), pools: { incentives: bal },
                week: { id: eid, budgets: {}, spent, share: null, release_per_day: null } };
  const w = E.resolveWeek(inp, k.c, at);
  const groups = {}, diff = {}, differs = [];
  for (const g of GROUPS) {
    const site = { budget: E.pyInt(w.budgets[g]), spent: int(spent[g]), remaining: E.budgetLeft(inp, k.c, g, at) };
    const pg = p.groups[g] || {};
    const pepe = { budget: int(pg.budget), spent: int(pg.spent), remaining: int(pg.remaining) };
    groups[g] = { site, pepe };
    diff[g] = { budget: site.budget - pepe.budget, spent: site.spent - pepe.spent, remaining: site.remaining - pepe.remaining };
    if (diff[g].budget || diff[g].spent || diff[g].remaining) differs.push(g);
  }
  const closed = {};
  for (const x of weeksOf(p).slice(1)) {
    const s = await importSpent(k12(key), x.id);
    const d = {};
    for (const g of GROUPS) if (int(s[g]) !== int(x.spent[g])) d[g] = int(s[g]) - int(x.spent[g]);
    closed[x.id] = d;
    for (const g of Object.keys(d)) differs.push(`${x.id}:${g}`);
  }
  return { week: eid, at, groups, diff, closed, balance: { site: bal, pepe: int(p.balance), at: Number(p.balance_at) }, differs, ok: !differs.length && bal === int(p.balance),
           epoch_ok: E.epochId(at, k.hour) === eid };
}

// ── the import ──
async function liveImports() {
  return (await getQuery("SELECT key, state, verify, created FROM policy_handovers WHERE feature = 'budget' AND state = 'imported' ORDER BY created DESC")).map((r) => Object.assign(r, { verify: parse(r.verify, {}) }));
}
async function moneyGuard(fn) {
  const before = await H().moneyCounts(), sumsBefore = await H().moneySums();
  const out = await fn();
  const after = await H().moneyCounts(), sumsAfter = await H().moneySums();
  const moved = Object.keys(Object.assign({}, before, after)).filter((t) => before[t] !== after[t]);
  if (moved.length) throw refuse(500, "money_rows", `it would have written points rows (${moved.join(", ")}) - rolled back`);
  const shifted = Object.keys(Object.assign({}, sumsBefore, sumsAfter)).filter((t) => sumsBefore[t] !== sumsAfter[t]);
  if (shifted.length) throw refuse(500, "money_rows", `it would have moved balances (${shifted.join(", ")}) - rolled back`);
  return out;
}
class DryRun extends Error { constructor(result) { super("dry run"); this.result = result; } }
/** The checks of an export against the site, inside the caller's transaction. -> {checks: [[name, detail]], weeks, hour, p} | throws Refuse */
async function importChecks(p, { sha, dryRun, force, now }) {
  const hour = await S().hour();
  const checks = [];
  if (p.hold === null || p.hold === undefined) throw refuse(409, "E_NOT_HELD", "taken outside a hand-over hold - freeze, drain and export again");
  checks.push(["held", `under the hold since ${hhmm(int(p.hold.since) * 1000)} by ${p.hold.by || "?"}`]);
  const pend = (Array.isArray(p.pending.topups) ? p.pending.topups.length : 0) + (Array.isArray(p.pending.launchpad) ? p.pending.launchpad.length : 0);
  if (pend) throw refuse(409, "E_PENDING", `${pend} journaled payout(s) hadn't landed - drain again`);
  checks.push(["no journaled payout", ""]);
  const unsure = sizeOf(p.econ_treasury.unsure);
  if (unsure) throw refuse(409, "E_UNSURE", `${unsure} claim(s) were still in flight - drain again`);
  checks.push(["no claim in flight", ""]);
  const bad = checkCounts(p);
  if (bad.length) throw refuse(409, "E_COUNTS", `the export doesn't add up: ${bad.join("; ")}`);
  checks.push(["counts", ""]);
  const weeks = weeksOf(p);
  const eid = weeks[0].id;
  const nowS = now / 1000;
  if (int(p.hour) !== int(hour)) throw refuse(409, "E_WEEK", `the export's epoch hour (${p.hour}) isn't the site's (${hour})`);
  if (eid !== E.epochId(p.at, hour) || eid !== E.epochId(nowS, hour)) throw refuse(409, "E_WEEK", "the week rolled since the export - freeze, drain and export again");
  if (E.dayId(p.at, hour) !== E.dayId(nowS, hour)) throw refuse(409, "E_DAY", "a 04:00 UTC boundary passed since the export - export again");
  checks.push(["week", `${eid} / same policy day`]);
  const d = (await getQuery("SELECT doc, updated FROM econ_docs WHERE name = 'econ_treasury'").catch(() => []))[0];
  const dd = docsDiff(p.econ_treasury, d ? parse(d.doc, null) : null);
  if (dd.length) throw refuse(409, "E_DOCS", `Pepe's last push differs from the export (${dd.slice(0, 12).join(", ")}) - drain and export again`, { fields: dd });
  checks.push(["= Pepe's push", d ? hhmm(Number(d.updated)) : ""]);
  const rep = await C.meta("budget_pepe");
  const age = rep && rep.received_at ? Math.round((now - Number(rep.received_at)) / 1000) : null;
  const rsha = rep && rep.export ? rep.export.sha : null;
  if (!rep || age === null || age > REPORT_FRESH_IMPORT_S || !(rep.hold && rep.hold.on) || rsha !== sha) {
    throw refuse(409, "E_REPORT", `Pepe's report names export ${k12(rsha) || "-"} (${age === null ? "no report" : age + " s old"}${rep && !(rep.hold && rep.hold.on) ? ", not held" : ""}) - import the export he reports`);
  }
  if (rep.week_digest !== p.week_digest || (rep.export && rep.export.week_digest && rep.export.week_digest !== p.week_digest)) {
    throw refuse(409, "E_REPORT", "Pepe's week changed after the export (its digest differs) - drain and export again");
  }
  if (int(rep.week_changed_at) > int(p.at)) throw refuse(409, "E_REPORT", `Pepe's week changed after the export (${iso(int(rep.week_changed_at) * 1000)}) - drain and export again`);
  checks.push(["= Pepe's report", `${age} s old`]);
  const own = (await PC().ownership()).budget;
  if (!dryRun && (own.owner !== "cutting" || own.return_sha)) throw refuse(409, "E_OWNER", `the budget isn't frozen on the site (owner ${own.owner}${own.return_sha ? ", being handed back" : ""})`);
  checks.push(["owner", own.owner]);
  const lives = (await liveImports()).filter((r) => r.key !== sha);
  const ids = weeks.map((w) => w.id);
  const marks = ids.map(() => "?").join(",");
  const notLive = lives.map(() => " AND key NOT LIKE ?").join("");
  const livePrefixes = lives.map((r) => `${IMPORT_PREFIX}${k12(r.key)}:%`);
  const sp = await getQuery(`SELECT eid, COUNT(*) AS n FROM incentive_spends WHERE status = 'paid' AND grp IS NOT NULL AND eid IN (${marks})${notLive} GROUP BY eid`, [...ids, ...livePrefixes]);
  const se = await getQuery(`SELECT eid, COUNT(*) AS n FROM incentive_settled WHERE grp IS NOT NULL AND eid IN (${marks}) GROUP BY eid`, ids);
  if (sp.length || se.length) {
    const by = {};
    for (const r of sp) by[r.eid] = [Number(r.n), 0];
    for (const r of se) by[r.eid] = [(by[r.eid] || [0])[0], Number(r.n)];
    throw refuse(409, "E_EXISTS", `the site already has its own rows for ${Object.entries(by).map(([e, [a, b2]]) => `${e} (${a} spends, ${b2} settled)`).join(", ")} - never imported over`);
  }
  checks.push(["no rows of the site's own", ""]);
  let replaces = null;
  if (lives.length) {
    const o = lives[0];
    const flips = await getQuery("SELECT value FROM policy_meta WHERE key = ?", [`budget_flip:${o.key}`]);
    const fl = flips[0] ? parse(flips[0].value, {}) : null;
    if (!force) throw refuse(409, "E_OTHER_IMPORT", `${k12(o.key)} is imported already - import over it with --force --note "why" (before the flip only)`, { other: o.key });
    if (fl && !fl.returned_at) throw refuse(409, "E_OTHER_IMPORT", `the site has owned the week under ${k12(o.key)} - roll back first`, { other: o.key });
    replaces = o;
  }
  return { checks, weeks, hour, replaces };
}
/**
 * Pepe's export -> the site's week record. {text: Buffer|string, sha, size, actor, dryRun, force, note}. -> the record (see the
 * output in tools/policy-backend.js). Throws Refuse (nothing written). A dry run does every write in the transaction and rolls it back.
 */
async function importBudget({ text, sha, size, actor, dryRun = false, force = false, note = null }) {
  await PC().init(); await B().init(); await C.init();
  await require("../adminaudit").init();
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(String(text === undefined || text === null ? "" : text), "utf8");
  if (bytes.length > BLOB_MAX) throw refuse(413, "E_SIZE", `the file is ${fmt(bytes.length)} bytes - over ${fmt(BLOB_MAX)}`);
  if (bytes.length !== Number(size)) throw refuse(409, "E_SIZE", `the file is ${fmt(bytes.length)} bytes, not ${fmt(size)} - nothing imported`);
  const got = sha256(bytes);
  if (!KEY_RE.test(String(sha || "")) || got !== sha) throw refuse(409, "E_SHA", `its sha256 is ${got}, not the one given - nothing imported`);
  let p;
  try { p = JSON.parse(bytes.toString("utf8")); } catch (e) { throw refuse(400, "E_FORMAT", "not a budget export v2: not JSON"); }
  checkFormat(p);
  if (!dryRun) actor = await H().ownerActor(actor);
  else actor = String(actor || "").trim().toLowerCase().slice(0, 60) || "dry-run";
  if (force && String(note || "").trim().length < 3) throw refuse(400, "note", 'an import over another needs a note (--note "why")');
  const text8 = bytes.toString("utf8");
  try {
    return await tx(async () => {
      const prev = (await getQuery("SELECT key, state, verify, by, imported_at FROM policy_handovers WHERE key = ?", [sha]))[0];
      if (prev && prev.state === "imported") {
        const v = parse(prev.verify, {});
        return { ok: true, dup: true, key: sha, at: prev.imported_at, by: prev.by, rows: v.rows || null, verify: v };
      }
      if (prev && prev.state === "returned") throw refuse(409, "E_RETIRED", `${k12(sha)} was handed back by a rollback - freeze, drain and export again`);
      const now = nowMs();
      const c = await importChecks(p, { sha, dryRun, force, now });
      const sha12 = k12(sha);
      return moneyGuard(async () => {
        const rows = { weeks: 0, spends: 0, settled_new: 0, settled_kept: 0, replaced: null };
        if (c.replaces) {
          const o = c.replaces, ov = o.verify || {};
          const del = await runQuery("DELETE FROM incentive_spends WHERE key LIKE ?", [`${IMPORT_PREFIX}${k12(o.key)}:%`]);
          let md = 0;
          for (let i = 0; i < (ov.settled_ids || []).length; i += 400) {
            const part = ov.settled_ids.slice(i, i + 400);
            const r = await runQuery(`DELETE FROM incentive_settled WHERE source = 'import' AND grp IS NULL AND claim_id IN (${part.map(() => "?").join(",")})`, part);
            md += (r && r.changes) || 0;
          }
          for (const eid of ov.weeks_created || []) {
            if (c.weeks.some((w) => w.id === eid)) continue;
            const used = (await getQuery("SELECT 1 FROM incentive_spends WHERE eid = ? UNION SELECT 1 FROM incentive_settled WHERE eid = ? LIMIT 1", [eid, eid])).length;
            if (!used) await runQuery("DELETE FROM incentive_weeks WHERE eid = ? AND via = 'import'", [eid]);
          }
          ov.replaced_by = sha;
          ov.replaced_at = now;
          await runQuery("UPDATE policy_handovers SET state = 'replaced', verify = ? WHERE key = ?", [JSON.stringify(ov), o.key]);
          rows.replaced = { key: o.key, spends: (del && del.changes) || 0, settled: md };
        }
        const weeksCreated = [];
        for (const w of c.weeks) {
          const had = (await getQuery("SELECT 1 FROM incentive_weeks WHERE eid = ?", [w.id])).length;
          if (!had) weeksCreated.push(w.id);
          await runQuery(`INSERT INTO incentive_weeks (eid, opened_at, share, release_per_day, armed_at, via, note) VALUES (?, ?, ?, ?, NULL, 'import', ?)
                          ON CONFLICT(eid) DO UPDATE SET share = excluded.share, release_per_day = excluded.release_per_day, armed_at = NULL, via = 'import', note = excluded.note`,
                         [w.id, weekStartOf(w.id, c.hour), w.share, w.release_per_day, `hand-over ${sha12}`]);
          rows.weeks++;
          for (const g of GROUPS) {
            const key = `${IMPORT_PREFIX}${sha12}:${w.id}:${g}`;
            const amount = w.spent[g];
            const result = { ok: true, state: "paid", import: sha, week: w.id, group: g, amount };
            await runQuery(`INSERT INTO incentive_spends (key, eid, grp, flow, amount, vault, dest_kind, dest_ref, user_id, room, actor, status, code, why, via, ts, req_sha, result)
                            VALUES (?, ?, ?, 'import', ?, NULL, 'import', ?, NULL, NULL, ?, 'paid', NULL, 'hand-over import', 'import', ?, ?, ?)`,
                           [key, w.id, g, amount, sha12, actor.slice(0, 40), int(p.at) * 1000, sha, JSON.stringify(result)]);
            rows.spends++;
          }
        }
        const settled = isObj(p.econ_treasury.settled) ? p.econ_treasury.settled : {};
        const ids = Object.keys(settled).sort();
        const inserted = [];
        for (let i = 0; i < ids.length; i += 100) {
          const part = ids.slice(i, i + 100);
          for (const id of part) {
            const m = Number(settled[id]);
            const ms = Number.isFinite(m) && m > 0 ? Math.round(m * 1000) : int(p.at) * 1000;
            const r = await runQuery("INSERT OR IGNORE INTO incentive_settled (claim_id, seq, eid, grp, amount, ts, source) VALUES (?, NULL, ?, NULL, 0, ?, 'import')",
                                     [String(id).slice(0, 120), E.epochId(ms / 1000, c.hour), ms]);
            if (r && r.changes) { inserted.push(String(id).slice(0, 120)); rows.settled_new++; } else rows.settled_kept++;
          }
        }
        const v = await verifyAt(p, sha);
        const verify = { ok: v.ok, key: sha, feature: "budget", at: now, by: actor, export_at: int(p.at), week: c.weeks[0].id, weeks: c.weeks.map((w) => w.id),
                         keys_prefix: `${IMPORT_PREFIX}${sha12}:`, rows, settled_ids: inserted, weeks_created: weeksCreated, week_digest: p.week_digest,
                         hold: p.hold, docs_at: int((p.docs || {}).at), bot_version: str(p.bot_version, 40), checks: c.checks.map(([n]) => n),
                         diff: v.diff, values: v.groups, closed: v.closed, balance: v.balance, differs: v.differs, note: str(note, 300), forced: !!force };
        await runQuery(`INSERT INTO policy_handovers (key, feature, state, size, chunks, blob, imported_at, verify, by, created) VALUES (?, 'budget', 'imported', ?, 1, ?, ?, ?, ?, ?)
                        ON CONFLICT(key) DO UPDATE SET feature = 'budget', state = 'imported', size = excluded.size, chunks = 1, blob = excluded.blob,
                          imported_at = excluded.imported_at, verify = excluded.verify, by = excluded.by, created = excluded.created`,
                       [sha, bytes.length, text8, now, JSON.stringify(verify), actor, now]);
        await C.setMeta("budget_import", { key: sha, at: now, by: actor, weeks: rows.weeks, rows });
        await C.audit({ by: `${actor} (cli)`, via: "handover", engine: "feature:budget", old: "cutting", new: "cutting",
                        note: `import ${sha12}${c.replaces ? ` over ${k12(c.replaces.key)} (forced: ${str(note, 200)})` : ""}` });
        await require("../adminaudit").record({ userId: `cli:${actor}`.slice(0, 64), username: actor }, "policy.handover", null,
                                              { step: "import", feature: "budget", key: sha, rows, replaced: c.replaces ? c.replaces.key : null }, note ? String(note).slice(0, 200) : null);
        const out = { ok: true, key: sha, at: now, by: actor, export: { at: int(p.at), size: bytes.length, by: str(p.by, 60), bot_version: str(p.bot_version, 40), hold: p.hold },
                      checks: c.checks, rows, verify, dry_run: !!dryRun };
        if (dryRun) throw new DryRun(out);
        return out;
      });
    });
  } catch (e) {
    if (e instanceof DryRun) return e.result;
    throw e;
  }
}

// ── verify ──
/** The latest live import (or `key`) checked against the site now. -> {ok, lines, at, now} */
async function verifyBudget({ key = null } = {}) {
  return (async () => {
    const row = key ? (await getQuery("SELECT key, state, blob, verify FROM policy_handovers WHERE key = ? AND feature = 'budget'", [key]))[0]
                    : (await getQuery("SELECT key, state, blob, verify FROM policy_handovers WHERE feature = 'budget' AND state = 'imported' ORDER BY created DESC, rowid DESC LIMIT 1"))[0];
    if (!row) throw refuse(404, "no_import", key ? `no budget import ${k12(key)}` : "no budget import yet");
    const p = parse(row.blob, null);
    if (!p) throw refuse(500, "bad_blob", "the import's export can't be read");
    const lines = [];
    const add = (level, check, detail) => lines.push({ level, check, detail });
    const v = await verifyAt(p, row.key);
    for (const g of GROUPS) {
      const { site, pepe } = v.groups[g], d = v.diff[g];
      const bad = ["budget", "spent", "remaining"].filter((f) => d[f]);
      if (!bad.length) add("PASS", g, `budget ${fmt(site.budget)} · spent ${fmt(site.spent)} · remaining ${fmt(site.remaining)} = Pepe's`);
      else for (const f of bad) add("FAIL", `${g} ${f}`, `site ${fmt(site[f])} / Pepe ${fmt(pepe[f])} (diff ${fmt(d[f])})`);
    }
    add(v.balance.site === v.balance.pepe ? "PASS" : "FAIL", "balance at the export", `site ${fmt(v.balance.site)} ${v.balance.site === v.balance.pepe ? "=" : "/"} Pepe ${fmt(v.balance.pepe)} (at ${iso(v.balance.at * 1000)})`);
    const closedBad = Object.entries(v.closed).filter(([, d]) => Object.keys(d).length);
    add(closedBad.length ? "FAIL" : "PASS", "closed weeks: import rows = Pepe's weeks", closedBad.length ? closedBad.map(([e, d]) => `${e} ${JSON.stringify(d)}`).join("; ") : `${Object.keys(v.closed).length} week(s)`);
    // now
    const own = (await readState({ full: false })).own;
    add("INFO", "owner", `${own.owner}${own.handover_key ? ` (hand-over ${k12(own.handover_key)})` : ""}${own.return_sha ? ` · being handed back ${k12(own.return_sha)}` : ""}`);
    const nowS = C.nowS();
    const ctx = await B().weekCtx(nowS);
    const w = B().weekOfInputs(ctx.inp, ctx.c, nowS);
    const split = {};
    for (const r of await getQuery(`SELECT grp, CASE WHEN key LIKE 'import:%' THEN 'import' ELSE 'spend:' || COALESCE(via, '?') END AS src, COALESCE(SUM(amount), 0) AS t
                                    FROM incentive_spends WHERE eid = ? AND status = 'paid' AND grp IS NOT NULL GROUP BY grp, src`, [w.id])) {
      (split[r.grp] = split[r.grp] || {})[r.src] = Number(r.t) || 0;
    }
    for (const r of await getQuery("SELECT grp, COALESCE(source, '?') AS src, COALESCE(SUM(amount), 0) AS t FROM incentive_settled WHERE eid = ? AND grp IS NOT NULL GROUP BY grp, src", [w.id])) {
      (split[r.grp] = split[r.grp] || {})["settled:" + r.src] = Number(r.t) || 0;
    }
    const refused = Number((await getQuery("SELECT COUNT(*) AS n FROM incentive_spends WHERE eid = ? AND status = 'refused'", [w.id]))[0].n) || 0;
    for (const g of GROUPS) {
      add("INFO", `now ${g}`, `budget ${fmt(w.budgets[g])} · spent ${fmt(w.spent[g])} · remaining ${fmt(w.remaining[g])}` +
          (split[g] ? ` (${Object.entries(split[g]).map(([s, t]) => `${s} ${fmt(t)}`).join(", ")})` : ""));
    }
    add("INFO", "now refused", `${refused} refused spend(s) in ${w.id}`);
    const open = await claimsOpen();
    const leg = await getQuery("SELECT grp, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS t FROM incentive_settled WHERE source = 'legacy' GROUP BY grp");
    add(own.owner === "site" ? (open.incentives.n || open.flash.n ? "WARN" : "PASS") : "INFO", "legacy claims open",
        `incentives ${open.incentives.n} (${fmt(open.incentives.sum)} PAT), flash ${open.flash.n} (${fmt(open.flash.sum)} PAT)${own.owner === "site" ? " - want 0 within a minute of the flip" : ""}`);
    add("INFO", "legacy settled", leg.map((r) => `${r.grp || "-"} ${r.n} (${fmt(r.t)})`).join(", ") || "none");
    return { ok: linesPass(lines), key: row.key, state: row.state, lines, verify: v };
  })();
}

// ── the flip ──
const DIFF_FIELDS = ["budget", "spent", "remaining"];
/** Every check of the flip, read in the caller's transaction (or plain reads for a view). -> {checks: [{code, ok, detail}], ...} */
async function flipChecks({ key, force = [] }) {
  const now = nowMs();
  const checks = [];
  const add = (code, ok, detail) => checks.push({ code, ok: !!ok, detail });
  const st = await readState({ q: guardedQ(), full: false, now });
  const own = st.own;
  if (own.owner === "site" && own.handover_key === key) return { dup: true, checks: [], st };
  add("site_owned", own.owner !== "site", own.owner === "site" ? `the site owns the week already (hand-over ${k12(own.handover_key)})` : "not site-owned");
  add("not_frozen", own.owner === "cutting" && !own.return_sha, own.owner !== "cutting" ? `the budget is ${own.owner} - freeze, drain, export and import first` : own.return_sha ? "a rollback is in progress" : `cutting since ${iso(own.since)}`);
  add("paused", !own.paused, own.paused ? "the budget is paused - resume it first" : "not paused");
  const row = KEY_RE.test(String(key || "")) ? (await getQuery("SELECT key, state, blob, verify FROM policy_handovers WHERE key = ? AND feature = 'budget'", [key]))[0] : null;
  const p = row && row.state === "imported" ? parse(row.blob, null) : null;
  const iv = row ? parse(row.verify, {}) : {};
  add("no_import", !!p, p ? `imported ${iso(row && parse(row.verify, {}).at)} by ${iv.by || "?"}` : row ? `that hand-over is ${row.state}` : "that hand-over isn't imported");
  const rep = st.pepe;
  const age = reportAge(st);
  const why = [];
  if (!rep) why.push("no report");
  else {
    if (age > REPORT_FRESH_FLIP_S) why.push(`${age} s old (> ${REPORT_FRESH_FLIP_S})`);
    if (!(rep.hold && rep.hold.on && rep.hold.state === "frozen")) why.push("not held (frozen)");
    if (!rep.export || rep.export.sha !== key) why.push(`it names export ${k12(rep.export && rep.export.sha) || "-"}`);
    if (!(rep.drain && rep.drain.ok && rep.hold && rep.drain.at >= int(rep.hold.since))) why.push("no PASS drain in this hold");
    if (rep.switch !== false) why.push(`switch ${rep.switch}`);
    if (p && rep.week_digest !== p.week_digest) why.push("his week digest differs from the import's");
    if (p && int(rep.week_changed_at) > int(p.at)) why.push(`his week changed after the export (${iso(int(rep.week_changed_at) * 1000)})`);
  }
  add("pepe_report", !why.length, why.length ? `Pepe's report: ${why.join(", ")}` : `Pepe's report ${age} s old, held, export ${k12(key)}, drain PASS`);
  let verify = null, differs = [];
  if (p) {
    const dd = docsDiff(p.econ_treasury, st.docs ? st.docs.treasury : null);
    const eid = p.econ_treasury.week.id;
    const sp = (await getQuery("SELECT COUNT(*) AS n FROM incentive_spends WHERE eid = ? AND status = 'paid' AND grp IS NOT NULL AND key NOT LIKE ?", [eid, `${IMPORT_PREFIX}${k12(key)}:%`]))[0];
    const se = (await getQuery("SELECT COUNT(*) AS n FROM incentive_settled WHERE eid = ? AND grp IS NOT NULL", [eid]))[0];
    const rowsN = (Number(sp.n) || 0) + (Number(se.n) || 0);
    add("changed_since", !dd.length && !rowsN, dd.length ? `Pepe's pushed record differs from the import (${dd.slice(0, 8).join(", ")})` : rowsN ? `${rowsN} counted row(s) of the site's own in ${eid}` : "unchanged since the import");
    verify = await verifyAt(p, key);
    differs = verify.differs.slice().sort();
    const f = (Array.isArray(force) ? force : []).map(String).filter(Boolean);
    const fs = [...new Set(f)].sort();
    let ok = true, detail;
    if (!differs.length) { ok = !fs.length; detail = fs.length ? `nothing differs - flip without force (it named ${fs.join(", ")})` : "0 on every group"; }
    else if (!fs.length) { ok = false; detail = `differs on ${differs.join(", ")} (${differs.map((g) => { const d = verify.diff[g]; return d ? `${g} ${DIFF_FIELDS.filter((x) => d[x]).map((x) => `${x} ${d[x]}`).join("/")}` : g; }).join("; ")})`; }
    else if (fs.join(",") !== differs.join(",")) { ok = false; detail = `force must name exactly the groups that differ: ${differs.join(", ")} (it named ${fs.join(", ")})`; checks.push({ code: "force_mismatch", ok: false, detail }); }
    else detail = `FORCED on ${differs.join(", ")}`;
    if (!checks.some((c) => c.code === "force_mismatch")) add("verify_diff", ok, detail);
    add("week_rolled", E.epochId(now / 1000, await S().hour()) === eid, `the import's week ${eid}`);
  }
  const w = windowWhy(now);
  add("window", !w, w ? `not ${w}` : "outside 03:00-05:00 UTC and Sun 20:00 - Mon 05:00 UTC");
  add("busy", !st.moving.length && !st.effectsOpen, st.moving.length ? `${st.moving.map((r) => r.key).join(", ")} running` : st.effectsOpen ? `${st.effectsOpen} policy effect(s) open for Pepe` : "no run moving, no effect open");
  const nr = await readiness(st);
  add("not_ready", !nr.length, nr.length ? nr.map((x) => x[1]).join("; ") : "engines live, settings on the site, pools and Fed live");
  return { dup: false, checks, st, p, verify, differs, forced: differs.length && checks.every((c) => c.ok) ? differs : [] };
}
/**
 * cutting -> site under the import `key`, ONE dbUtils.tx (every read fresh inside it). {key, actor, auditId, via, note, check, force, inServer}.
 * check: the checks only, nothing written. -> {ok, owner, key, at, week, claims, checks} | throws Refuse with the first failing check.
 */
async function flipBudget({ key, actor, auditId = null, via = "cli", note = null, check = false, force = [], inServer = false }) {
  await PC().init(); await B().init(); await C.init();
  await require("../adminaudit").init();
  key = String(key || "");
  if (!KEY_RE.test(key)) throw refuse(400, "bad_key", "name the imported hand-over (its key, 64 hex)");
  if (check) {
    const c = await flipChecks({ key, force });
    if (c.dup) return { ok: true, dup: true, owner: "site", key, checks: [] };
    return { ok: c.checks.every((x) => x.ok), check: true, key, checks: c.checks, verify: c.verify };
  }
  note = str(note, 300);
  const out = await tx(async () => {
    const c = await flipChecks({ key, force });
    if (c.dup) return { ok: true, dup: true, owner: "site", key };
    const bad = c.checks.find((x) => !x.ok);
    if (bad) throw refuse(409, bad.code, bad.detail, { checks: c.checks });
    const at = nowMs();
    const week = c.p.econ_treasury.week.id;
    const forced = c.forced;
    await moneyGuard(async () => {
      await PC().putOwner("budget", "site", { by: actor, handoverKey: key, note: note || (forced.length ? `flip FORCED on ${forced.join(", ")}` : "flip") });
      await C.setMeta(`budget_flip:${key}`, { at, by: actor, via, note, week, import_rows: (parse((await getQuery("SELECT verify FROM policy_handovers WHERE key = ?", [key]))[0].verify, {}) || {}).rows || null, forced,
                                               pepe_hold_refusals: int(c.st.pepe && c.st.pepe.hold_refusals) });
      await C.audit({ by: actor, via: "handover", engine: "feature:budget", old: "cutting", new: "site", note: `flip ${k12(key)}${forced.length ? " FORCED on " + forced.join(",") : ""}` });
      await require("../adminaudit").record({ userId: String(auditId || `cli:${actor}`).slice(0, 64), username: actor }, "policy.budget_flip", null,
                                            { key, week, via, forced }, note ? note.slice(0, 200) : null);
    });
    return { ok: true, owner: "site", key, at, week, forced, checks: c.checks };
  });
  if (!out.dup) {
    PC().forget();
    await PC().refresh().catch(() => {});
    if (inServer) {
      try { const F = require("../funding"); F.reapplyPolicy(); await F.budgetAfterSync(); } catch (e) { console.error("[budgethandover] funding after the flip:", e.message); }
    }
    alert(`budget-flip:${key.slice(0, 16)}`, `Economy budget handed over to the site by ${actor}${out.forced.length ? ` (FORCED on ${out.forced.join(", ")})` : ""}`,
          `The site owns the incentive week now (hand-over ${k12(key)}): every incentive spend is one site transaction, website grants settle in their own payout, and the claims booked before it are settled here within a minute. Pepe follows within 30 s.`);
  }
  out.claims = await claimsOpen();
  return out;
}
const pendingAlerts = new Set();
function alert(ref, title, body) {
  const pr = Promise.resolve().then(() => require("../opsalerts").alert({ source: "policy", ref, title, body })).catch((e) => console.error("[budgethandover] alert:", e.message));
  pendingAlerts.add(pr);
  pr.finally(() => pendingAlerts.delete(pr));
}
/** The alerts still being written (the shell tool waits for them before it exits). */
async function flushAlerts() { await Promise.all([...pendingAlerts]); }

// ── the way back: the site's week as absolute totals ──
/** The return export, built from the rows as they stand (in the caller's transaction). -> {p, text, sha, size} */
async function returnExport({ actor, flipKey, at = sixty(nowMs()), hour = null }) {
  if (hour === null || hour === undefined) hour = await S().hour();
  const fl = (await C.meta(`budget_flip:${flipKey}`)) || {};
  const cur = E.epochId(at, hour);
  const first = /^W\d{4}-\d{2}-\d{2}$/.test(String(fl.week || "")) ? fl.week : cur;
  const ids = [];
  for (let t = weekStartOf(first, hour); t !== null && E.epochId(t, hour) < cur && ids.length < 60; t += 7 * 86400) ids.push(E.epochId(t, hour));
  const weekOf = async (eid) => {
    const s = await B().spentOf(eid);
    const r = (await getQuery("SELECT share, release_per_day FROM incentive_weeks WHERE eid = ?", [eid]))[0] || {};
    return { id: eid, release_per_day: nullNum(r.release_per_day), share: nullNum(r.share), spent: Object.fromEntries(GROUPS.map((g) => [g, Math.max(0, int(s[g]))])) };
  };
  const week = await weekOf(cur);
  const weeks = [];
  for (const eid of ids) weeks.push(await weekOf(eid));
  const settled = (await getQuery("SELECT claim_id, ts, grp, amount FROM incentive_settled WHERE source IN ('site', 'legacy') ORDER BY seq, rowid"))
    .map((r) => [String(r.claim_id), Math.floor(Number(r.ts) / 1000), r.grp || null, int(r.amount)]);
  const all = [cur, ...ids];
  const spends = Number((await getQuery(`SELECT COUNT(*) AS n FROM incentive_spends WHERE status = 'paid' AND key NOT LIKE 'import:%' AND eid IN (${all.map(() => "?").join(",")})`, all))[0].n) || 0;
  const p = { at: int(at), by: String(actor || "").slice(0, 60), counts: { settled: settled.length, spends, weeks: weeks.length }, direction: "return", feature: "budget",
              flip_key: flipKey || null, groups: Object.fromEntries(GROUPS.map((g) => [g, { spent: week.spent[g] }])), settled, v: 1, week, weeks };
  const text = canon(p);
  return { p, text, sha: sha256(Buffer.from(text, "ascii")), size: Buffer.byteLength(text, "ascii") };
}
async function storedReturn(sha) {
  const r = (await getQuery("SELECT key, size, blob FROM policy_handovers WHERE key = ? AND feature = 'budget_return'", [sha]))[0];
  return r ? { key: r.key, size: Number(r.size), text: String(r.blob) } : null;
}
/** Step 1, step 2 (confirm_sha) and cancel of the budget's rollback (policy/handover.js rollback with feature "budget"). */
async function rollbackBudget(b, actor) {
  await PC().init(); await B().init(); await C.init();
  await require("../adminaudit").init();
  if (b.cancel === true) return cancelReturn(actor, b);
  if (b.confirm_sha !== undefined && b.confirm_sha !== null && b.confirm_sha !== "") return confirmReturn(actor, String(b.confirm_sha), b);
  const out = await tx(async () => {
    const own = (await PC().ownership()).budget;
    if (own.owner === "cutting" && own.return_sha) {
      const s = await storedReturn(own.return_sha);
      if (!s) throw refuse(500, "no_return", "the hand-back isn't stored - cancel and roll back again");
      return { ok: true, dup: true, phase: "returning", key: s.key, size: s.size, text: s.text };
    }
    if (own.owner !== "site") throw refuse(409, "not_site", `the budget isn't the site's (${own.owner})`);
    const w = windowWhy();
    if (w) throw refuse(409, "window", `not ${w}`);                // Pepe relays it, adding "pause the budget instead if it can't wait"
    const moving = await getQuery("SELECT key FROM policy_runs WHERE state = 'moving'").catch(() => []);
    if (moving.length) throw refuse(409, "busy", `${moving[0].key} is running - try again in a moment`);
    const ex = await returnExport({ actor, flipKey: own.handover_key });
    const now = nowMs();
    await moneyGuard(async () => {
      await PC().putOwner("budget", "cutting", { by: actor, note: "rollback" });
      await PC().putReturning("budget", ex.sha, { by: actor, note: "rollback: handing the week back" });
      await runQuery(`INSERT INTO policy_handovers (key, feature, state, size, chunks, blob, imported_at, verify, by, created) VALUES (?, 'budget_return', 'exported', ?, 1, ?, NULL, ?, ?, ?)
                      ON CONFLICT(key) DO UPDATE SET feature = 'budget_return', state = 'exported', size = excluded.size, blob = excluded.blob, verify = excluded.verify, by = excluded.by, created = excluded.created`,
                     [ex.sha, ex.size, ex.text, JSON.stringify({ flip_key: own.handover_key, week: ex.p.week.id, weeks: ex.p.weeks.map((x) => x.id), counts: ex.p.counts }), actor, now]);
      await C.setMeta(`budget_return:${ex.sha}`, { at: now, wall: Date.now(), by: actor, flip_key: own.handover_key, week: ex.p.week.id, weeks: ex.p.weeks.map((x) => x.id) });
      await C.audit({ by: actor, via: "handover", engine: "feature:budget", old: "site", new: "cutting", note: `rollback - handing the week back ${k12(ex.sha)}` });
      await H().audit(actor, "rollback", { feature: "budget", key: ex.sha, flip_key: own.handover_key, counts: ex.p.counts });
    });
    return { ok: true, phase: "returning", key: ex.sha, size: ex.size, text: ex.text };
  });
  if (!out.dup) {
    await PC().refresh().catch(() => {});
    alert(`budget-rollback:${out.key.slice(0, 16)}`, `Economy budget being handed back to Pepe by ${actor}`,
          "Spends wait (answered 423) until Pepe has the site's totals and confirms.");
  }
  return out;
}
/** The budget effects written since the hand-back (`wallMs`): a 04:00 UTC run while the week is being handed back pays from the incentive
 *  pool and tells Pepe (budget_spend / week_share), since the site doesn't own the week then. -> [{key, kind, data, created, acked_at}] */
async function lateEffects(wallMs) {
  return (await getQuery("SELECT key, kind, data, created, acked_at FROM policy_effects WHERE kind IN ('budget_spend', 'week_share') AND created >= ? ORDER BY created, rowid",
                         [Number(wallMs) || 0]).catch(() => [])).map((r) => Object.assign(r, { data: parse(r.data, {}) || {} }));
}
const seenIn = (pushed) => new Set(Object.keys(isObj(pushed) && isObj(pushed.site_spends) ? pushed.site_spends : {}));
/**
 * The returned weeks found BY ID in Pepe's push, with the same totals. -> [field differences]
 * `late` (lateEffects): a budget_spend effect Pepe's push says he counted (its key in his site_spends) is on top of the hand-back's total for
 * its week and group; a week_share for the returned week may stand in for the hand-back's share. One he hasn't applied yet isn't expected
 * (he counts it after the confirm).
 */
function pushBehind(ret, pushed, late = []) {
  if (!isObj(pushed)) return ["no econ_treasury pushed"];
  const have = new Map();
  for (const w of (Array.isArray(pushed.weeks) ? pushed.weeks : [])) if (isObj(w) && w.id) have.set(String(w.id), w);
  if (isObj(pushed.week) && pushed.week.id) have.set(String(pushed.week.id), pushed.week);
  const seen = seenIn(pushed);
  const out = [];
  for (const [i, w] of [ret.week, ...(ret.weeks || [])].entries()) {
    const x = have.get(w.id);
    if (!x) { out.push(`${w.id} missing`); continue; }
    const want = Object.fromEntries(GROUPS.map((g) => [g, int(w.spent[g])]));
    for (const e of late) {
      if (e.kind === "budget_spend" && seen.has(e.key) && e.data.week === w.id && GROUPS.includes(e.data.group)) want[e.data.group] += int(e.data.amount);
    }
    for (const g of GROUPS) if (int((x.spent || {})[g]) !== want[g]) out.push(`${w.id}.spent.${g} ${int((x.spent || {})[g])} / ${want[g]}`);
    if (i === 0) {
      const share = late.filter((e) => e.kind === "week_share" && e.data.week === w.id).pop();
      for (const f of WEEK_FIELDS) if (nullNum(x[f]) !== nullNum(w[f]) && !(share && nullNum(x[f]) === nullNum(share.data[f]))) out.push(`${w.id}.${f}`);
    }
  }
  return out;
}
async function confirmReturn(actor, confirmSha, b) {
  const out = await tx(async () => {
    const own = (await PC().ownership()).budget;
    const done = await C.meta("returned:budget");
    if (own.owner === "pepe" && done && done.sha === confirmSha) return Object.assign({ ok: true, dup: true, owner: "pepe" }, done);
    if (own.owner !== "cutting" || !own.return_sha) throw refuse(409, "not_returning", "the budget isn't being handed back - roll back first (it hands the week back)");
    if (own.return_sha !== confirmSha) throw refuse(409, "sha_differs", `that isn't the sha handed back (${k12(own.return_sha)}...)`);
    const s = await storedReturn(confirmSha);
    const ret = s ? parse(s.text, null) : null;
    if (!ret) throw refuse(500, "no_return", "the hand-back isn't stored - cancel and roll back again");
    const d = (await getQuery("SELECT doc, updated FROM econ_docs WHERE name = 'econ_treasury'").catch(() => []))[0];
    const rm = (await C.meta(`budget_return:${confirmSha}`)) || {};
    const wall = Number(rm.wall) || Number(own.return_at) || 0;      // econ_docs.updated is the wall clock
    const t0 = Number(rm.at) || Number(own.return_at) || 0;          // incentive_spends.ts the policy clock
    const pushedDoc = d ? parse(d.doc, null) : null;
    const late = await lateEffects(wall);
    const fields = !d ? ["no push"] : Number(d.updated) < wall ? [`pushed ${iso(Number(d.updated))}, before the hand-back ${iso(wall)}`] : pushBehind(ret, pushedDoc, late);
    if (fields.length) throw refuse(409, "push_behind", `Pepe's push doesn't carry the totals handed back yet (${fields.slice(0, 12).join(", ")}) - push, then confirm`, { fields });
    const counted = late.filter((e) => e.kind === "budget_spend" && seenIn(pushedDoc).has(e.key)).map((e) => e.key);
    const paidLate = (await getQuery("SELECT COUNT(*) AS n FROM incentive_spends WHERE status = 'paid' AND key NOT LIKE 'import:%' AND ts > ?", [t0]))[0];
    if (Number(paidLate.n)) throw refuse(409, "changed_since", `${paidLate.n} spend(s) paid after the hand-back - cancel and roll back again`);
    const at = nowMs();
    const flipKey = own.handover_key;
    const eids = [ret.week.id, ...(ret.weeks || []).map((w) => w.id)];
    const marks = eids.map(() => "?").join(",");
    const res = await moneyGuard(async () => {
      await PC().putOwner("budget", "pepe", { by: actor, note: str(b.note, 300) || "rollback confirmed" });
      await C.setMeta("returned:budget", { sha: confirmSha, at, by: actor, flip_key: flipKey, late: counted.slice(0, 200) });
      const a = flipKey ? await runQuery("UPDATE incentive_spends SET status = 'returned' WHERE key LIKE ? AND status = 'paid'", [`${IMPORT_PREFIX}${k12(flipKey)}:%`]) : { changes: 0 };
      const bb = await runQuery(`UPDATE incentive_spends SET status = 'returned' WHERE status = 'paid' AND eid IN (${marks})`, eids);
      const cc = await runQuery(`UPDATE incentive_settled SET grp = NULL, amount = 0, source = 'returned' WHERE grp IS NOT NULL AND eid IN (${marks})`, eids);
      if (flipKey) {
        const r = (await getQuery("SELECT verify FROM policy_handovers WHERE key = ?", [flipKey]))[0];
        const v = r ? parse(r.verify, {}) : {};
        v.returned = { sha: confirmSha, at, by: actor };
        await runQuery("UPDATE policy_handovers SET state = 'returned', verify = ? WHERE key = ? AND feature = 'budget'", [JSON.stringify(v), flipKey]);
        const fl = (await C.meta(`budget_flip:${flipKey}`)) || {};
        await C.setMeta(`budget_flip:${flipKey}`, Object.assign(fl, { returned_at: at, returned_sha: confirmSha }));
      }
      await runQuery("UPDATE policy_handovers SET state = 'confirmed' WHERE key = ? AND feature = 'budget_return'", [confirmSha]);
      const spends = ((a && a.changes) || 0) + ((bb && bb.changes) || 0), settled = (cc && cc.changes) || 0;
      await C.audit({ by: actor, via: "handover", engine: "feature:budget", old: "cutting", new: "pepe",
                      note: `rollback confirmed ${k12(confirmSha)}, ${spends} spend rows and ${settled} settled rows retired` });
      await H().audit(actor, "rollback_confirm", { feature: "budget", key: confirmSha, flip_key: flipKey, retired: { spends, settled } });
      return { spends, settled };
    });
    return { ok: true, owner: "pepe", key: confirmSha, retired: res, at };
  });
  if (!out.dup) {
    PC().forget();
    await PC().refresh().catch(() => {});
    try { require("../funding").reapplyPolicy(); } catch (e) { /* funding not loaded */ }
    alert(`budget-rollback-done:${confirmSha.slice(0, 16)}`, `Economy budget rolled back to Pepe by ${actor}`,
          `Pepe has the site's totals (hand-back ${k12(confirmSha)}) and owns the week again; ${out.retired.spends} spend rows and ${out.retired.settled} settled rows were retired here.`);
  }
  return out;
}
async function cancelReturn(actor, b) {
  const out = await tx(async () => {
    const own = (await PC().ownership()).budget;
    if (!own.return_sha) return { ok: true, dup: true, owner: own.owner };
    if (own.owner !== "cutting") throw refuse(409, "not_returning", `the budget is ${own.owner}`);
    // the budget effects written since the hand-back (a 04:00 UTC run paid from the pool while the week was being handed back): the site
    // keeps the week, so it counts them in its own record here - the ones Pepe's push doesn't say he counted - and acks them (Pepe never
    // applies them: with his switch on he leaves them waiting, never acked unapplied)
    const rm = (await C.meta(`budget_return:${own.return_sha}`)) || {};
    const late = await lateEffects(Number(rm.wall) || Number(own.return_at) || 0);
    const d = (await getQuery("SELECT doc FROM econ_docs WHERE name = 'econ_treasury'").catch(() => []))[0];
    const seen = seenIn(d ? parse(d.doc, null) : null);
    const t = nowMs();
    const folded = [];
    for (const e of late) {
      if (e.kind === "budget_spend" && !seen.has(e.key) && /^W\d{4}-\d{2}-\d{2}$/.test(String(e.data.week || "")) && GROUPS.includes(e.data.group) && int(e.data.amount) > 0) {
        const key = `${RETURN_PREFIX}${k12(own.return_sha)}:${e.key}`.slice(0, 120);
        const r = await runQuery(`INSERT OR IGNORE INTO incentive_spends (key, eid, grp, flow, amount, vault, dest_kind, dest_ref, user_id, room, actor, status, code, why, via, ts, req_sha, result)
                                  VALUES (?, ?, ?, 'effect', ?, 'incentives', 'effect', ?, NULL, NULL, ?, 'paid', NULL, 'paid while the week was handed back', 'policy', ?, NULL, ?)`,
                                 [key, e.data.week, e.data.group, int(e.data.amount), String(e.key).slice(0, 120), String(actor || "").slice(0, 40), t,
                                  JSON.stringify({ ok: true, state: "paid", effect: e.key, week: e.data.week, group: e.data.group, amount: int(e.data.amount) })]);
        if (r && r.changes) folded.push(e.key);
      } else if (e.kind === "week_share" && /^W\d{4}-\d{2}-\d{2}$/.test(String(e.data.week || ""))) {
        await runQuery("INSERT OR IGNORE INTO incentive_weeks (eid, opened_at, via) VALUES (?, ?, 'epoch')", [e.data.week, C.nowS()]);
        await runQuery("UPDATE incentive_weeks SET share = ?, release_per_day = ? WHERE eid = ? AND share IS NULL", [int(e.data.share), int(e.data.release_per_day), e.data.week]);
      }
      if (!e.acked_at) await runQuery("UPDATE policy_effects SET acked_at = ? WHERE key = ? AND acked_at IS NULL", [Date.now(), e.key]);
    }
    await PC().putOwner("budget", "site", { by: actor, note: str(b.note, 300) || "rollback cancelled" });
    await C.audit({ by: actor, via: "handover", engine: "feature:budget", old: "cutting", new: "site",
                    note: `rollback cancelled ${k12(own.return_sha)}${folded.length ? `, ${folded.length} payout(s) of the 04:00 run counted here` : ""}` });
    await H().audit(actor, "rollback_cancel", { feature: "budget", key: own.return_sha, folded });
    return { ok: true, owner: "site", cancelled: true, key: own.return_sha, folded };
  });
  if (!out.dup) {
    PC().forget();
    await PC().refresh().catch(() => {});
    alert(`budget-rollback-cancel:${String(out.key).slice(0, 16)}:${Date.now()}`, `Economy budget rollback cancelled by ${actor}`, "The site keeps the incentive week; spends are taken again.");
  }
  return out;
}
/** The operator's copy of what a rollback would hand back now (read-only: nothing is written). */
async function exportNow({ actor = "operator" } = {}) {
  const own = (await readState({ full: false })).own;
  if (own.owner !== "site") throw refuse(409, "not_site", `the week is ${own.owner === "pepe" ? "Pepe's" : `being handed over (${own.owner})`} - nothing of the site's to export`);
  return returnExport({ actor, flipKey: own.handover_key });
}

// ── the smoke reads (after the flip) ──
async function smokeLines({ since }) {
  const T0 = Number(since) || 0;
  const lines = [];
  const add = (level, check, detail) => lines.push({ level, check, detail });
  const q = guardedQ();
  const beg = (await q("SELECT key, amount, status, ts, result FROM incentive_spends WHERE key LIKE 'beg:%' AND ts >= ? ORDER BY ts, rowid LIMIT 1", [T0 * 1000], "incentive_spends"))[0];
  if (!beg) add("WAIT", "keyed !beg", `no !beg since ${iso(T0 * 1000)}`);
  else {
    const moves = Number(((await q("SELECT COUNT(*) AS n FROM pool_moves WHERE key = ?", [`spend:${beg.key}`], "pool_moves"))[0] || {}).n) || 0;
    const cred = Number(((await q("SELECT COUNT(*) AS n FROM bot_credit_log WHERE ref = ? AND endpoint = 'spend'", [beg.key.slice(0, 80)], "bot_credit_log"))[0] || {}).n) || 0;
    const res = parse(beg.result, {}) || {};
    const tid = res.dest && res.dest.transactionId;
    const bonus = tid ? Number(((await q("SELECT COUNT(*) AS n FROM bonus_winners WHERE transactionId = ?", [tid], "bonus_winners"))[0] || {}).n) || 0 : 0;
    const ok = beg.status === "paid" && moves === 1 && cred === 1 && (res.vault !== "incentives" || bonus === 1 || !tid);
    add(ok ? "PASS" : "FAIL", "keyed !beg", `${k12(beg.key)}... ${beg.status} (${fmt(beg.amount)} PAT, move spend:... x${moves}, credit x${cred}${tid ? `, bonus x${bonus}` : ""})${ok ? " - paid once" : ""}`);
  }
  const lv = (await q("SELECT claimId, settled, created, amount FROM reserve_claims WHERE flow = 'incentives:levelup' AND created >= ? ORDER BY created, rowid LIMIT 1",
                      [new Date(T0 * 1000).toISOString().replace("T", " ").slice(0, 19)], "reserve_claims"))[0];
  if (!lv) add("WAIT", "web level-up claim", `no level-up claim since ${iso(T0 * 1000)} (the first may take a while)`);
  else {
    const mv = (await q("SELECT kind, via, legs FROM pool_moves WHERE key = ?", [`claim:${lv.claimId}`], "pool_moves"))[0];
    const sr = (await q("SELECT grp, source FROM incentive_settled WHERE claim_id = ?", [lv.claimId], "incentive_settled"))[0];
    const ok = Number(lv.settled) === 1 && mv && mv.kind === "settle" && mv.via === "site" && sr && sr.grp === "levelup" && sr.source === "site";
    add(ok ? "PASS" : "FAIL", "web level-up claim", `${k12(lv.claimId)}: ${ok ? "paid, debited and counted together (one transaction)" : `settled ${lv.settled}, move ${mv ? `${mv.kind}/${mv.via}` : "none"}, counted ${sr ? `${sr.grp}/${sr.source}` : "no"}`}`);
  }
  const old = Number(((await q("SELECT COUNT(*) AS n FROM reserve_claims WHERE settled = 0 AND COALESCE(queued, 0) = 0 AND flow LIKE 'incentives:%' AND created < ?",
                               [new Date(Date.now() - 60000).toISOString().replace("T", " ").slice(0, 19)], "reserve_claims"))[0] || {}).n) || 0;
  add(old ? "FAIL" : "PASS", "no incentives claim open older than 60 s", `${old}`);
  const tick = (await q(`SELECT m.key FROM pool_moves m JOIN pool_move_legs l ON l.move_key = m.key WHERE m.key LIKE 'g:turf-tick:%' AND l.pool = 'incentives' AND m.ts >= ? ORDER BY m.ts LIMIT 1`,
                        [T0 * 1000], "pool_moves"))[0];
  if (!tick) add("INFO", "gang tick", "not reachable on prod: no gang tick since 2026-10-31 (turf retired) - proven by the kit's gangtick leg and test/gangs-tick-budget.test.js");
  else {
    const sp = (await q("SELECT grp, status FROM incentive_spends WHERE key = ?", [tick.key], "incentive_spends"))[0];
    add(sp && sp.grp === "turf" && sp.status === "paid" ? "PASS" : "FAIL", "gang tick", `${tick.key}: ${sp ? `${sp.grp} ${sp.status}` : "no incentive_spends row"}`);
  }
  const rep = await metaOf(q, "budget_pepe");
  if (!rep) add("WAIT", "Pepe since the flip", "no report");
  else {
    const days = Object.entries((rep.guard || {}).days || {}).filter(([d]) => d >= new Date(T0 * 1000).toISOString().slice(0, 10));
    const hits = days.reduce((t, [, m]) => t + Object.values(m || {}).reduce((a, n) => a + int(n), 0), 0);
    // the hold's refusals happened before the flip: only a rise since the flip counts (the value at the flip is kept with it); an outbox or
    // an unknown spend still on its way (the held rewards sent after the follow) is a WAIT, not a FAIL
    const own = (await q("SELECT handover_key FROM policy_ownership WHERE feature = 'budget'", [], "policy_ownership"))[0] || {};
    const fl = own.handover_key ? (await metaOf(q, `budget_flip:${own.handover_key}`)) || {} : {};
    const refusals = Math.max(0, int(rep.hold_refusals) - int(fl.pepe_hold_refusals));
    const busy = int(rep.outbox) || int(rep.unknown);
    const level = hits || refusals ? "FAIL" : busy ? "WAIT" : "PASS";
    add(level, "Pepe since the flip", `mode ${rep.mode || "?"} · guard hits ${hits} · hold refusals since the flip ${refusals} · outbox ${int(rep.outbox)} · unknown ${int(rep.unknown)}` +
        (level === "WAIT" ? " - still sending (read again in a minute)" : ""));
  }
  return { ok: !lines.some((l) => l.level === "FAIL"), lines };
}

// ── the admin panel ──
async function adminHandover() {
  const st = await readState({ full: false });
  const own = st.own;
  const rep = st.pepe;
  const out = { owner: own.owner, since: own.since, by: own.by, handover_key: own.handover_key, return_sha: own.return_sha, freeze: st.freeze,
                pepe: rep ? { age_s: reportAge(st), hold: rep.hold, export: rep.export, drain: rep.drain, switch: rep.switch, held: rep.held, version: rep.version,
                              week_digest_ok: null } : null,
                import: st.imp ? { key: st.imp.key, at: st.imp.imported_at, by: st.imp.by, rows: (st.imp.verify || {}).rows || null, week: (st.imp.verify || {}).week || null } : null,
                drain: drainLines(st), verify_diff: {}, checks: [], flip_ready: false, can_force: false };
  if (st.imp && own.owner === "cutting" && !own.return_sha) {
    const c = await flipChecks({ key: st.imp.key, force: [] }).catch((e) => ({ error: e.message, checks: [] }));
    out.checks = (c.checks || []).map((x) => ({ level: x.ok ? "PASS" : "FAIL", check: x.code, detail: x.detail }));
    if (c.verify) {
      out.verify_diff = c.verify.diff;
      out.differs = c.verify.differs;
      if (out.pepe && c.p) out.pepe.week_digest_ok = !!(rep.week_digest && rep.week_digest === c.p.week_digest);
    }
    out.flip_ready = !!(c.checks && c.checks.length && c.checks.every((x) => x.ok));
    out.can_force = !!(c.checks && c.checks.length && c.checks.every((x) => x.ok || x.code === "verify_diff") && (c.differs || []).length);
  }
  return out;
}

function register(app, { isBotToken, addUser }) {
  app.post("/api/policy/bot/budget/report", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const b = req.body || {};
    if (!isBotToken(b.password)) return res.status(403).json({ ok: false, error: "unauthorized" });
    if (Number(req.get("content-length") || 0) > REPORT_MAX + 1024) return res.status(413).json({ ok: false, code: "too_big", error: `a report is at most ${REPORT_MAX} bytes` });
    const body = Object.assign({}, b);
    delete body.password;
    try { res.json(await report(body)); } catch (e) {
      if (e && e.status && e.code) return res.status(e.status).json(Object.assign({ ok: false, code: e.code, error: e.message }, e.extra || {}));
      console.error("[budgethandover] report:", e);
      res.status(500).json({ ok: false, error: "server_error" });
    }
  });
  // the owner's flip from /admin/economy#budgets: the class + Pepe's owner role (fresh), CSRF + same-site fetch, a note, the password step-up
  app.post("/api/admin/policy/budget/flip", addUser, async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!req.user || !req.user.userId) return res.status(401).json({ ok: false, error: "Sign in first." });
    const row = (await getQuery("SELECT class, username, userId, camfrogUsername FROM users WHERE userId = ?", [req.user.userId]).catch(() => []))[0];
    if (!require("../siteperms").can(row, "econ.telemetry_policy")) return res.status(403).json({ ok: false, error: "Admins only." });
    if (req.get("X-Requested-With") !== "fetch" || !require("../middleware/authGuard").sameSite(req)
        || !require("../pepecontrol").csrfOk(row.username, req.get("x-csrf-token"))) {
      return res.status(403).json({ ok: false, code: "cross_site", error: "Security check failed - reload the page." });
    }
    const SR = require("../staffroles");
    const me = await SR.ownerOf(row, "econ.telemetry_policy");
    if (!me) return res.status(403).json({ ok: false, code: "owner_only", error: SR.OWNER_ONLY });
    const b = req.body || {};
    const note = String(b.note || "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (note.length < 3) return res.status(400).json({ ok: false, code: "note", error: "Say why in the note - the flip is logged with it and every admin is told." });
    if (!KEY_RE.test(String(b.key || ""))) return res.status(400).json({ ok: false, code: "bad_key", error: "Name the imported hand-over (its key)." });
    try { await require("../econstore").stepUp(me, b); } catch (e) { return res.status(e.status || 403).json({ ok: false, code: e.code || null, error: e.message }); }
    const actor = me.camfrogUsername ? `${me.username} (${String(me.camfrogUsername).trim().toLowerCase()})` : me.username;
    try {
      res.json(await flipBudget({ key: String(b.key), actor: actor.slice(0, 60), auditId: me.userId, via: "admin", note, force: Array.isArray(b.force) ? b.force.map(String).slice(0, 20) : [], inServer: true }));
    } catch (e) {
      if (e && e.status && e.code) return res.status(e.status).json(Object.assign({ ok: false, code: e.code, error: e.message }, e.extra || {}));
      console.error("[budgethandover] flip:", e);
      res.status(500).json({ ok: false, error: "failed" });
    }
  });
}

module.exports = { init, register, report, freeze, drain, drainLines, readState, guardedQ, importBudget, verifyBudget, verifyAt, flipBudget, flipChecks, rollbackBudget,
                   returnExport, exportNow, smokeLines, adminHandover, storeReport, cleanReport, docsDiff, pushBehind, lateEffects, windowWhy, weekStartOf, canon, balanceAt,
                   claimsOpen, linesPass, flushAlerts, Refuse, KEY_RE, RESERVED_PREFIXES, IMPORT_PREFIX, RETURN_PREFIX, REPORT_FRESH_FLIP_S, REPORT_FRESH_IMPORT_S, REPORT_MAX, BLOB_MAX };
