#!/usr/bin/env node
// tools/econflows-backfill.js — 1.99app econ flows: compute the daily PAT flows (econflows.js) over a range from the shell, READ-ONLY.
//
//   node tools/econflows-backfill.js [--db ./myapp.db] --from YYYY-MM-DD --to YYYY-MM-DD [--rev N] [--audit] [--types] [--flows]
//                                    [--floor transactions=<rowid>,jackpot_rakes=<rowid>,bonus_winners=<rowid>]
//
// The database is opened READ-ONLY (sqlite3 OPEN_READONLY): nothing is written - not the cache (econ_flow_days is the server's,
// filled by its own job; a second writer would contend with its single connection), not a pragma. The days are computed newest
// first in 7-day chunks, the balances carried backwards (one "balance now" read per run), exactly as the server's job does - and,
// as the server does, a day older than 29 days (by the wall clock) that the server has cached keeps that doc's turf-inbox flows and
// keys (S9) and its in-flight values: the claim / intent / inbox rows behind them are pruned at 30 days.
// It prints counts and amounts only:
//   per day     coverage, paid / taken / net to players, staking, treasury, residual, unexplained, unclassified n, unmapped n, supply gap
//   --audit     the one-time rowid check: in transactions / jackpot_rakes / bonus_winners, how many rows have a timestamp earlier than
//               the row before them (LAG over rowid), and the rowid floor the bisection may trust (after the last such row)
//   --types     the wallet types no rule matched (with counts) - to this terminal only
//   --flows     the pool flows FLOW_CAT doesn't know (claim flows cut to their prefix; room / gang keys never printed)
//   --rev N     how many days the server's cache holds at a rev other than N (read only)
"use strict";
const path = require("path");
const sqlite3 = require("sqlite3");

function args(argv) {
  const a = { db: "./myapp.db" };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === "--db") a.db = v();
    else if (k === "--from") a.from = v();
    else if (k === "--to") a.to = v();
    else if (k === "--rev") a.rev = Number(v());
    else if (k === "--floor") a.floor = v();
    else if (k === "--audit") a.audit = true;
    else if (k === "--types") a.types = true;
    else if (k === "--flows") a.listFlows = true;
    else if (k === "-h" || k === "--help") a.help = true;
    else { a.bad = k; }
  }
  return a;
}
const fmt = (n) => (n === null || n === undefined ? "n/a" : (n < 0 ? "-" : "") + Math.abs(Math.trunc(n)).toLocaleString("en-US"));

function open(file) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (e) => (e ? reject(e) : resolve(db)));
  });
}

/** The server's cached docs for `days` (econ_flow_days, read only) -> Map day -> {rev, doc}; none before the server cached a day. */
async function cachedDocs(q, days) {
  const out = new Map();
  try {
    for (const r of await q(`SELECT day, rev, doc FROM econ_flow_days WHERE day IN (${days.map(() => "?").join(",")})`, days)) {
      let doc = null;
      try { doc = JSON.parse(r.doc); } catch (e) { doc = null; }
      if (doc) out.set(r.day, { rev: Number(r.rev), doc });
    }
  } catch (e) {
    if (!/no such table/i.test(String(e.message))) throw e;
  }
  return out;
}

async function audit(q) {
  for (const t of ["transactions", "jackpot_rakes", "bonus_winners"]) {
    let r;
    try {
      r = (await q(`SELECT COUNT(*) AS n, MAX(rid) AS last FROM (SELECT rowid AS rid, timestamp AS ts, LAG(timestamp) OVER (ORDER BY rowid) AS prev FROM ${t})
                    WHERE prev IS NOT NULL AND ts < prev`))[0];
    } catch (e) {
      console.log(`${t}: not readable (${/no such table/i.test(e.message) ? "no such table" : "error"})`);
      continue;
    }
    const total = (await q(`SELECT COUNT(*) AS n, MAX(rowid) AS m FROM ${t}`))[0];
    console.log(`${t}: ${fmt(total.n)} rows; ${fmt(r.n)} out of time order; rowid floor ${r.last ? r.last + 1 : 0}${r.last ? ` (pass --floor ${t}=${r.last + 1})` : ""}`);
  }
}

