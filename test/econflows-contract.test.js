// Tests for econflows.js (1.99app econ flows) - the final review: Pepe's exact shapes (bot 334cf559) on top of
// test/fixtures/econflows-prod-shape.js, on their own days after the fixture's window (12-06 .. 12-12, the clock at 12-15):
//   12-06  Pepe-run (Camfrog) blackjack and hold'em: the won hand's House draw ("blackjack_payout"), the routed losses / rake
//          (the House leg a jackpot-adjust with source "blackjack_losses" / "holdem_rake", the pad's leg a pool move)
//   12-07  !clipmic: the /api/pat/charge (route.flow "clipmic") and its refund ("clipmic-refund", the route reversed as "clipmic refunds")
//   12-08  a pad-vault deposit held in Pepe's escrow (ref RV<n>) and settled into the pad (flow escrow:RV)
//   12-09  the reversals of a lost-answer move (pepe_poolstore "undo <why> (answer lost, caller gave up)", pepe_gangstore's, a gone gang's)
//   12-10  a pad credit's lone cap excess: Room Wars' (Pepe-local) and another (counted unmapped)
//   12-11  S9: a turf-inbox leg of a flow the rules don't know yet, spilled whole to the House - a later REV that maps the flow
//          reclassifies the day from its cached inputs once the inbox row is pruned (never a double take)
//   12-12  a long-queued claim settled (created 9 days before): in flight across the day's start
// plus the CLI keeping an old day's cached in-flight values, Pepe's House adjusts paired with their log rows (no quadratic scan),
// the reads that no longer grow with the history after an old range, and reads on the read-only connection (never a half-done tx;
// closed by the graceful stop's hook, and an errored handle closed before a new one opens - reconcile review).
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-contract.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "econflows-contract-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.ECONFLOWS_JOB = "0";
const { runQuery, getQuery, tx } = require(path.join(repo, "dbUtils"));
const FX = require(path.join(__dirname, "fixtures", "econflows-prod-shape"));
const EF = require(path.join(repo, "econflows"));
const R = require(path.join(repo, "econflows-rules"));

const NOW = Date.parse("2026-12-15T23:00:00Z");     // 18:00 in New York: 12-15 is today, 12-14 is closed
let clock = NOW;
EF._setClock(() => clock);
EF._setWarn(() => {});
const at = FX.at, sqlTs = FX.sqlTs;
const day1 = async (d) => (await EF.serve({ from: d, to: d })).days[0];

let n = 0;
async function T(user, type, points, ms) {
  await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES (?, ?, ?, ?, ?)", [`zc-${++n}`, user, type, points, sqlTs(ms)]);
  await runQuery("UPDATE users SET points_balance = points_balance + ? WHERE userId = ?", [points, user]);
  return `zc-${n}`;
}
const RK = (jid, sid, amount, ms) => runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount, timestamp) VALUES (?, ?, NULL, ?, ?)", [jid, sid, amount, sqlTs(ms)]);
const LOG = (ref, ms, amount, source) => runQuery(`INSERT INTO bot_credit_log (ref, ts, endpoint, userId, type, amount, source, outcome)
                                                   VALUES (?, ?, 'jackpot-adjust', NULL, 'house', ?, ?, 'ok')`, [ref, ms, amount, source]);
async function MV(key, { kind = "move", flow = null, why = null, via = "pepe" }, legs, ms) {
  await runQuery("INSERT INTO pool_moves (key, kind, flow, why, via, ts, net, legs, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
                 [key, kind, flow, why === null ? flow : why, via, ms, legs.reduce((s, l) => s + l[1], 0), JSON.stringify(legs)]);
  for (let i = 0; i < legs.length; i++) {
    const [p, a] = legs[i];
    const cur = (await getQuery("SELECT balance FROM pools WHERE key = ?", [p]))[0];
    const after = (cur ? cur.balance : 0) + a;
    await runQuery("INSERT INTO pool_move_legs (move_key, i, pool, amount, after, ts) VALUES (?, ?, ?, ?, ?, ?)", [key, i, p, a, after, ms]);
    await runQuery("INSERT INTO pools (key, label, balance, updated) VALUES (?, NULL, ?, 0) ON CONFLICT(key) DO UPDATE SET balance = excluded.balance", [p, after]);
  }
}
const GOP = (key, ms) => runQuery("INSERT INTO gang_ops (key, gid, op, via, ts) VALUES (?, 'g1', 'move', 'pepe', ?)", [key, ms]);
const BOT = (i) => `bot:5f0c2d9e-0000-4000-8000-0000000c${String(i).padStart(4, "0")}`;

