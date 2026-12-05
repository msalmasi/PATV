// jackpotflows.js — the House's (casino jackpot's) site-side flows, per day, for Pepe's vault flow table (1.99gx).
//
// The House is SUM(jackpot_rakes.amount). Pepe logs every jackpot movement HE makes (POST
// /api/g/heist/jackpot-adjust), but the wheel's stakes and prizes - and a few other site flows - happen here,
// so his table used to show them only as a small "Website" residual (change minus his own net). This sums
// the rakes per America/New_York day (the day Pepe's ledger uses, pepe_vaultlog._vl_day) by what made them:
//
//   wheel_spins row (spinId joins):  first + row of a spin = its stake ("wheel spins"); a later + row = a
//                                    jackpot reseed from the Reserve (v1 wheelReseed); a - row = a prize
//                                    ("wheel prizes": regular slices via funding.wheelDraw and the jackpot
//                                    slice), or a refund when the spin FAILED
//   spinId "bj:..." / NULL           the website's blackjack table (wager in, payout out). Untagged NULL rows
//                                    are older blackjack rows - or, out only, a funded reward (below)
//   spinId "cbj:<table>:r<n>"        1.99lj: the casino backend's blackjack tables (lost stakes in, winners' profit out)
//   spinId "lotto:T<draw>"           1.99ml: the lotto backend - 60% of every ticket in, the fixed prizes out
//   spinId "fund:<flow>"             a reward the PAT Routing table sends to the House (funding.takeFunds)
//   spinId "shop-order:<id>"         official store boosts (shop.js)
//   spinId "admin:..."               an admin's manual adjustment (/api/g/wheel/jackpot)
//   spinId "bot:..."                 Pepe's own adjustments - he has them already: reported apart, never itemised
//   any other spinId                 untagged (before 1.99gx: Pepe's adjustments and admin ones looked alike)
//
// open/close are the House's balance at the day's NY midnights, so Pepe's "Website" column (the change minus
// every itemised flow) is what's really unexplained - ~0, unless an untracked flow appears.
//
// 1.99app vault flows - the split report (POST {split: 1}; without it the answer is exactly the one above). Staking capital
// moves are not income or loss, and the weekly Treasury payout has its own column, so each day ALSO carries:
//   staking   {in, out}   the House rows of the capital flow "vaults" (capital/vaults.js transfer -> capital/core.js legs:
//                         the nightly cut-off's queued deposits / withdrawals, the Auto rebalance), named
//                         "vault deposits" / "vault withdrawals" / "vault rebalances" / "vault: <why>".
//                         Rows before 1.99app have spinId "capital:vaults" (the kind is read from jackpotId "cap-<mk>-<i>":
//                         mk "cap:vt:q<n>-house" = a queued request's House leg, + deposit / - withdrawal; any other mk -
//                         "cap:vt:vt<n>" - by its pool_moves row's why); newer ones "capital:vaults:<why>".
//                         Taken OUT of in / out. Every other capital flow (the markets' fees, seeds, loans) is income:
//                         a site flow "capital: <flow>".
//   treasury  {in, out}   the House legs of the weekly waterfall (policy/apply.js: spinId "policy:<leg>"), "treasury: <leg>" -
//                         taken OUT of in / out. 1.99app econ flows (A1): a capital "vaults" move whose why is the v1 "protocol
//                         dividend" (a vault -> the Reserve) or a "vault top-up" (the Reserve -> a vault) is the Treasury's too, not
//                         staking: "treasury: protocol dividend" / "treasury: vault top-up" (here and in the pools section)
//   "fed:<tag>" rows become site flows named by their tag ("fed-mint", "vault fed loan", ...); untagged rows stay untagged,
//   with untagged.by {<spinId prefix> | "noprefix": net PAT} (escrow:* fees stay there - Pepe logs his own).
// With split and pools: [<pool key>, ...] the answer also has pools {<key>: {<day>: {open, close, staking, treasury}}} for the
// site pools asked for (poolFlows below): the other legs of those moves, from pool_moves + pool_move_legs, and the pool's
// balance at the day's NY midnights (open / close, like the House's). Pepe's own snapshot of a pool is taken whenever his
// tick first runs that day; from the DST start (2027-03-14) the 04:00 UTC cut-off and waterfall ARE New York midnight, so his
// snapshot may or may not hold their legs while the staking / treasury columns put them on the new day - with the site's
// open / close both sides agree.
"use strict";
// 1.99app econ flows: dbUtils is required on first use, so a module that only needs the pure helpers (or brings its own read-only
// connection: tools/econflows-backfill.js) never opens ./myapp.db
const getQuery = (sql, params) => require("./dbUtils").getQuery(sql, params);