async function main() {
  const a = args(process.argv);
  if (a.help || a.bad || (!a.audit && (!a.from || !a.to))) {
    if (a.bad) console.error(`unknown argument ${a.bad}`);
    console.error("usage: node tools/econflows-backfill.js [--db ./myapp.db] --from YYYY-MM-DD --to YYYY-MM-DD [--rev N] [--audit] [--types] [--flows] [--floor t=rowid,...]");
    process.exit(a.help ? 0 : 2);
  }
  const db = await open(path.resolve(a.db));
  const q = (sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (e, rows) => (e ? reject(e) : resolve(rows))));
  const EF = require("../econflows");
  const JF = require("../jackpotflows");
  if (a.floor) {
    for (const part of String(a.floor).split(",")) {
      const [t, v] = part.split("=");
      if (t in EF.FLOOR && Number(v) >= 0) EF.FLOOR[t] = Math.trunc(Number(v));
    }
  }
  if (a.audit) await audit(q);
  if (a.from && a.to) {
    const { days } = JF.range(a.from, a.to);
    const collect = { types: a.types ? new Map() : null, unmapped: a.listFlows ? new Map() : null };
    const stats = {};
    const docs = new Map();
    let carry = null;
    const t = Date.now();
    for (let hi = days.length; hi > 0; hi -= 7) {
      const chunk = days.slice(Math.max(0, hi - 7), hi);
      const old = await cachedDocs(q, chunk);
      const r = await EF.computeSpan(chunk, { q, carry, collect, stats, keepInbox: EF.oldInbox(chunk, old, t) });
      for (const [d, doc] of r.docs) docs.set(d, EF.keepOldF(doc, (old.get(d) || {}).doc, t));
      carry = r.carry;
    }
    console.log("day        full  paid            taken           net             staking       treasury     residual     unexplained  uncl  unmap  gap");
    const tot = { paid: 0, taken: 0, net: 0, staking: 0, treasury: 0, residual: 0, unexplained: 0, uncl: 0, unmap: 0, gap: 0, notFull: 0 };
    for (const d of days) {
      const x = docs.get(d);
      const t = x.players.tot, rc = x.recon;
      const pad = (s, n) => String(s).padStart(n);
      console.log(`${d} ${x.coverage.full ? " yes" : "  no"} ${pad(fmt(t.paid), 15)} ${pad(fmt(t.taken), 15)} ${pad(fmt(t.net), 15)} ${pad(fmt(t.staking), 13)} ${pad(fmt(t.treasury), 12)} ` +
                  `${pad(fmt(rc.residual), 12)} ${pad(fmt(rc.unexplained_site), 12)} ${pad(rc.unclassified.n, 5)} ${pad(rc.unmapped_flows.n, 6)} ${pad(fmt(rc.supply.gap), 5)}`);
      for (const k of ["paid", "taken", "net", "staking", "treasury"]) tot[k] += t[k];
      if (x.coverage.full) { tot.residual += rc.residual; tot.unexplained += rc.unexplained_site; } else tot.notFull += 1;
      tot.uncl += rc.unclassified.n; tot.unmap += rc.unmapped_flows.n; tot.gap += rc.supply.gap;
    }
    console.log(`total: paid ${fmt(tot.paid)}, taken ${fmt(tot.taken)}, net ${fmt(tot.net)}, staking ${fmt(tot.staking)}, treasury ${fmt(tot.treasury)}; ` +
                `residual ${fmt(tot.residual)} / unexplained ${fmt(tot.unexplained)} over the full days (${tot.notFull} day(s) before a cutover: n/a); ` +
                `unclassified ${tot.uncl}, unmapped ${tot.unmap}, supply gap ${fmt(tot.gap)}; ${stats.nowReads || 0} "balance now" read(s)`);
    if (collect.types) {
      console.log(`-- wallet types no rule matched: ${collect.types.size}`);
      for (const [t, n] of [...collect.types].sort((x, y) => y[1] - x[1])) console.log(`  ${n}  ${t}`);
    }
    if (collect.unmapped) {
      console.log(`-- unmapped pool flows: ${collect.unmapped.size}`);
      for (const [f, n] of [...collect.unmapped].sort((x, y) => y[1] - x[1])) console.log(`  ${n}  ${f}`);
    }
  }
  if (Number.isFinite(a.rev)) {
    try {
      const r = (await q("SELECT COUNT(*) AS n FROM econ_flow_days WHERE rev <> ?", [a.rev]))[0];
      console.log(`cache: ${r.n} day(s) at a rev other than ${a.rev}`);
    } catch (e) { console.log("cache: no econ_flow_days table (the server hasn't cached a day yet)"); }
  }
  await new Promise((r) => db.close(r));
}

main().catch((e) => { console.error("econflows-backfill:", e.message); process.exit(1); });