test.before(async () => {
  await FX.build({ runQuery, getQuery });
  await EF.init();
  EF._readConn(true);                                   // as register() does: the reads go through the read-only connection
  // ── 12-06: the Camfrog tables (frida-bot _bj_settle and the hold'em rake, with the House legs named) ──
  // a won hand: the bet (_heist_charge "blackjack-bet"), the payout (_wager_payout "blackjack-payout"), the profit drawn from the
  // House (_mo_house_debit(draw, "blackjack_payout") -> a jackpot-adjust with that source)
  await T("u1", "blackjack-bet", -1000, at("2026-12-06", 10));
  await T("u1", "blackjack-payout", 2000, at("2026-12-06", 10, 1));
  await RK("zbj-1", BOT(1), -1000, at("2026-12-06", 10, 1));
  await LOG("hd-bj-1", at("2026-12-06", 10, 1) + 300, -1000, "blackjack_payout");
  // a lost hand: _route_pat("blackjack_losses", 5000) - 98.8% the House (a jackpot-adjust, source = the flow), 1.2% the pad
  // (_rv_credit, unkeyed: "rv-<pad>-<seq>:in")
  await T("u2", "blackjack-bet", -5000, at("2026-12-06", 11));
  await RK("zbj-2", BOT(2), 4940, at("2026-12-06", 11, 0, 1));
  await LOG("ja-bj-2", at("2026-12-06", 11, 0, 1) + 300, 4940, "blackjack_losses");
  await MV("rv-pad-a-901:in", { flow: "blackjack_losses" }, [["room:pad-a", 60]], at("2026-12-06", 11, 0, 2));
  // hold'em: two buy-ins, one cash-out, the rake routed (_route_pat("holdem_rake", 500))
  await T("u3", "holdem-buyin", -10000, at("2026-12-06", 12));
  await T("u4", "holdem-buyin", -10000, at("2026-12-06", 12));
  await T("u3", "holdem-cashout", 19500, at("2026-12-06", 12, 30));
  await RK("zhm-1", BOT(3), 494, at("2026-12-06", 12, 30, 1));
  await LOG("ja-hm-1", at("2026-12-06", 12, 30, 1) + 300, 494, "holdem_rake");
  await MV("rv-pad-a-902:in", { flow: "holdem_rake" }, [["room:pad-a", 6]], at("2026-12-06", 12, 30, 2));
  // ── 12-07: !clipmic (pepe_micclip -> _charge_pat(nick, "clipmic") -> /api/pat/charge route.flow "clipmic"), then refunded
  // (_refund_pat: "clipmic-refund"; the route taken back: _route_reverse -> "<flow> refunds")
  await T("u3", "command-clipmic", -500, at("2026-12-07", 12));
  await MV("charge:rt-clip1", { kind: "charge", flow: "clipmic", why: "command-clipmic" }, [["reserve", 300], ["likeness", 200]], at("2026-12-07", 12));
  await T("u3", "clipmic-refund", 500, at("2026-12-07", 12, 5));
  await MV("ps-rfd-clip1", { flow: "clipmic refunds" }, [["reserve", -300], ["likeness", -200]], at("2026-12-07", 12, 5));
  // ── 12-08: a pad-vault deposit through Pepe's escrow (pepe_roomvault._rv_deposit: ref RV<seq>, reason "pad vault deposit"), settled
  // into the pad (the site's escrow settle: its fee leg into room:pad-a under escrow-fee:<key>, flow "escrow:RV")
  const tx8 = await T("u4", "pad vault deposit", -7000, at("2026-12-08", 9));
  await runQuery(`INSERT INTO escrow_holds (id, key, ref, kind, user_id, username, amount, state, created, done_at, done_key, txid, via)
                  VALUES ('h-rv77', 'hold:h-rv77', 'RV77', 'RV', 'u4', 'fixture', 7000, 'spent', ?, ?, 'st-rv77', ?, 'pepe')`,
                 [at("2026-12-08", 9), at("2026-12-08", 9, 1), tx8]);
  await runQuery("INSERT INTO escrow_moves (key, op, ref, ts, amount, via, result) VALUES ('st-rv77', 'settle', 'RV77', ?, 7000, 'pepe', ?)",
                 [at("2026-12-08", 9, 1), JSON.stringify({ paid: [], fees: [["room:pad-a", 7000]], kept: 0 })]);
  await MV("escrow-fee:st-rv77", { flow: "escrow:RV", why: "escrow fees", via: "escrow" }, [["room:pad-a", 7000]], at("2026-12-08", 9, 1));
  // ── 12-09: reversals - an activity reward whose answer was lost (its caller gave up) landed after all and was reversed under
  // "<key>:undo" (pepe_poolstore); a gang treasury move reversed (pepe_gangstore); the same why on a gone gang's credit
  await MV("ps-act-u1", { flow: "activity_rewards" }, [["reserve", -1000]], at("2026-12-09", 9));
  await MV("ps-act-u1:undo", { flow: "undo activity_rewards (answer lost, caller gave up)" }, [["reserve", 1000]], at("2026-12-09", 9, 10));
  await MV("g:gd-tx9:0", { kind: "gang", flow: "turf_upkeep" }, [["gang:g1", -2500]], at("2026-12-09", 10));
  await GOP("gd-tx9:0", at("2026-12-09", 10));
  await MV("g:gd-tx9:0:undo", { kind: "gang", flow: "undo (the answer was lost and the caller gave up)" }, [["gang:g1", 2500]], at("2026-12-09", 10, 10));
  await GOP("gd-tx9:0:undo", at("2026-12-09", 10, 10));
  await MV("gone-x9", { flow: "undo (the answer was lost and the caller gave up) (gang gone)" }, [["fortknox", 700]], at("2026-12-09", 10, 20));
  // ── 12-10: a pad credit's cap excess alone (the pad was full): Room Wars' (_rw_tx_run: "rv-<tx>:<i>:ovf") and the pools replay's
  await MV("rv-rw30-release:2:ovf", { flow: "room vault overflow" }, [["fortknox", 3000]], at("2026-12-10", 9));
  await MV("rv-pad-b-77:ovf", { flow: "room vault overflow" }, [["fortknox", 500]], at("2026-12-10", 10));
  // ── 12-11: a charge whose whole split went to a turf business (the turf inbox), Pepe applied it and the business spilled it all to
  // the House (a jackpot-adjust under the leg's ref, source = the flow) - the flow is one these rules don't know yet
  await T("u1", "command-zzcmd", -6000, at("2026-12-11", 14));
  await runQuery("INSERT INTO pool_moves (key, kind, flow, why, via, ts, net, legs, result) VALUES ('charge:rt-zz11', 'charge', 'zz_newcmd', 'command-zzcmd', 'pepe', ?, 0, '[]', NULL)",
                 [at("2026-12-11", 14)]);
  await runQuery("INSERT INTO turf_inbox (key, route_key, i, flow, dest, amount, created, applied_at) VALUES ('rt-rt-zz11-0', 'rt-zz11', 0, 'zz_newcmd', 'turf:biz', 6000, ?, ?)",
                 [at("2026-12-11", 14), at("2026-12-11", 14, 2)]);
  await RK("bx-zz11", BOT(11), 6000, at("2026-12-11", 14, 2));
  await LOG("rt-rt-rt-zz11-0-0-1", at("2026-12-11", 14, 2) + 300, 6000, "zz_newcmd");
  // ── 12-12: an achievement claim paid on 12-03 (the wallet credit), settled by Pepe only now (claim:<id>)
  await T("u5", "Achievement: Long Wait", 4000, at("2026-12-03", 12));
  await runQuery(`INSERT INTO reserve_claims (claimId, flow, userId, type, amount, created, settled, queued, paid_at)
                  VALUES ('cq-long', 'incentives:achievements', 'u5', 'Achievement: Long Wait', 4000, ?, 1, 0, NULL)`, [sqlTs(at("2026-12-03", 12))]);
  await MV("claim:cq-long", { flow: "achievements" }, [["incentives", -4000]], at("2026-12-12", 10));
});