const TZ = "America/New_York";
const MAX_DAYS = 92;
const LOOKBACK_MS = 2 * 3600 * 1000;    // a reseed's spin may have been staked just before the range
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// 1.99app vault flows: the pools section
const POOL_KEY_RE = /^[a-z0-9_:.-]{1,40}$/;
const MAX_POOLS = 12;
const NOT_POOLS = new Set(["jackpot", "house", "casino"]);    // the House is jackpot_rakes (the days above), never a pool

const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
function nyDay(ms) {
  const p = {};
  for (const x of fmt.formatToParts(new Date(ms))) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}`;
}
// the UTC instant (ms) of 00:00 New York time on `day` (04:00 UTC in summer, 05:00 in winter)
function nyMidnight(day) {
  const [y, m, d] = day.split("-").map(Number);
  for (const h of [4, 5, 3, 6]) {
    const t = Date.UTC(y, m - 1, d, h);
    if (nyDay(t) === day && nyDay(t - 1) !== day) return t;
  }
  return Date.UTC(y, m - 1, d, 5);
}
function nextDay(day) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
// SQLite CURRENT_TIMESTAMP text (UTC) <-> ms
const sqlTs = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const tsMs = (s) => Date.parse(String(s).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? "" : "Z"));

/** from..to (NY days, inclusive) -> {days, start, end} (ms of the NY midnights); throws "bad range" / "range too long". */
function range(from, to) {
  if (!DAY_RE.test(String(from)) || !DAY_RE.test(String(to)) || from > to) throw new Error("bad range");
  const days = [];
  for (let d = from; d <= to && days.length <= MAX_DAYS; d = nextDay(d)) days.push(d);
  if (days.length > MAX_DAYS) throw new Error("range too long");
  return { days, start: nyMidnight(from), end: nyMidnight(nextDay(to)) };
}

// ── 1.99app vault flows: naming the staking capital moves ──
const VAULT_WHY = { "vault deposit": "vault deposits", "vault withdrawal": "vault withdrawals", "auto rebalance": "vault rebalances" };
const TOPUP_RE = /top-?up|floor/i;
const DIVIDEND_RE = /protocol dividend/i;
/** 1.99app econ flows (A1): a capital "vaults" move that is the Treasury's, not staking -> its treasury name, else null. The v1
 *  protocol dividend (capital/vaults.js dividends(): a vault's excess -> the Reserve) and the Reserve top-up of a vault that
 *  runs short (topup(): "vault top-up") move protocol PAT between the Reserve and the vaults - no staker deposits or withdraws. */
function vaultsTreasuryName(why) {
  const w = String(why == null ? "" : why).trim();
  if (DIVIDEND_RE.test(w)) return "treasury: protocol dividend";
  if (TOPUP_RE.test(w)) return "treasury: vault top-up";
  return null;
}
/** A capital "vaults" move's why (capital/vaults.js transfer) -> its column name (a treasury one: vaultsTreasuryName). */
function stakingName(why) {
  const w = String(why == null ? "" : why).trim();
  if (VAULT_WHY[w]) return VAULT_WHY[w];
  return vaultsTreasuryName(w) || "vault: " + (w || "vault move");
}
/** -> {kind: "staking"|"treasury", name} for a capital "vaults" move's why. */
function vaultsKind(why) {
  const t = vaultsTreasuryName(why);
  return t ? { kind: "treasury", name: t } : { kind: "staking", name: stakingName(why) };
}
/** capital/core.js legs() wrote a House leg's jackpotId as "cap-<mk>-<i>" -> mk (null if it isn't one). */
function legacyMk(jid) {
  const m = /^cap-(.+)-\d+$/.exec(String(jid == null ? "" : jid));
  return m ? m[1] : null;
}
const isQueueMk = (mk) => /^cap:vt:q\d+-/.test(String(mk || ""));
/** A pre-1.99app House row (spinId exactly "capital:vaults"): a queued request's House leg (mk "cap:vt:q<n>-house") is a deposit
 *  when it adds to the House, a withdrawal when it takes; a "cap:vt:vt<n>" move is an Auto rebalance unless its pool_moves row
 *  says floor / top-up (1.99app A1: then the Treasury's "vault top-up"); a v1 dividend ("cap:vt:div-<vault>-<ts>") is the
 *  Treasury's "protocol dividend" with or without its pool_moves row; anything else by its pool_moves why.
 *  `whyOf` (Map mk -> why) holds the pool_moves rows. -> {kind: "staking"|"treasury", name} */
function legacyVaultsKind(r, whyOf) {
  const amt = Number(r.amount) || 0;
  const mk = legacyMk(r.jid) || "";
  if (isQueueMk(mk)) return { kind: "staking", name: amt > 0 ? "vault deposits" : "vault withdrawals" };
  const why = whyOf ? whyOf.get(mk) : undefined;
  if (/^cap:vt:div-/.test(mk)) return { kind: "treasury", name: "treasury: protocol dividend" };
  if (/^cap:vt:vt\d+$/.test(mk)) return TOPUP_RE.test(String(why || "")) ? { kind: "treasury", name: "treasury: vault top-up" } : { kind: "staking", name: "vault rebalances" };
  return vaultsKind(why);
}
/** pool_moves why for each key (the LEFT JOIN, done as one lookup per 400 keys); a site without the pools tables -> empty.
 *  `q` (1.99app econ flows): the query function - a read-only connection's, default dbUtils'. */
async function moveWhys(keys, q = getQuery) {
  const m = new Map();
  for (let i = 0; i < keys.length; i += 400) {
    const part = keys.slice(i, i + 400);
    let rows;
    try {
      rows = await q(`SELECT key, why FROM pool_moves WHERE key IN (${part.map(() => "?").join(",")})`, part);
    } catch (e) {
      if (/no such table/i.test(String(e && e.message))) return m;
      throw e;
    }
    for (const r of rows) m.set(r.key, r.why);
  }
  return m;
}

// -> {kind: "site"|"bot"|"untagged"|"staking"|"treasury", dir: "in"|"out", name}
// `opts.split` (1.99app vault flows): capital / policy / fed rows as the header says; without it, exactly the 1.99gx answer.
function classify(r, staked, opts) {
  const split = !!(opts && opts.split);
  const amt = Number(r.amount) || 0;
  const dir = amt > 0 ? "in" : "out";
  const sid = r.spinId == null ? null : String(r.spinId);
  if (r.wsid) {
    if (amt > 0) {
      if (!staked.has(sid)) { staked.add(sid); return { kind: "site", dir, name: "wheel spins", stake: true }; }
      return { kind: "site", dir, name: "wheel reseeds" };
    }
    return { kind: "site", dir, name: r.wres === "FAILED" ? "wheel refunds" : "wheel prizes" };
  }
  if (sid === null) return { kind: "site", dir, name: amt > 0 ? "web blackjack" : "web blackjack / rewards" };
  if (sid.startsWith("bj:")) return { kind: "site", dir, name: "web blackjack" };
  if (sid.startsWith("cbj:") || sid.startsWith("chm:") || sid.startsWith("crl:")) return { kind: "site", dir, name: "casino tables" };   // chm: hold'em rake (1.99lv)   // 1.99lj: the casino backend (casino/money.js)
  if (sid.startsWith("lotto:")) return { kind: "site", dir, name: "lotto (tickets / fixed prizes)" };   // 1.99ml: lotto/service.js
  if (sid.startsWith("fund:")) return { kind: "site", dir, name: "funded: " + (sid.slice(5).split(":")[0] || "reward") };
  if (sid.startsWith("shop-order:")) return { kind: "site", dir, name: "store boosts" };
  if (sid.startsWith("admin:")) return { kind: "site", dir, name: "admin (website)" };
  if (split) {
    // 1.99app vault flows: capital/core.js legs() - "capital:<flow>" (before 1.99app) or "capital:<flow>:<why>"
    if (sid.startsWith("capital:")) {
      const rest = sid.slice(8);
      const i = rest.indexOf(":");
      const flow = i < 0 ? rest : rest.slice(0, i);
      if (flow === "vaults") return Object.assign({ dir }, i < 0 ? legacyVaultsKind(r, opts.whyOf) : vaultsKind(rest.slice(i + 1)));
      return { kind: "site", dir, name: "capital: " + (flow || "move") };
    }
    if (sid.startsWith("policy:")) return { kind: "treasury", dir, name: "treasury: " + (sid.slice(7).split(":")[0] || "policy") };
    if (sid.startsWith("fed:")) return { kind: "site", dir, name: sid.slice(4).split(":")[0] || "fed" };   // fed/service.js leg(): the Fed's tags
  }
  if (sid.startsWith("policy:")) return { kind: "site", dir, name: "treasury: " + (sid.slice(7).split(":")[0] || "policy") };   // Phase 4: policy/apply.js (the waterfall's House legs)
  if (sid.startsWith("bot:")) return { kind: "bot", dir };
  return { kind: "untagged", dir };
}
/** An untagged row's spinId prefix (the part before the first ":"), "noprefix" when it has none. */
const prefixOf = (sid) => {
  const s = sid == null ? "" : String(sid);
  const i = s.indexOf(":");
  return i > 0 ? s.slice(0, i) : "noprefix";
};

// Per NY day from..to (inclusive): {day, open, close, spins, in: {name: PAT}, out: {name: PAT}, bot, untagged}
// opts.split (1.99app vault flows): + staking {in, out}, treasury {in, out}, untagged.by - see the header
async function summary(from, to, opts = {}) {
  const split = !!(opts && opts.split);
  const { days, start, end } = range(from, to);
  const base = Number((await getQuery("SELECT COALESCE(SUM(amount), 0) AS t FROM jackpot_rakes WHERE timestamp < ?",
                                      [sqlTs(start)]))[0].t) || 0;
  const rows = await getQuery(
    `SELECT j.jackpotId AS jid, j.spinId AS spinId, j.amount AS amount, j.timestamp AS ts, w.spinId AS wsid, w.result AS wres
       FROM jackpot_rakes j LEFT JOIN wheel_spins w ON w.spinId = j.spinId
      WHERE j.timestamp >= ? AND j.timestamp < ? ORDER BY j.rowid`, [sqlTs(start - LOOKBACK_MS), sqlTs(end)]);
  const copts = { split, whyOf: null };
  if (split) {
    // the pre-1.99app "capital:vaults" rows that aren't a queued request's House leg: their move's why (pool_moves)
    const mks = new Set();
    for (const r of rows) {
      if (r.spinId !== "capital:vaults") continue;
      const mk = legacyMk(r.jid);
      if (mk && !isQueueMk(mk)) mks.add(mk);
    }
    copts.whyOf = await moveWhys([...mks]);
  }
  const out = {};
  for (const d of days) {
    out[d] = { day: d, open: null, close: null, spins: 0, in: {}, out: {}, bot: { in: 0, out: 0 }, untagged: { in: 0, out: 0 } };
    if (split) {
      out[d].untagged.by = {};
      out[d].staking = { in: {}, out: {} };
      out[d].treasury = { in: {}, out: {} };
    }
  }
  const staked = new Set();
  const net = {};
  for (const r of rows) {
    const ms = tsMs(r.ts);
    const c = classify(r, staked, copts);
    if (!(ms >= start)) continue;          // lookback rows: only for telling a stake from a reseed
    const d = nyDay(ms);
    if (!out[d]) continue;
    const amt = Number(r.amount) || 0;
    net[d] = (net[d] || 0) + amt;
    const row = out[d];
    if (c.kind === "site") {
      row[c.dir][c.name] = (row[c.dir][c.name] || 0) + Math.abs(amt);
      if (c.stake) row.spins += 1;
    } else if (c.kind === "staking" || c.kind === "treasury") {
      row[c.kind][c.dir][c.name] = (row[c.kind][c.dir][c.name] || 0) + Math.abs(amt);
    } else {
      row[c.kind][c.dir] += Math.abs(amt);
      if (split && c.kind === "untagged") {
        const p = prefixOf(r.spinId);
        row.untagged.by[p] = (row.untagged.by[p] || 0) + amt;
      }
    }
  }
  let bal = base;
  for (const d of days) {
    out[d].open = bal;
    bal += net[d] || 0;
    out[d].close = bal;
  }
  return days.map((d) => out[d]);
}

// ── 1.99app vault flows: the pools section ──
/** The pool keys asked for: valid (POOL_KEY_RE), never the House, no repeats, at most MAX_POOLS. Not an array -> null. */
function poolKeys(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const k of list) {
    if (typeof k !== "string" || !POOL_KEY_RE.test(k) || NOT_POOLS.has(k) || out.includes(k)) continue;
    out.push(k);
    if (out.length >= MAX_POOLS) break;
  }
  return out;
}
/**
 * 1.99app vault flows (review VF-1 / R3-1): each pool's balance at the NY midnights of `days` -> Map key -> {<day>: {open, close}},
 * for the pools in `ks` that exist. The balance now minus every leg at or after the instant: exact, because every change to a
 * pool's balance writes a pool_move_legs row (moves, charges, funds, claims, the rollback and the imports alike - the same
 * reading as policy/budgethandover.js balanceAt). ONE statement (the pools row + its legs summed per NY day), so a move that
 * lands while it reads can't fall between two reads.
 */
async function poolBalances(days, start, end, ks, q = getQuery) {
  const n = days.length;
  const bounds = days.slice(1).map(nyMidnight).concat([end]);   // bucket i (days[i]) ends at bounds[i]; bucket n = after `to`
  const qs = ks.map(() => "?").join(",");
  const when = bounds.map((_, i) => `WHEN ts < ? THEN ${i}`).join(" ");
  const rows = await q(
    `SELECT p.key AS pool, p.balance AS balance, s.b AS b, s.t AS t
       FROM pools p LEFT JOIN (
         SELECT pool, CASE ${when} ELSE ${n} END AS b, SUM(amount) AS t
           FROM pool_move_legs WHERE pool IN (${qs}) AND ts >= ? GROUP BY pool, b) s ON s.pool = p.key
      WHERE p.key IN (${qs})`, [...bounds, ...ks, start, ...ks]);
  const per = new Map();
  for (const r of rows) {
    let x = per.get(r.pool);
    if (!x) per.set(r.pool, (x = { balance: Math.trunc(Number(r.balance) || 0), sums: new Array(n + 1).fill(0) }));
    if (r.b != null) x.sums[Number(r.b)] += Math.trunc(Number(r.t) || 0);
  }
  const out = new Map();
  for (const [k, x] of per) {
    const at = {};
    let bal = x.balance - x.sums[n];            // the balance at the NY midnight that ends `to`
    for (let i = n - 1; i >= 0; i--) {
      at[days[i]] = { open: bal - x.sums[i], close: bal };
      bal -= x.sums[i];
    }
    out.set(k, at);
  }
  return out;
}
/**
 * For each site pool in `keys` (a pools row; unknown keys are left out): per NY day from..to (the days of summary())
 * {open, close, staking: {in, out}, treasury: {in, out}}:
 *   open/close  the pool's balance at the day's NY midnights (poolBalances) - what Pepe's table uses for a site pool, as it uses
 *               the House's, so a leg at 04:00:05 UTC in summer (00:00:05 New York) sits on the same day in the balance change
 *               and in the columns below
 *   staking     the legs of capital "vaults" moves (pool_moves flow "vaults": the cut-off's deposits, withdrawals, rebalances),
 *               named like the House's (stakingName of the move's why); 1.99app A1: a "protocol dividend" / "vault top-up" move's
 *               legs are treasury ("treasury: protocol dividend" / "treasury: vault top-up")
 *   treasury    the legs of the weekly waterfall (policy/apply.js poolLeg: via "policy", flow = the leg's why - "waterfall
 *               stakers" / "waterfall fed" / "waterfall incentives"; and its Fed loan repayment, flow "vault fed loan repaid",
 *               whose move key is the waterfall's "wf-<epoch>-<vault>-loan:<side>"), named "treasury: <flow>"
 * Nothing else. -> {<key>: {<day>: {...}}}
 */
async function poolFlows(from, to, keys) {
  const { days, start, end } = range(from, to);
  const out = {};
  const ks = poolKeys(keys) || [];
  if (!ks.length) return out;
  const qs = ks.map(() => "?").join(",");
  let bals, rows;
  try {
    bals = await poolBalances(days, start, end, ks);
    if (!bals.size) return out;
    rows = await getQuery(
      `SELECT l.pool AS pool, l.amount AS amount, l.ts AS ts, m.flow AS flow, m.why AS why
         FROM pool_move_legs l JOIN pool_moves m ON m.key = l.move_key
        WHERE l.pool IN (${qs}) AND l.ts >= ? AND l.ts < ?
          AND (m.flow = 'vaults' OR (m.via = 'policy' AND (m.flow LIKE 'waterfall%' OR m.key LIKE 'wf-%')))
        ORDER BY l.ts, l.rowid`, [...ks, start, end]);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return out;    // a site without the pools tables: no site pools
    throw e;
  }
  for (const k of ks) {
    const at = bals.get(k);
    if (!at) continue;
    out[k] = {};
    for (const d of days) out[k][d] = { open: at[d].open, close: at[d].close, staking: { in: {}, out: {} }, treasury: { in: {}, out: {} } };
  }
  for (const r of rows) {
    const p = out[r.pool];
    const amt = Math.trunc(Number(r.amount) || 0);
    if (!p || !amt) continue;
    const day = p[nyDay(Number(r.ts))];
    if (!day) continue;
    const dir = amt > 0 ? "in" : "out";
    let col, name;
    if (r.flow === "vaults") ({ kind: col, name } = vaultsKind(r.why));     // 1.99app A1: a dividend / Reserve top-up is the Treasury's
    else [col, name] = ["treasury", "treasury: " + (r.flow || "policy")];
    day[col][dir][name] = (day[col][dir][name] || 0) + Math.abs(amt);
  }
  return out;
}

const isSplit = (v) => v === 1 || v === true || v === "1";

function register(app, { isBotToken }) {
  // POST {password: <bot token>, from, to} (NY days, YYYY-MM-DD)
  // 1.99app vault flows: + split: 1 (staking / treasury / untagged.by on each day) and, with it, pools: [<pool key>, ...]
  app.post("/api/g/vault/jackpot-flows", async (req, res) => {
    const b = req.body || {};
    if (!isBotToken(b.password)) return res.status(403).json({ ok: false, error: "unauthorized" });
    try {
      const to = DAY_RE.test(String(b.to || "")) ? b.to : nyDay(Date.now());
      const from = DAY_RE.test(String(b.from || "")) ? b.from : to;
      const split = isSplit(b.split);
      const body = { ok: true, tz: TZ, from, to, days: await summary(from, to, { split }) };
      if (split && Array.isArray(b.pools)) body.pools = await poolFlows(from, to, b.pools);
      res.json(body);
    } catch (e) {
      res.status(/range/.test(e.message) ? 400 : 500).json({ ok: false, error: e.message });
    }
  });
}

module.exports = { register, summary, poolFlows, poolBalances, poolKeys, classify, stakingName, nyDay, nyMidnight, nextDay, TZ,
                   // 1.99app econ flows (econflows.js reuses them; no behaviour change)
                   range, sqlTs, tsMs, moveWhys, legacyMk, isQueueMk, LOOKBACK_MS, MAX_DAYS, DAY_RE, vaultsKind, vaultsTreasuryName,
                   legacyVaultsKind, prefixOf };