test("12-06: Pepe-run blackjack and hold'em - the House draw and the routed losses / rake are the players', R = 0", async () => {
  const d = await day1("2026-12-06");
  assert.deepEqual(d.vaults.house.rows, [["players", "", "casino_tables", "blackjack_losses", 4940, 0, 1], ["players", "", "casino_tables", "blackjack_payout", 0, 1000, 1],
                                         ["players", "", "casino_tables", "holdem_rake", 494, 0, 1]]);
  assert.deepEqual(d.players.src, [["house", "casino_tables", 1000, 5434, 3], ["rooms", "casino_tables", 0, 66, 2]]);
  assert.deepEqual([d.recon.residual, d.recon.by_cat, d.recon.unmapped_flows, d.recon.pepe_in, d.recon.pepe_out, d.recon.supply.gap],
                   [0, [], { n: 0, amount: 0 }, 0, 0, 0]);
});

test("12-07: !clipmic and its refund are a paid command - none unmapped or unclassified", async () => {
  const d = await day1("2026-12-07");
  assert.deepEqual(d.players.src, [["likeness", "commands", 200, 200, 2], ["reserve", "commands", 300, 300, 2]]);
  assert.deepEqual([d.recon.residual, d.recon.by_cat, d.recon.unmapped_flows, d.recon.unclassified], [0, [], { n: 0, amount: 0 }, { n: 0, cr: 0, dr: 0 }]);
  assert.deepEqual(d.vaults.wallets.rows, [["vault", "", "commands", "", 500, 500, 2]]);
});

test("12-08: a pad-vault deposit held in Pepe's escrow (RV) is pad & site spend on every side", async () => {
  const d = await day1("2026-12-08");
  assert.deepEqual(d.players.src, [["rooms", "site_spend", 0, 7000, 1]]);
  assert.deepEqual(d.players.within, [["site_spend", "escrow", 0, 7000, 1]]);
  assert.deepEqual(d.vaults.rooms.rows, [["escrow", "escrow", "site_spend", "escrow fees", 7000, 0, 1]]);
  assert.ok(d.vaults.escrow.rows.every((r) => r[2] === "site_spend"), "the hold and its fee");
  assert.deepEqual([d.recon.residual, d.recon.by_cat], [0, []]);
});

test("12-09: a lost-answer move's reversal takes the counterparty of the move it undoes; the gangs' are Pepe-local - none unmapped", async () => {
  const d = await day1("2026-12-09");
  assert.deepEqual(d.players.src, [["reserve", "chat_bonus", 1000, 1000, 2]], "paid, then taken back");
  assert.deepEqual([d.recon.residual, d.recon.unmapped_flows, d.recon.by_cat], [0, { n: 0, amount: 0 }, []]);
  assert.deepEqual(d.vaults.gangs.rows.map((r) => [r[0], r[2]]), [["pepe", "heists"], ["pepe", "heists"]]);
  assert.deepEqual(d.vaults.fortknox.rows, [["pepe", "", "heists", "undo (the answer was lost and the caller gave up) (gang gone)", 700, 0, 1]]);
});

test("12-10: a lone cap excess - Room Wars' is Pepe-local, any other is counted unmapped", async () => {
  const d = await day1("2026-12-10");
  assert.deepEqual(d.vaults.fortknox.rows, [["pepe", "", "heists", "room vault overflow", 3000, 0, 1], ["unknown", "", "other", "other", 500, 0, 1]]);
  assert.deepEqual([d.recon.unmapped_flows, d.recon.residual, d.recon.supply.gap], [{ n: 1, amount: 500 }, 0, 0]);
});

test("S9: an old day's cache keeps its inputs - a later REV mapping the inbox flow reclassifies it, the House spill stays Pepe-local", async () => {
  const D = "2026-12-11";
  const d0 = await day1(D);
  assert.deepEqual(d0.players.src, [["pepe", "other", 0, 6000, 1]], "an unknown flow: the inbox leg under ❓ Other");
  assert.deepEqual(d0.vaults.house.rows, [["pepe", "", "other", "pepe adjust: zz newcmd", 6000, 0, 1]]);
  assert.equal(d0.recon.residual, 0);
  const cachedDoc = JSON.parse((await getQuery("SELECT doc FROM econ_flow_days WHERE day = ?", [D]))[0].doc);
  assert.deepEqual(cachedDoc._inbox, { perFlow: [["zz_newcmd", 6000, 1]], keys: ["rt-rt-zz11-0"] },
                   "the raw flow and the inbox key the House adjust's ref resolves to, though no rule asked for it");
  // the next REV maps the flow; 40 days on the inbox row is pruned and the day is computed again
  const row = (await getQuery("SELECT * FROM turf_inbox WHERE key = 'rt-rt-zz11-0'"))[0];
  R.FLOW_CAT.zz_newcmd = ["commands", "in"];
  R._forget();
  await runQuery("DELETE FROM turf_inbox WHERE key = 'rt-rt-zz11-0'");
  await runQuery("UPDATE econ_flow_days SET rev = 0 WHERE day = ?", [D]);
  clock = Date.parse("2027-01-20T17:00:00Z");
  try {
    const d1 = await day1(D);
    assert.deepEqual(d1.players.src, [["pepe", "commands", 0, 6000, 1]], "the inbox leg follows the new rules");
    assert.deepEqual(d1.vaults.house.rows, [["pepe", "", "commands", "pepe adjust: zz newcmd", 6000, 0, 1]], "the spill stays Pepe-local -> the House");
    assert.deepEqual([d1.recon.residual, d1.recon.by_cat, d1.recon.pepe_in, d1.recon.pepe_out], [0, [], 6000, 6000], "never taken twice");
  } finally {
    clock = NOW;
    delete R.FLOW_CAT.zz_newcmd;
    R._forget();
    await runQuery(`INSERT INTO turf_inbox (key, route_key, i, flow, dest, amount, created, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                   [row.key, row.route_key, row.i, row.flow, row.dest, row.amount, row.created, row.applied_at]);
    await runQuery("DELETE FROM econ_flow_days WHERE day = ?", [D]);
  }
});

test("12-12: a long-queued claim settled in the day is in flight at its start (one statement finds it)", async () => {
  const seen = [];
  const rec = (sql, params) => { seen.push(sql); return getQuery(sql, params); };
  const doc = (await EF.computeSpan(["2026-12-12"], { q: rec })).docs.get("2026-12-12");
  assert.deepEqual([doc.recon.inflight_site.open, doc.recon.inflight_site.close, doc.recon.inflight_site.parts.claims], [-4000, 0, 4000]);
  assert.deepEqual([doc.recon.residual, doc.recon.unexplained_site], [-4000, 0]);
  assert.ok(!seen.some((s) => /settled, queued, paid_at FROM reserve_claims WHERE claimId IN/.test(s)), "no lookup per settled claim");
});

test("an old range's reads no longer grow with the history after it: the next day's cached balances, the gone pools by index, the coverage by key", async () => {
  await EF.serve({ from: "2026-12-06", to: "2026-12-12" });
  const before = await day1("2026-12-08");
  // a closed day whose next day is cached at this REV takes its closing balances from it - no "balance now" read
  await runQuery("UPDATE econ_flow_days SET rev = 0 WHERE day = '2026-12-08'");
  const seen = [];
  EF._setQuery((sql, params) => { seen.push(sql); return getQuery(sql, params); });
  let again;
  try { again = await day1("2026-12-08"); } finally { EF._setQuery(null); }
  assert.ok(!seen.some((s) => /SUM\(points_balance\)/.test(s)), "no balance-now read");
  for (const k of ["players", "vaults", "matrix", "recon"]) assert.deepEqual(again[k], before[k], `the same ${k}`);
  // a span computed from the balances now: a pool with no pools row any more is found through the (pool, ts) index, never by summing
  // every leg after the span
  await runQuery("DELETE FROM pools WHERE key = 'gang:g2' AND balance = 0");
  const seen2 = [];
  const span = await EF.computeSpan(["2026-11-10"], { q: (sql, params) => { seen2.push(sql); return getQuery(sql, params); } });
  const g = span.docs.get("2026-11-10").vaults.gangs;
  assert.deepEqual([g.open, g.close], [3420000, 3420000], "the disbanded gang's treasury still held its 400,000");
  assert.ok(!seen2.some((s) => /JOIN pool_move_legs l ON l\.move_key = m\.key\s+WHERE m\.ts >= \? GROUP BY/.test(s)), "no sum over every move after the span");
  // the coverage: two ranges of pool_moves' key, never a scan
  EF._forgetCoverage();
  const seen3 = [];
  await EF.coverageEvents((sql, params) => { seen3.push([sql, params]); return getQuery(sql, params); });
  const pm = seen3.filter(([s]) => /\bpool_moves\b/.test(s));
  assert.ok(pm.length >= 1);
  for (const [s, p] of pm) {
    const plan = (await getQuery("EXPLAIN QUERY PLAN " + s, p)).map((r) => String(r.detail));
    assert.ok(!plan.some((x) => /^SCAN pool_moves\b/.test(x)), `${s.replace(/\s+/g, " ").slice(0, 80)} -> ${plan.join(" / ")}`);
  }
  EF._forgetCoverage();
});

test("Pepe's House adjusts pair with their log rows as before (nearest within 2 s, ties to the log's order) - without a quadratic scan", () => {
  // the reference: the old loop
  const ref = (rows, log) => {
    const used = new Set(), hits = new Map();
    for (const r of [...rows].sort((a, b) => a.ms - b.ms)) {
      let hit = null;
      for (const x of log) {
        if (used.has(x) || Math.trunc(Number(x.amount)) !== r.amount || Math.abs(Number(x.ts) - r.ms) > 2000) continue;
        if (!hit || Math.abs(Number(x.ts) - r.ms) < Math.abs(Number(hit.ts) - r.ms)) hit = x;
      }
      if (hit) { used.add(hit); hits.set(r, hit); }
    }
    return hits;
  };
  let seed = 7;
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % k; };
  for (let trial = 0; trial < 300; trial++) {
    const rows = [], log = [];
    const nr = 1 + rnd(30), nl = rnd(40);
    for (let i = 0; i < nr; i++) rows.push({ ms: 1e6 + rnd(12) * 500, amount: [100, -100, 250][rnd(3)] });
    for (let i = 0; i < nl; i++) log.push({ ts: 1e6 + rnd(14) * 500 - 500, amount: [100, -100, 250][rnd(3)], ref: "r" + i });
    const a = EF.pairBotLog(rows, log), b = ref(rows, log);
    assert.equal(a.size, b.size, `trial ${trial}`);
    for (const [r, x] of b) assert.equal(a.get(r), x, `trial ${trial}`);
  }
  // 20,000 adjusts of one amount within seconds of each other, and as many log rows
  const rows = [], log = [];
  for (let i = 0; i < 20000; i++) { rows.push({ ms: 5e6 + (i % 4000), amount: 500 }); log.push({ ts: 5e6 + ((i * 7) % 4000), amount: 500, ref: "x" + i }); }
  const t0 = Date.now();
  const hits = EF.pairBotLog(rows, log);
  assert.equal(hits.size, 20000);
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
});

test("the reads go through the read-only connection: a transaction half done on the shared one is never seen", async () => {
  const D = "2026-12-14";
  const base = (await EF.computeSpan([D])).docs.get(D);
  let inserted, release;
  const ins = new Promise((r) => { inserted = r; });
  const gate = new Promise((r) => { release = r; });
  // a tip as ledger.postIn writes one: the row, then the balance (two statements in one dbUtils.tx)
  const p = tx(async () => {
    await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES ('zc-mid', 'u1', 'tip received', 5000000, ?)", [sqlTs(at("2026-12-15", 12))]);
    inserted();
    await gate;
    await runQuery("UPDATE users SET points_balance = points_balance + 5000000 WHERE userId = 'u1'");
  });
  await ins;
  let mid;
  try { mid = (await EF.computeSpan([D])).docs.get(D); } finally { release(); await p; }
  assert.deepEqual([mid.vaults.wallets.open, mid.vaults.wallets.close], [base.vaults.wallets.open, base.vaults.wallets.close]);
  const after = (await EF.computeSpan([D])).docs.get(D);
  assert.deepEqual([after.vaults.wallets.open, after.vaults.wallets.close], [base.vaults.wallets.open, base.vaults.wallets.close]);
});

test("the CLI keeps an old day's cached in-flight values, as the server does (their source rows are pruned)", async () => {
  const { execFileSync } = require("child_process");
  const D = "2026-10-27";
  const page = await day1(D);
  assert.deepEqual([page.recon.residual, page.recon.unexplained_site], [40000, 0]);
  const copy = path.join(tmp, "cli-copy.db");
  await runQuery("VACUUM INTO ?", [copy]);
  // the claim behind 10-27's in-flight value goes (as an undo deletes one) - only the server's cached doc still knows it
  const sqlite3 = require("sqlite3");
  await new Promise((res, rej) => { const db = new sqlite3.Database(copy, (e) => (e ? rej(e) : db.run("DELETE FROM reserve_claims WHERE claimId = 'cf-late'", (e2) => db.close(() => (e2 ? rej(e2) : res()))))); });
  const out = execFileSync(process.execPath, [path.join(repo, "tools", "econflows-backfill.js"), "--db", copy, "--from", D, "--to", D],
                           { env: Object.assign({}, process.env, { NODE_PATH: process.env.NODE_PATH || "" }), encoding: "utf8" });
  const line = out.split(/\r?\n/).find((l) => l.startsWith(D));
  assert.ok(line, out);
  const c = line.trim().split(/\s+/);       // day, full, paid, taken, net, staking, treasury, residual, unexplained, uncl, unmap, gap
  assert.deepEqual([c[7], c[8]], ["40,000", "0"], line);
});

// reconcile review: the read-only side connection is closed like chatlogdb.js's - register() hooks it into the graceful stop (once),
// and an 'error' on the handle closes that handle before the next read opens a new one (it was dropped open: one leaked per error)
test("the read-only connection: closed by the shutdown hook register() adds once; an error closes the old handle", async () => {
  const SD = require(path.join(repo, "shutdown"));
  const hooks = [];
  const onExit = SD.onExit;
  SD.onExit = (fn) => hooks.push(fn);
  const app = { post() {}, get() {} };
  try {
    EF.register(app, { isBotToken: () => false, addUser: (q, r, n) => n(), job: false });
    EF.register(app, { isBotToken: () => false, addUser: (q, r, n) => n(), job: false });
  } finally { SD.onExit = onExit; }
  assert.equal(hooks.length, 1, "one exit hook, however often register() runs");
  const closed = (db) => new Promise((res) => db.all("SELECT 1", [], (e) => res(Boolean(e) && /closed|misuse/i.test(String(e.message)))));
  const db1 = await EF._roConn();
  assert.ok(db1 && !(await closed(db1)), "the read-only connection is open");
  await new Promise((res) => hooks[0](res));
  assert.ok(await closed(db1), "the shutdown hook closed it");
  const db2 = await EF._roConn();
  assert.ok(db2 && db2 !== db1 && !(await closed(db2)), "the next read opens a new one");
  db2.emit("error", new Error("SQLITE_IOERR: disk I/O error"));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(await closed(db2), "an error closes the handle it came from (never left open)");
  const db3 = await EF._roConn();
  assert.ok(db3 && db3 !== db2 && !(await closed(db3)), "...and the next read opens a fresh one");
  assert.equal((await day1("2026-12-06")).recon.residual, 0, "reads go on");
  await EF.closeRead();
  assert.ok(await closed(db3), "closeRead() closes it (tests, tools)");
});
