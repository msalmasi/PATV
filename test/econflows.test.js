// Tests for econflows.js (1.99app econ flows) on test/fixtures/econflows-prod-shape.js - fourteen New York days in the shape of the
// live economy (2026-11-21 .. 2026-12-04, amounts only) plus the October cutovers and scenarios. The design's acceptance numbers:
//   A  the wallet side by category            B  the sources' splits (from the vault side)     C  players ⇄ sources, by source
//   D  reconciliation (R = -250, heists)      E  the vaults, the matrix, mints / Pepe-local, the supply identity (gap 0)
//   F  structure (close = next open, close - open = the rows, the House = jackpotflows.summary)            G  New York days / DST
//   H  the cache (once per day, REV, live memo, grace, pending, single-flight, rowid windows, the backfill)  I  auth
//   J  privacy                                K  claims                                         L  bookkeeping
//   M  coverage                               N  the wallet overrides                           O  unmapped flows, the room-payout rule with gc-rw keys
// and more cases: a disbanded gang (pools row deleted) on a recompute, a spilled turf-inbox leg, mic challenge prizes, Pepe's
// House adjusts named by their source, no scan of reserve_claims, Room Wars' own vault / pad legs (Pepe-local, none unmapped),
// the live memo per list of days, single-flight across a request's runs and no raw member key in a range, an older day's
// turf-inbox flows and keys kept on a recompute
// It also keeps test/fixtures/econflows-sample.json (the 14-day answer with every part and members) in step: the page and Pepe's
// tests read it. ECONFLOWS_WRITE_SAMPLE=1 rewrites it.
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "econflows-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.ECONFLOWS_JOB = "0";
const express = require("express");
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const FX = require(path.join(__dirname, "fixtures", "econflows-prod-shape"));
const EF = require(path.join(repo, "econflows"));
const JF = require(path.join(repo, "jackpotflows"));
const SAMPLE = path.join(__dirname, "fixtures", "econflows-sample.json");

const NOW = Date.parse("2026-12-04T23:00:00Z");    // 18:00 in New York: 12-04 is today, 12-03 is closed
let clock = NOW;
EF._setClock(() => clock);
const warnings = [];
EF._setWarn((m) => warnings.push(m));
let meta, base, server, R14, R14json;

const sum = (a) => a.reduce((s, x) => s + x, 0);
/** rows [[cp, cpKey, cat, name, in, out, n]] -> {in, out} of the rows matching f */
const rowSum = (rows, f) => rows.filter((r) => f({ cp: r[0], cpKey: r[1], cat: r[2], name: r[3] })).reduce((s, r) => ({ in: s.in + r[4], out: s.out + r[5] }), { in: 0, out: 0 });
const bySource = (src) => {
  const o = {};
  for (const [s, , p, t] of src) { o[s] = o[s] || { paid: 0, taken: 0 }; o[s].paid += p; o[s].taken += t; }
  return o;
};
const day = (r, d) => r.days.find((x) => x.day === d);

test.before(async () => {
  meta = await FX.build({ runQuery, getQuery });
  await EF.init();
  const app = express();
  app.use(express.json());
  const addUser = (req, res, next) => { const u = req.get("x-test-user"); if (u) req.user = { userId: u }; next(); };
  EF.register(app, { isBotToken: (t) => t === "bot-token", addUser, job: false });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  R14 = await EF.serve({ from: "2026-11-21", to: "2026-12-04", members: 1 });
  R14json = JSON.stringify(R14);
});
test.after(() => server && server.close());

test("the answer's shape", () => {
  assert.deepEqual(Object.keys(R14), ["ok", "rev", "tz", "from", "to", "generated_at", "pending", "labels", "days", "range"]);
  assert.deepEqual([R14.ok, R14.tz, R14.from, R14.to, R14.generated_at, R14.pending], [true, "America/New_York", "2026-11-21", "2026-12-04", NOW, []]);
  assert.deepEqual(Object.keys(R14.labels), ["src", "cat", "cp", "band", "meaning", "members"]);
  assert.equal(R14.days.length, 14);
  const d = R14.days[0];
  assert.deepEqual(Object.keys(d), ["day", "partial", "coverage", "players", "vaults", "matrix", "recon"]);
  assert.deepEqual(Object.keys(d.players), ["src", "staking", "treasury", "within", "tot"]);
  assert.deepEqual(Object.keys(d.players.tot), ["paid", "taken", "net", "staking", "treasury", "within_moved", "minted_to_wallets"]);
  assert.deepEqual(Object.keys(d.recon), ["player_side", "sources", "residual", "by_cat", "inflight_site", "unexplained_site", "unclassified",
                                          "unmapped_flows", "mints", "burns", "pepe_in", "pepe_out", "supply"]);
  assert.deepEqual(Object.keys(d.recon.player_side), ["wallets", "stashes", "escrow", "auto_escrow", "book", "total"]);
  assert.deepEqual(Object.keys(d.recon.inflight_site), ["open", "close", "delta", "parts"]);
  assert.deepEqual(Object.keys(d.recon.supply), ["site_delta", "expected", "gap"]);
  assert.equal(d.vaults.wallets.side, "players");
  assert.ok(d.vaults.rooms.members, "members with members:1");
  assert.deepEqual(R14.days.map((x) => x.partial), [...new Array(13).fill(false), true], "today is partial");
  assert.ok(!/"_/.test(R14json), "no internal field leaves");
  assert.deepEqual(Object.keys(R14.range), ["days", "full_days", "coverage", "players", "vaults", "matrix", "recon"]);
});

test("A: the wallet side, 14 days", () => {
  const w = R14.range.vaults.wallets.rows;
  const c = (cp, cat) => rowSum(w, (r) => r.cp === cp && r.cat === cat);
  assert.deepEqual(c("vault", "casino_tables"), { in: 313502252, out: 323228149 }, "blackjack");
  assert.deepEqual(c("players", "casino_tables"), { in: 1400000, out: 1400000 }, "hold'em (within)");
  assert.deepEqual(c("vault", "wheel"), { in: 14291489, out: 14725000 });
  assert.deepEqual(c("vault", "roulette"), { in: 3491700, out: 3856200 });
  assert.deepEqual(c("vault", "lotto"), { in: 1751000, out: 2790000 });
  assert.deepEqual(c("vault", "rewards"), { in: 20420000, out: 0 });
  assert.deepEqual(c("vault", "room_payouts"), { in: 7382620, out: 0 });
  assert.deepEqual(c("vault", "markets"), { in: 1104743, out: 0 });
  assert.deepEqual(c("vault", "loans"), { in: 64000, out: 65920 });
  assert.deepEqual(c("vault", "account"), { in: 136271, out: 732792 });
  assert.deepEqual(c("vault", "site_spend"), { in: 0, out: 100000 });
  assert.deepEqual(c("vault", "commands"), { in: 418700, out: 9497750 }, "commands (the 418,700 in are bonus-win refunds)");
  assert.deepEqual(c("players", "tips_p2p"), { in: 392350651, out: 392350651 });
  assert.deepEqual(c("players", "store_p2p"), { in: 30750000, out: 30750000 });
  assert.deepEqual(c("stashes", "staking_stash"), { in: 37028445, out: 22090000 });
  assert.deepEqual(c("mint", "donations_comps"), { in: 93000000, out: 0 }, "card donations");
  assert.equal(R14.range.recon.player_side.wallets, 171646768, "W, all rows");
  assert.equal(sum(w.map((r) => r[4] - r[5])), 171646768);
  assert.equal(R14.range.vaults.wallets.close - R14.range.vaults.wallets.open, 171646768);
});

test("B: the sources' splits, from the vault side", () => {
  const V = R14.range.vaults;
  const n = (h, name, f = () => true) => rowSum(V[h].rows, (r) => r.name === name && f(r));
  assert.deepEqual([n("fortknox", "say").in, n("rooms", "say").in], [4860000, 3800000], "command-say");
  assert.deepEqual([n("fortknox", "heist_gear").in, n("rooms", "heist_gear").in], [2853500, 2488000], "heist gear");
  assert.deepEqual([n("fortknox", "voice").in, n("rooms", "voice").in, n("likeness", "voice").in], [382725, 286500, 72025], "voices");
  assert.deepEqual([n("fortknox", "sheetregen").in, n("rooms", "sheetregen").in], [100000, 50000]);
  assert.deepEqual([n("fortknox", "ask").in, n("rooms", "ask").in], [14000, 11000]);
  assert.deepEqual([n("fortknox", "imagine").in, n("rooms", "imagine").in], [12500, 12500]);
  assert.deepEqual([n("fortknox", "chart").in, n("rooms", "chart").in], [5000, 5000]);
  assert.deepEqual([n("rooms", "camsurcharge").in, n("fortknox", "camsurcharge").in, n("likeness", "camsurcharge").in], [5000, 3500, 1500]);
  assert.deepEqual([n("rooms", "library_play").in, n("fortknox", "library_play").in], [50000, 50000], "a Plex play");
  const inc = Object.fromEntries(["achievements", "levelup", "new_account", "store_heist", "beg", "platform_rewards"].map((f) => [f, n("incentives", f, (r) => r.cp === "players").out]));
  assert.deepEqual(inc, { achievements: 14705000, levelup: 5675000, new_account: 40000, store_heist: 137916, beg: 112980, platform_rewards: 29763 });
  assert.equal(sum(Object.values(inc)), 20700659, "incentive claims settled under claim:<id>");
  const H = V.house.rows;
  assert.deepEqual(rowSum(H, (r) => r.cat === "wheel"), { in: 14725000, out: 14291489 }, "the wheel");
  const net = (o) => o.in - o.out;
  assert.equal(net(rowSum(H, (r) => r.cat === "casino_tables")), 9725897, "the casino tables (per-round net)");
  assert.equal(net(rowSum(H, (r) => r.cat === "roulette")), 364500);
  assert.equal(net(rowSum(H, (r) => r.cat === "lotto")), -77000, "lotto: the House");
  assert.equal(net(rowSum(V.lotto.rows, () => true)), 1116000, "lotto: the pot");
  assert.deepEqual([n("rooms", "room payouts", (r) => r.cp === "players").out, n("rooms", "room payout cargo", (r) => r.cp === "pepe").out], [7382620, 718953], "the room-payout rule");
  // Pepe's real key shapes: the gang's credits are gc-rw-* (older ones with flow "turf": Room Wars, Pepe-local - the Room Wars
  // rule), its upkeep debits gd-rw-* with flow "turf" - the gang-upkeep rule pairs them with the pad's room_upkeep before the Room
  // Wars rule sees them
  assert.equal(rowSum(V.gangs.rows, (r) => r.cp === "pepe" && r.name === "room wars").in, 718953, "then Pepe-local -> the gang");
  assert.deepEqual(rowSum(V.gangs.rows, (r) => r.cp === "vault" && r.cpKey === "rooms" && r.name === "turf"), { in: 0, out: 202803 }, "the gang-upkeep rule: gd-rw upkeep -> the pad");
  assert.equal(rowSum(V.gangs.rows, (r) => r.cp === "pepe" && r.cat === "heists").out, 0, "no upkeep left to Pepe-local");
  assert.deepEqual(["room games: raffle", "room games: mic_hourly", "room games: pictionary"].map((x) => n("rooms", x).out), [6298587, 2790000, 98000]);
  assert.deepEqual([rowSum(V.markets.rows, (r) => r.cp === "players").out, rowSum(V.markets.rows, (r) => r.cp === "vault" && r.cpKey === "mm").out], [1104743, 108332]);
  assert.deepEqual(rowSum(V.bank.rows, (r) => r.cp === "players"), { in: 65920, out: 64000 }, "loans");
  assert.equal(rowSum(V.reserve.rows, (r) => r.cp === "players" && r.cat === "account").in, 732792, "account deletes");
  assert.equal(rowSum(V.reserve.rows, (r) => r.cp === "players" && r.cat === "account").out, 136271, "stale restores");
  assert.deepEqual([rowSum(V.gangs.rows, (r) => r.cp === "players").out, rowSum(V.gangs.rows, (r) => r.cp === "vault" && r.cpKey === "fortknox").out], [1520140, 80007]);
  assert.equal(rowSum(V.likeness.rows, (r) => r.cp === "players").out, 56185, "likeness paid (50,710 + 5,475)");
  assert.deepEqual([rowSum(H, (r) => r.cp === "escrow").in, rowSum(V.rooms.rows, (r) => r.cp === "escrow").in], [4322, 15000], "escrow fees");
  assert.deepEqual([rowSum(V.rooms.rows, (r) => r.cp === "pepe" && r.name === "fight_rake").in, rowSum(V.reserve.rows, (r) => r.cp === "pepe" && r.name === "fight_rake").in],
                   [462420, 308280], "fight_rake: Pepe -> the vaults");
});

test("C: players ⇄ sources, by source, range net", () => {
  const s = bySource(R14.range.players.src);
  const net = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.paid - v.taken]));
  assert.deepEqual(s.house, { paid: 164881250, taken: 175332480 });
  assert.deepEqual(s.rooms, { paid: 16774707, taken: 6724500 });
  assert.deepEqual(s.fortknox, { paid: 2883641, taken: 10259225 });
  assert.deepEqual(net, { house: -10451230, lotto: -1116000, incentives: 20700659, rooms: 10050207, fortknox: -7375584, heist: 684568, reserve: -616521,
                          bank: -1920, markets: 1104743, gangs: 1520140, likeness: -17340, bingo: 1, mint: 93000000, pepe: -773150 });
  assert.deepEqual(s.pepe, { paid: 1419550, taken: 1470000 + 10000 + 707700 + 5000 }, "arena / showdown, trivia, escrow kept, applied turf legs");
  const t = R14.range.players.tot;
  assert.equal(t.net, 106708573);
  assert.deepEqual([t.staking, R14.range.players.staking.in, R14.range.players.staking.out], [-1513575, 10486425, 12000000]);
  assert.equal(t.treasury, 299187);
  assert.equal(t.net + t.staking + t.treasury, 105494185, "S");
  assert.equal(R14.range.recon.sources, 105494185);
});

test("D: reconciliation", () => {
  const r = R14.range.recon;
  assert.deepEqual(r.player_side, { wallets: 171646768, stashes: -16152833, escrow: -50000000, auto_escrow: 0, book: 0, total: 105493935 });
  assert.equal(r.residual, -250);
  // the design's -2,456,685 / -2,456,435 left out the convoy hijack's 15,000 that went through escrow on both sides; the diff is the same
  assert.deepEqual(r.by_cat, [["heists", -2471685, 0, -2471435, -250]]);
  assert.deepEqual(r.inflight_site, { open: 0, close: 0, delta: 0, parts: { claims: 0, unrouted: 0, inbox: 0, casino_tables: 0 } });
  assert.equal(r.unexplained_site, -250);
  // pvp nets to 0: within +49,292,300, holders -50,000,000, kept -707,700 (to Pepe-local)
  const wi = R14.range.players.within.filter((x) => x[0] === "pvp").reduce((s, x) => s + x[2] - x[3], 0);
  assert.equal(wi, 49292300);
  assert.equal(R14.range.players.src.find((x) => x[0] === "pepe" && x[1] === "pvp")[3], 1470000 + 707700);
  assert.deepEqual(R14.days.map((d) => d.recon.residual), [0, 0, 0, 0, 0, 0, -250, 0, 0, 0, 0, 0, 0, 0], "the 250 sits on 11-27");
  assert.deepEqual(day(R14, "2026-11-27").recon.by_cat.map((x) => [x[0], x[4]]), [["heists", -250]]);
  assert.deepEqual([r.unclassified, r.unmapped_flows], [{ n: 0, cr: 0, dr: 0 }, { n: 0, amount: 0 }]);
});

test("E: the vaults, the matrix and the supply", () => {
  const ch = Object.fromEntries(Object.entries(R14.range.vaults).map(([h, v]) => [h, v.close - v.open]));
  assert.deepEqual(ch, { wallets: 171646768, stashes: -16152833, escrow: -50000000, house: 7821579, lotto: 1116000, bank: 1106981, bingo: -1,
                         fortknox: -1030595, gangs: -1083997, heist: -23930, incentives: 2616548, likeness: 300, markets: -1143757, mm: 1581194,
                         reserve: -7002139, rooms: 6805979, profiles: 0, vaultfloat: 0, chalhold: 0 });
  const H = R14.range.vaults.house.rows;
  assert.deepEqual(rowSum(H, (r) => r.cat === "staking"), { in: 4263393, out: 5397059 }, "the House's staking legs");
  assert.deepEqual(rowSum(H, (r) => r.cat === "treasury"), { in: 0, out: 1495985 }, "the Treasury payout");
  assert.equal(rowSum(R14.range.vaults.reserve.rows, (r) => r.cp === "mint").in, 20760797);
  assert.equal(rowSum(R14.range.vaults.reserve.rows, (r) => r.name === "incentive guarantee").out, 29286135);
  assert.deepEqual(rowSum(R14.range.vaults.vaultfloat.rows, () => true), { in: 12000000, out: 12000000 });
  const r = R14.range.recon;
  assert.deepEqual([r.mints, r.burns, r.pepe_in, r.pepe_out], [116260797, 0, 2911653, 2909203]);
  assert.deepEqual(r.supply, { site_delta: 116258097, expected: 116258097, gap: 0 }, "= 116,260,797 + 2,909,203 - 2,911,653 - 250");
  for (const d of R14.days) assert.equal(d.recon.supply.gap, 0, `${d.day}: supply gap`);
  const M = new Map(R14.range.matrix.map(([f, t, a]) => [f + ">" + t, a]));
  const includes = { "reserve>incentives": 29286135, "fortknox>incentives": 8503226, "incentives>rooms": 16909916, "incentives>heist": 660638,
                     "gangs>rooms": 202803, "likeness>fortknox": 17040, "mm>markets": 69318, "stashes>vaultfloat": 12000000, "vaultfloat>bank": 6499113,
                     "vaultfloat>house": 4200000, "vaultfloat>mm": 1300887, "bank>stashes": 5024696, "mm>stashes": 1394320, "house>bank": 1329650,
                     "bank>house": 63393, "bank>mm": 1635613, "house>stashes": 4067409 + 299187, "mint>wallets": 93000000, "rooms>pepe": 718953,
                     "pepe>gangs": 718953, "escrow>pepe": 707700 };
  for (const [k, a] of Object.entries(includes)) assert.equal(M.get(k), a, k);
  assert.ok(R14.range.matrix.every(([f, t, a]) => f !== t && a > 0));
});

test("F: structure - close = the next open, close - open = the rows (book included), the House = jackpotflows.summary", async () => {
  const r = await EF.serve({ from: "2026-10-22", to: "2026-11-04" });
  for (const doc of [r, R14]) {
    for (let i = 0; i < doc.days.length; i++) {
      for (const [h, v] of Object.entries(doc.days[i].vaults)) {
        assert.equal(v.close - v.open, sum(v.rows.map((x) => x[4] - x[5])), `${doc.days[i].day} ${h}: close - open = its rows`);
        const next = doc.days[i + 1];
        if (next && next.vaults[h]) assert.equal(next.vaults[h].open, v.close, `${doc.days[i].day} ${h}: close = the next open`);
        if (v.members) for (const m of Object.values(v.members)) assert.equal(m.close - m.open, m.in - m.out, `${doc.days[i].day} ${h} member`);
      }
    }
  }
  const js = await JF.summary("2026-11-21", "2026-12-04", { split: 1 });
  const net = (o) => sum(Object.values(o || {}));
  for (const s of js) {
    const h = day(R14, s.day).vaults.house;
    assert.deepEqual([h.open, h.close], [s.open, s.close], `${s.day}: the House's open / close`);
    const st = rowSum(h.rows, (x) => x.cat === "staking"), tr = rowSum(h.rows, (x) => x.cat === "treasury");
    assert.equal(st.in - st.out, net(s.staking.in) - net(s.staking.out), `${s.day}: staking`);
    assert.equal(tr.in - tr.out, net(s.treasury.in) - net(s.treasury.out), `${s.day}: treasury`);
    const rest = rowSum(h.rows, (x) => x.cat !== "staking" && x.cat !== "treasury");
    assert.equal(rest.in, net(s.in) + s.bot.in + s.untagged.in, `${s.day}: House in`);
    assert.equal(rest.out, net(s.out) + s.bot.out + s.untagged.out, `${s.day}: House out`);
  }
  // a pool whose cutover row had no leg (imported at 0): its opens are right
  const ch = day(r, "2026-10-31").vaults.chalhold;
  assert.deepEqual([ch.open, ch.close], [0, 1000]);
  assert.equal(day(r, "2026-11-01").vaults.chalhold.open, 1000);
});

test("G: New York days - the 25-hour fall-back day, the summer cut-off at 04:00:00.000Z, the DST start", async () => {
  assert.equal(new Date(JF.nyMidnight("2027-03-14")).toISOString(), "2027-03-14T05:00:00.000Z");
  assert.equal(new Date(JF.nyMidnight("2027-03-15")).toISOString(), "2027-03-15T04:00:00.000Z");
  assert.equal(JF.nyDay(Date.parse("2027-03-15T03:59:59Z")), "2027-03-14");
  assert.equal(JF.nyDay(Date.parse("2027-03-15T04:00:00Z")), "2027-03-15");
  const r = await EF.serve({ from: "2026-10-23", to: "2026-11-02" });
  const tips = (d) => rowSum(day(r, d).vaults.wallets.rows, (x) => x.cat === "tips_p2p");
  assert.deepEqual(tips("2026-11-01"), { in: 333, out: 333 }, "04:00Z and 04:59:59Z on 11-02 are 11-01 in New York");
  assert.deepEqual(tips("2026-11-02"), { in: 333, out: 333 }, "05:00Z is 11-02");
  assert.equal(day(r, "2026-11-01").vaults.wallets.rows.find((x) => x[2] === "tips_p2p")[6], 4);
  assert.deepEqual(day(r, "2026-10-23").vaults.bank.rows, [], "a leg at exactly 04:00:00.000Z (EDT) is not the old day");
  assert.deepEqual(day(r, "2026-10-24").vaults.bank.rows, [["vault", "mm", "staking", "vault rebalances", 0, 1000, 1]]);
  // the DST start (2027-03-14, 23 hours): a row at 03:59:59Z on 03-15 is 03-14, one at 04:00:00Z is 03-15
  await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES ('dst-1', 'u1', 'tip sent', -7, '2027-03-15 03:59:59')");
  await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES ('dst-2', 'u2', 'tip received', 7, '2027-03-15 03:59:59')");
  await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES ('dst-3', 'u1', 'tip sent', -9, '2027-03-15 04:00:00')");
  await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES ('dst-4', 'u2', 'tip received', 9, '2027-03-15 04:00:00')");
  clock = Date.parse("2027-03-20T12:00:00Z");
  try {
    const s = await EF.serve({ from: "2027-03-14", to: "2027-03-15" });
    assert.deepEqual(rowSum(day(s, "2027-03-14").vaults.wallets.rows, (x) => x.cat === "tips_p2p"), { in: 7, out: 7 });
    assert.deepEqual(rowSum(day(s, "2027-03-15").vaults.wallets.rows, (x) => x.cat === "tips_p2p"), { in: 9, out: 9 });
  } finally { clock = NOW; }
  // a range that starts after today answers no days
  const fut = await EF.serve({ from: "2026-12-10", to: "2026-12-12" });
  assert.deepEqual([fut.days, fut.to], [[], "2026-12-04"]);
});

test("H: the cache - a closed day once, a REV bump, the live memo, the grace, pending, single-flight, rowid windows, the backfill", async () => {
  const c0 = EF._counters.computed;
  await EF.serve({ from: "2026-11-21", to: "2026-12-03" });
  assert.equal(EF._counters.computed, c0, "every closed day came from the cache");
  // a REV bump (here: a doc at another rev) recomputes the day, through the same path
  await runQuery("UPDATE econ_flow_days SET rev = 0 WHERE day = '2026-11-25'");
  const again = await EF.serve({ from: "2026-11-25", to: "2026-11-25" });
  assert.equal(EF._counters.computed, c0 + 1);
  for (const k of ["coverage", "players", "matrix", "recon"]) assert.deepEqual(again.days[0][k], day(R14, "2026-11-25")[k], `the same ${k}`);
  // today: live, memoised 60 s
  EF._resetLive();
  const s0 = EF._counters.spans;
  await EF.serve({ from: "2026-12-04", to: "2026-12-04" });
  await EF.serve({ from: "2026-12-04", to: "2026-12-04" });
  assert.equal(EF._counters.spans, s0 + 1, "one live compute inside 60 s");
  clock = NOW + 61000;
  await EF.serve({ from: "2026-12-04", to: "2026-12-04" });
  assert.equal(EF._counters.spans, s0 + 2, "recomputed after 60 s");
  // the 30-minute grace: at 00:20 New York 12-04 is still live, at 00:31 it is closed and cached
  clock = Date.parse("2026-12-05T05:20:00Z");
  await EF.serve({ from: "2026-12-04", to: "2026-12-05" });
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM econ_flow_days WHERE day = '2026-12-04'"))[0].n, 0, "not cached in the grace");
  clock = Date.parse("2026-12-05T05:31:00Z");
  await EF.serve({ from: "2026-12-04", to: "2026-12-04" });
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM econ_flow_days WHERE day = '2026-12-04'"))[0].n, 1, "cached once closed");
  clock = NOW;
  await runQuery("DELETE FROM econ_flow_days WHERE day = '2026-12-04'");
  // more than 14 missing closed days: the newest 14 now, the rest pending (for the job)
  const p = await EF.serve({ from: "2026-09-21", to: "2026-10-10" });
  assert.equal(p.days.length, 14);
  assert.deepEqual(p.pending, ["2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25", "2026-09-26"]);
  assert.equal(p.days[0].day, "2026-09-27");
  // single-flight: two requests for the same missing day compute it once
  await runQuery("DELETE FROM econ_flow_days WHERE day = '2026-11-30'");
  const c1 = EF._counters.computed;
  const [a, b] = await Promise.all([EF.getDays(["2026-11-30"]), EF.getDays(["2026-11-30"])]);
  assert.equal(EF._counters.computed, c1 + 1);
  assert.deepEqual(a.docs[0].recon, b.docs[0].recon);
});

test("H: the live memo is per list of days - overlapping requests in the grace never answer each other's, today is never dropped", async () => {
  // 00:20 New York on 12-05: 12-04 is still live (the grace) and 12-05 is today
  clock = Date.parse("2026-12-05T05:20:00Z");
  EF._resetLive();
  const Y = "2026-12-04", T = "2026-12-05";
  try {
    // A asks to = yesterday, B yesterday..today, together; B's compute is held until C has started. C (yesterday..today) starts the
    // moment A resolves - before the fix it got A's docs (one memo slot: B had taken the key, A's finally cleared B's promise)
    const { getQuery: gq } = require(path.join(repo, "dbUtils"));
    let release;
    const gate = new Promise((r) => { release = r; });
    const pA = EF.getDays([Y]);
    EF._setQuery((sql, params) => gate.then(() => gq(sql, params)));
    const pB = EF.getDays([Y, T]);
    EF._setQuery(null);
    const pC = pA.then(() => { const c = EF.getDays([Y, T]); release(); return c; });
    const [a, b, c] = await Promise.all([pA, pB, pC]);
    assert.deepEqual(a.docs.map((d) => d.day), [Y]);
    assert.deepEqual(b.docs.map((d) => d.day), [Y, T]);
    assert.deepEqual(c.docs.map((d) => d.day), [Y, T], "C has today");
    assert.equal(c.docs[1], b.docs[1], "C shared B's compute");
  } finally {
    EF._setQuery(null);
    EF._resetLive();
    clock = NOW;
  }
});

test("H: single-flight covers every run of a request - a day of its second run, asked meanwhile, is computed once", async () => {
  // two runs (11-25, then 11-22): the second request asks for 11-22 while the first computes 11-25
  await runQuery("DELETE FROM econ_flow_days WHERE day IN ('2026-11-22', '2026-11-25')");
  const c0 = EF._counters.computed;
  const [a, b] = await Promise.all([EF.getDays(["2026-11-22", "2026-11-25"]), EF.getDays(["2026-11-22"])]);
  assert.equal(EF._counters.computed, c0 + 2, "11-22 once");
  assert.deepEqual(b.docs[0].recon, a.docs[0].recon);
  assert.deepEqual(b.docs[0].recon, day(R14, "2026-11-22").recon);
});

test("a range's members never fall back to a raw pad / gang key", () => {
  const doc = (k) => ({ day: "2026-11-01", coverage: { full: true, missing: [] },
                        vaults: { rooms: { open: 5, close: 7, rows: [], members: { [k]: { open: 5, close: 7, in: 2, out: 0, n: 1 }, "room:known": { open: 0, close: 0, in: 1, out: 1, n: 2 } } } } });
  const r = EF.rangeOf([doc("room:raw-pad-key")], ["vaults"], new Map([["room:known", "p:abc123"]]));
  assert.deepEqual(Object.keys(r.vaults.rooms.members), ["p:abc123"]);
  assert.ok(!JSON.stringify(r).includes("raw-pad-key"));
});

test("H: a day older than 29 days keeps its cached in-flight values on a recompute", async () => {
  const r0 = await EF.serve({ from: "2026-10-27", to: "2026-10-27" });
  assert.equal(r0.days[0].recon.inflight_site.close, -40000);
  // the claim row goes (as an undo deletes one; intents / inbox rows are pruned at 30 days); a REV bump recomputes the day
  const row = (await getQuery("SELECT * FROM reserve_claims WHERE claimId = 'cf-late'"))[0];
  await runQuery("DELETE FROM reserve_claims WHERE claimId = 'cf-late'");
  await runQuery("UPDATE econ_flow_days SET rev = 0 WHERE day = '2026-10-27'");
  try {
    const r1 = await EF.serve({ from: "2026-10-27", to: "2026-10-27" });
    assert.deepEqual(r1.days[0].recon.inflight_site, r0.days[0].recon.inflight_site, "the cached F values kept");
    assert.equal(r1.days[0].recon.unexplained_site, 0);
  } finally {
    await runQuery(`INSERT INTO reserve_claims (claimId, flow, userId, type, amount, created, settled, queued, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                   [row.claimId, row.flow, row.userId, row.type, row.amount, row.created, row.settled, row.queued, row.paid_at]);
  }
});

test("a day older than 29 days keeps its turf-inbox flows (players -> Pepe-local) and its spills' inbox keys on a recompute", async () => {
  await runQuery("DELETE FROM econ_flow_days WHERE day = '2026-11-14'");
  const r0 = (await EF.serve({ from: "2026-11-14", to: "2026-11-14" })).days[0];
  assert.deepEqual(r0.players.src, [["pepe", "commands", 0, 10000, 1]]);
  // 36 days later the inbox row is pruned (30 days after it was applied); a REV bump recomputes the day
  const row = (await getQuery("SELECT * FROM turf_inbox WHERE key = 'rt-rt-rs14-0'"))[0];
  await runQuery("DELETE FROM turf_inbox WHERE key = 'rt-rt-rs14-0'");
  await runQuery("UPDATE econ_flow_days SET rev = 0 WHERE day = '2026-11-14'");
  clock = Date.parse("2026-12-20T17:00:00Z");
  try {
    const c0 = EF._counters.computed;
    const r1 = (await EF.serve({ from: "2026-11-14", to: "2026-11-14" })).days[0];
    assert.equal(EF._counters.computed, c0 + 1, "recomputed");
    for (const k of ["players", "vaults", "matrix", "recon"]) assert.deepEqual(r1[k], r0[k], `the same ${k}`);
    // and again (the kept values are stored with the recompute)
    await runQuery("UPDATE econ_flow_days SET rev = 0 WHERE day = '2026-11-14'");
    const r2 = (await EF.serve({ from: "2026-11-14", to: "2026-11-14" })).days[0];
    for (const k of ["players", "vaults", "matrix", "recon"]) assert.deepEqual(r2[k], r0[k], `the same ${k}, twice`);
    // a day inside the 29 days reads the rows: without the row the inbox flow is gone
    clock = NOW;
    await runQuery("UPDATE econ_flow_days SET rev = 0 WHERE day = '2026-11-14'");
    const r3 = (await EF.serve({ from: "2026-11-14", to: "2026-11-14" })).days[0];
    assert.notDeepEqual(r3.players.src, r0.players.src);
  } finally {
    clock = NOW;
    await runQuery(`INSERT INTO turf_inbox (key, route_key, i, flow, dest, amount, created, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                   [row.key, row.route_key, row.i, row.flow, row.dest, row.amount, row.created, row.applied_at]);
    await runQuery("DELETE FROM econ_flow_days WHERE day = '2026-11-14'");
  }
});

test("H: rowid windows - a displaced row widens the window; rowids out of order far and wide fall back to a full scan, with a warning", async () => {
  // 30,000 rows a minute apart (rowid = time order); the range is rowids 1001..1100
  await runQuery("CREATE TABLE probe_rows (timestamp TEXT, v INTEGER)");
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  await runQuery(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 30000)
                  INSERT INTO probe_rows (timestamp, v) SELECT strftime('%Y-%m-%d %H:%M:%S', ? / 1000 + (x - 1) * 60, 'unixepoch'), x FROM c`, [t0]);
  const q = (sql, params) => getQuery(sql, params);
  const lo = t0 + 1000 * 60000, hi = t0 + 1100 * 60000;
  const w0 = await EF.windowRows(q, "probe_rows", "p", "p.v AS v", lo, hi);
  assert.equal(w0.rows.length, 100);
  // one in-range row 150 rowids past the window (in the outer 200 of the first read): one widening finds it, no warning
  await runQuery("UPDATE probe_rows SET timestamp = ? WHERE rowid = 1250", [JF.sqlTs(lo + 30000)]);
  warnings.length = 0;
  const w1 = await EF.windowRows(q, "probe_rows", "p", "p.v AS v", lo, hi);
  assert.equal(w1.rows.length, 101);
  assert.ok(w1.rows.some((r) => r.v === 1250));
  assert.equal(warnings.length, 0);
  // in-range rows out in every widened window's outer band (and beyond): widen x4 three times, then a full scan with a warning
  for (const id of [1800, 4200, 13800, 25000]) await runQuery("UPDATE probe_rows SET timestamp = ? WHERE rowid = ?", [JF.sqlTs(lo + 60000), id]);
  const w2 = await EF.windowRows(q, "probe_rows", "p", "p.v AS v", lo, hi);
  assert.equal(w2.rows.length, 105);
  assert.ok(w2.rows.some((r) => r.v === 25000));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not monotonic/);
});

test("H: the backfill runs newest first, reads the balances now once and carries them backwards", async () => {
  const days = [];
  for (let d = "2026-11-21"; d <= "2026-12-03"; d = JF.nextDay(d)) days.push(d);
  const before = new Map((await EF.getDays(days)).docs.map((d) => [d.day, d]));
  await runQuery("DELETE FROM econ_flow_days WHERE day >= '2026-11-21'");
  const stats = { order: [] };
  const r = await EF.backfill(13, { pauseMs: 0, stats });
  assert.deepEqual(r, { computed: 13, chunks: 2 });
  assert.equal(stats.nowReads, 1, "one balance-now read for the whole run");
  assert.deepEqual(stats.order, ["2026-11-27", "2026-11-21"], "newest chunk first");
  const after = (await EF.getDays(days)).docs;
  for (const d of after) {
    const b = before.get(d.day);
    assert.deepEqual([d.vaults, d.players, d.recon], [b.vaults, b.players, b.recon], `${d.day}: the carried balances give the same day`);
  }
});

test("I: auth - the bot POST, the admin GET", async () => {
  const post = (body, hdr = {}) => fetch(base + "/api/g/econ/flows", { method: "POST", headers: Object.assign({ "content-type": "application/json" }, hdr), body: JSON.stringify(body) });
  const get = (qs, user) => fetch(base + "/api/admin/econ/flows" + qs, { headers: user ? { "x-test-user": user } : {} });
  let r = await post({ password: "bot-token", from: "2026-11-21", to: "2026-12-04", parts: ["players", "recon"], members: 1 });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const b = await r.json();
  assert.deepEqual(Object.keys(b.days[0]), ["day", "partial", "coverage", "players", "recon"], "Pepe's parts only");
  assert.deepEqual(b.labels.members, {}, "members are ignored for the bot");
  assert.equal(b.days.length, 14);
  r = await post({ password: "bot-token", parts: ["vaults"], members: 1, from: "2026-11-21", to: "2026-11-21" });
  assert.ok(!(await r.json()).days[0].vaults.rooms.members, "no members on the bot route");
  r = await post({ from: "2026-11-21", to: "2026-12-04" }, { "x-test-user": "u5" });
  assert.equal(r.status, 403, "a session isn't the bot");
  assert.equal(r.headers.get("cache-control"), "no-store");
  r = await get("?from=2026-11-21&to=2026-12-04");
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("cache-control"), "no-store");
  r = await get("?from=2026-11-21&to=2026-12-04", "u6");
  assert.equal(r.status, 403, "staff without econ.telemetry_policy");
  assert.equal((await r.json()).error, "Admins only.");
  r = await get("?from=2026-11-21&to=2026-12-04&members=1", "u5");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("x-robots-tag"), "noindex");
  const g = await r.json();
  assert.ok(g.days[0].vaults.rooms.members && Object.keys(g.labels.members).length > 0);
  r = await get("?from=2026-08-01&to=2026-11-01", "u5");
  assert.equal(r.status, 400, "93 days");
  assert.equal(r.headers.get("cache-control"), "no-store");
  r = await post({ password: "bot-token", from: "2026-08-01", to: "2026-11-01" });
  assert.equal(r.status, 400);
  r = await post({ password: "bot-token", from: "yesterday" });
  assert.equal(r.status, 400);
  r = await get("?parts=players,recon", "u5");
  const d = await r.json();
  assert.deepEqual([d.from, d.to, d.days.length], ["2026-11-21", "2026-12-04", 14], "the last 14 days by default");
});

test("J: privacy - no user id, username, identifying type, pad / gang key or transaction id in an answer", async () => {
  const all = [R14json, JSON.stringify(await EF.serve({ from: "2026-10-09", to: "2026-10-22", members: 1 })),
               JSON.stringify(await EF.serve({ from: "2026-10-23", to: "2026-11-05", members: 1 }))].join("\n");
  for (const [u, name] of meta.users) {
    assert.ok(!all.includes(`"${u}"`) && !new RegExp(`\\b${u}\\b`).test(all), `user id ${u}`);
    assert.ok(!all.includes(name), `username ${name}`);
  }
  const identifying = meta.walletTypes.filter((t) => /p\/|lkr:|to player|Example|on pad|voice-|Item /.test(t));
  assert.ok(identifying.length >= 8);
  for (const t of identifying) assert.ok(!all.includes(t), `wallet type ${t.slice(0, 30)}`);
  for (const k of [...meta.roomKeys, ...meta.gangKeys, "pad-a", "pad-b", "g1\"", "market:94"]) assert.ok(!all.includes(k), `key ${k}`);
  for (const id of meta.txids) assert.ok(!all.includes(id), `transaction ${id}`);
  for (const id of meta.claimIds) assert.ok(!all.includes(`"${id}"`), `claim ${id}`);
  // pads by registry title else "Unlisted pad #<6 hex>", gangs by name, markets by number
  const labels = Object.values(R14.labels.members);
  assert.ok(labels.includes("Pad A") && labels.some((l) => /^Unlisted pad #[0-9a-f]{6}$/.test(l)) && labels.includes("Fixture Gang") && labels.includes("Market #94"));
  assert.ok(!R14.days[0].vaults.profiles || !R14.days[0].vaults.profiles.members, "profile vaults only as the group");
});

test("K: claims - counted at their settle legs", async () => {
  const r = await EF.serve({ from: "2026-10-23", to: "2026-11-05" });
  const d25 = day(r, "2026-10-25");
  assert.deepEqual(d25.players.src, [["house", "wheel", 300000, 5000, 2]], "the flash prize counted once (the House paid it; the Fed's loan is a vault move)");
  assert.equal(d25.recon.residual, 0);
  const res = d25.vaults.reserve.rows;
  assert.ok(res.some((x) => x[0] === "vault" && x[1] === "house" && x[3] === "wheel reseeds" && x[5] === 100000), "the wheel reseed: the Reserve -> the House");
  assert.ok(res.some((x) => x[0] === "vault" && x[1] === "house" && x[3] === "house_adjust" && x[4] === 20000), "house_adjust: the House -> the Reserve");
  assert.ok(res.some((x) => x[0] === "vault" && x[1] === "house" && x[3] === "vault fed loan" && x[5] === 3000), "the flash loan");
  assert.ok(!/flash/.test(JSON.stringify(d25)));
  for (const d of ["2026-10-25", "2026-10-26"]) assert.equal(day(r, d).recon.inflight_site.close, 0, `${d}: a queued claim counts from paid_at; queued 9 never`);
  assert.deepEqual([day(r, "2026-10-26").recon.residual, day(r, "2026-10-26").players.tot.paid], [0, 25000]);
  assert.deepEqual(day(r, "2026-10-27").vaults.incentives.rows, [], "claim + undo (the row deleted): dropped");
  const d27 = day(r, "2026-10-27").recon, d28 = day(r, "2026-10-28").recon;
  assert.deepEqual([d27.residual, d27.inflight_site.close, d27.inflight_site.parts.claims, d27.unexplained_site], [40000, -40000, -40000, 0]);
  assert.deepEqual([d28.residual, d28.inflight_site.open, d28.inflight_site.close, d28.unexplained_site], [-40000, -40000, 0, 0]);
  // a route intent and a turf-inbox leg in flight across 11-01 00:00
  const d31 = day(r, "2026-10-31").recon, n01 = day(r, "2026-11-01").recon;
  assert.deepEqual(d31.inflight_site.parts, { claims: 0, unrouted: 1000, inbox: 500, casino_tables: 0 });
  assert.deepEqual([d31.residual, d31.unexplained_site, n01.residual, n01.unexplained_site], [-1500, 0, 1500, 0]);
  // the bullseye: Pepe's own House adjustment, named by its bot_credit_log row
  assert.ok(day(r, "2026-10-31").vaults.house.rows.some((x) => x[0] === "pepe" && x[3] === "pepe adjust: showdown bullseye" && x[5] === 5000));
  // a Reserve top-up and a protocol dividend are the Treasury's - vault to vault, never staking
  const d31v = day(r, "2026-10-31").vaults;
  assert.deepEqual(d31v.bank.rows, [["vault", "reserve", "treasury", "treasury: vault top-up", 500, 0, 1]]);
  assert.deepEqual(d31v.mm.rows, [["vault", "reserve", "treasury", "treasury: protocol dividend", 0, 300, 1]]);
  assert.equal(day(r, "2026-10-31").players.tot.treasury, 0, "nothing reaches the players");
});

test("L: bookkeeping - imports, rollbacks, re-imports", async () => {
  const r = await EF.serve({ from: "2026-10-09", to: "2026-10-22" });
  const d11 = day(r, "2026-10-11");
  assert.deepEqual(d11.vaults.reserve.rows, [["book", "", "ops", "import", 60000000, 0, 1]], "the pool import's legs are book");
  assert.deepEqual([d11.vaults.reserve.open, d11.vaults.reserve.close], [0, 60000000]);
  assert.deepEqual([d11.recon.player_side.book, d11.recon.player_side.total], [60000000, 0], "the stash import (balances, no moves) is book");
  const esc = ["2026-10-14", "2026-10-15", "2026-10-16", "2026-10-17", "2026-10-18"].map((d) => [day(r, d).vaults.escrow.open, day(r, d).vaults.escrow.close]);
  assert.deepEqual(esc, [[0, 0], [0, 70000], [70000, 0], [0, 70000], [70000, 70000]], "imported (an old created), returned, re-imported: counted once");
  const d16 = day(r, "2026-10-16").recon.player_side;
  assert.deepEqual([d16.escrow, d16.book, d16.total], [-70000, -70000, 0], "a rollback is not a residual");
  for (const d of r.days) assert.equal(d.recon.supply.gap, 0, `${d.day}: supply gap`);
});

test("M: coverage - before a family's cutover there is no residual", async () => {
  const r = await EF.serve({ from: "2026-10-09", to: "2026-10-22" });
  const d10 = day(r, "2026-10-10");
  assert.deepEqual([d10.coverage.full, d10.recon.residual, d10.recon.unexplained_site], [false, null, null]);
  assert.ok(d10.coverage.missing.includes("pools"));
  assert.deepEqual(day(r, "2026-10-21").coverage, { full: false, missing: ["capital"] });
  assert.deepEqual(day(r, "2026-10-22").coverage, { full: true, missing: [] });
  assert.deepEqual([r.range.coverage.full, r.range.recon.residual], [false, null]);
});

test("N: the wallet overrides on the DB", async () => {
  const r = await EF.serve({ from: "2026-10-29", to: "2026-10-29" });
  const w = r.days[0].vaults.wallets.rows;
  assert.deepEqual(w.find((x) => x[0] === "pepe" && x[2] === "heists").slice(4), [10000, 0, 1], "Room Wars: pepe");
  assert.deepEqual(w.find((x) => x[0] === "pepe" && x[2] === "pvp").slice(4), [5000, 7000, 2], "an escrow-typed credit with a bonus row; an unlinked escrow-typed debit");
  assert.deepEqual(w.find((x) => x[0] === "escrow").slice(4), [8000, 8000, 2], "a hold and its keyed refund: within");
  assert.equal(r.days[0].recon.residual, 0);
});

test("O: an unmapped flow; the room-payout rule pairs a pad's payout excess with a same-day gang credit", async () => {
  const r = await EF.serve({ from: "2026-10-30", to: "2026-10-30" });
  const d = r.days[0];
  assert.deepEqual(d.recon.unmapped_flows, { n: 1, amount: 1000 });
  assert.deepEqual(d.vaults.reserve.rows, [["unknown", "", "other", "other", 1000, 0, 1]]);
  assert.deepEqual(d.vaults.rooms.rows, [["players", "", "room_payouts", "room payouts", 0, 30000, 1], ["vault", "gangs", "room_payouts", "room payouts", 0, 20000, 1]]);
  // the recipe's gang slice in Pepe's key shape (g:gc-rw-rc-<day>-<pad>-d:<i>, flow "room payout: gang") reaches the room-payout
  // rule, not the Room Wars rule
  assert.deepEqual(d.vaults.gangs.rows, [["vault", "rooms", "room_payouts", "room payout: gang", 20000, 0, 1]]);
  assert.ok(d.matrix.some(([f, t, a]) => f === "rooms" && t === "gangs" && a === 20000));
  assert.ok(!d.matrix.some(([f, t]) => f === "pepe" || t === "pepe"), "nothing through Pepe-local");
  assert.equal(d.recon.residual, 0);
});

test("a disbanded gang's treasury (its pools row deleted, as gangs.js does) keeps every leg when its days are computed again", async () => {
  const a = await EF.serve({ from: "2026-11-08", to: "2026-11-12", members: 1 });
  assert.deepEqual(a.days.map((d) => d.recon.residual), [0, 0, 0, 0, 0]);
  await runQuery("DELETE FROM pools WHERE key = 'gang:g2' AND balance = 0");
  const gone = await getQuery("SELECT COUNT(*) AS n FROM pools WHERE key = 'gang:g2'");
  assert.equal(gone[0].n, 0, "the row is gone");
  // a REV bump: the days are recomputed through the same path
  await runQuery("UPDATE econ_flow_days SET rev = 0 WHERE day >= '2026-11-08' AND day <= '2026-11-12'");
  const c0 = EF._counters.computed;
  const b = await EF.serve({ from: "2026-11-08", to: "2026-11-12", members: 1 });
  assert.equal(EF._counters.computed, c0 + 5);
  for (let i = 0; i < 5; i++) {
    for (const k of ["coverage", "players", "vaults", "matrix", "recon"]) assert.deepEqual(b.days[i][k], a.days[i][k], `${b.days[i].day}: the same ${k}`);
  }
  assert.deepEqual(b.days.map((d) => d.recon.residual), [0, 0, 0, 0, 0], "no residual on the deposit's or the disband's day");
  const g = (d) => day(b, d).vaults.gangs;
  assert.deepEqual([g("2026-11-08").open, g("2026-11-08").close, g("2026-11-12").open, g("2026-11-12").close], [3020000, 3420000, 3420000, 3020000]);
  assert.deepEqual(g("2026-11-08").rows, [["players", "", "heists", "gang deposits", 400000, 0, 1]]);
  assert.deepEqual(g("2026-11-12").rows, [["players", "", "heists", "gang_disband", 0, 400000, 1]]);
  assert.deepEqual(day(b, "2026-11-12").players.src, [["gangs", "heists", 400000, 0, 1]]);
  // a day between the two on its own (no leg of the gang in it): the treasury still holds the 400,000 (its legs after the day)
  await runQuery("DELETE FROM econ_flow_days WHERE day = '2026-11-10'");
  const m = (await EF.serve({ from: "2026-11-10", to: "2026-11-10" })).days[0];
  assert.deepEqual([m.vaults.gangs.open, m.vaults.gangs.close, m.recon.residual], [3420000, 3420000, 0]);
});

test("a turf-inbox leg Pepe applied and spilled to the Reserve / the House is Pepe-local -> the vaults, never taken twice", async () => {
  const d = (await EF.serve({ from: "2026-11-14", to: "2026-11-14" })).days[0];
  assert.deepEqual(d.players.src, [["pepe", "commands", 0, 10000, 1]], "the inbox leg: the players' 10,000 to Pepe-local, once");
  assert.deepEqual(d.vaults.reserve.rows, [["pepe", "", "commands", "roast", 4500, 0, 1]], "rt-<inbox key>-0-1: Pepe-local -> the Reserve");
  assert.deepEqual(d.vaults.house.rows, [["pepe", "", "commands", "pepe adjust: roast", 5500, 0, 1]], "its House half (the ref) stays Pepe-local");
  assert.deepEqual([d.recon.residual, d.recon.unexplained_site, d.recon.supply.gap, d.recon.by_cat], [0, 0, 0, []]);
  assert.deepEqual([d.recon.pepe_in, d.recon.pepe_out], [10000, 10000]);
});

test("mic challenge prizes - the hold, its payment (flow challenge) and a returned hold next to a room payout", async () => {
  const d = (await EF.serve({ from: "2026-11-15", to: "2026-11-15" })).days[0];
  assert.deepEqual(d.recon.unmapped_flows, { n: 0, amount: 0 }, "'challenge' is a known flow");
  assert.deepEqual(d.players.src, [["rooms", "room_payouts", 30000, 0, 1], ["chalhold", "room_payouts", 20000, 0, 1]], "the prize paid once, by its hold");
  assert.deepEqual(d.vaults.rooms.rows, [["players", "", "room_payouts", "room payouts", 0, 30000, 1], ["vault", "chalhold", "room_payouts", "challenge_hold", 5000, 25000, 3]],
                   "the room-payout rule's players' share is the 💸 room payouts only - no cargo, no late delivery");
  assert.deepEqual(d.vaults.chalhold.rows, [["vault", "rooms", "room_payouts", "challenge_hold", 25000, 5000, 3], ["players", "", "room_payouts", "challenge", 0, 20000, 1]]);
  assert.deepEqual([d.vaults.chalhold.open, d.vaults.chalhold.close], [1000, 1000]);
  assert.deepEqual([d.recon.residual, d.recon.supply.gap, d.recon.by_cat, d.recon.pepe_out], [0, 0, [], 0]);
});

test("Pepe's House adjusts named by their source - the convoy's heist buy-ins and a job's loot are the players'", async () => {
  const d = (await EF.serve({ from: "2026-11-16", to: "2026-11-16" })).days[0];
  assert.deepEqual(d.vaults.house.rows, [["players", "", "heists", "heist buy-ins", 15000, 0, 1], ["players", "", "heists", "heist loot", 0, 8000, 1]]);
  assert.deepEqual(d.players.src, [["house", "heists", 8000, 15000, 2]]);
  assert.deepEqual([d.recon.residual, d.recon.by_cat, d.recon.pepe_in, d.recon.pepe_out], [0, [], 0, 0]);
  // the source the bullseye's row carries isn't a players flow: still Pepe-local (10-31, test K)
});

test("Room Wars: Pepe's vault and pad legs (bounty, police raid, slash, gang slice, disband dust, gone gang, the default why) are Pepe-local, none unmapped", async () => {
  const d = (await EF.serve({ from: "2026-11-17", to: "2026-11-17" })).days[0];
  assert.deepEqual(d.recon.unmapped_flows, { n: 0, amount: 0 });
  assert.deepEqual(d.vaults.heist.rows, [["pepe", "", "heists", "room wars bounty", 0, 6000, 1], ["pepe", "", "heists", "room wars police raid", 6000, 0, 1]]);
  assert.deepEqual(d.vaults.reserve.rows, [["pepe", "", "heists", "room wars", 0, 2001, 1], ["pepe", "", "heists", "room wars (gang gone)", 2000, 0, 1],
                                           ["pepe", "", "heists", "room wars disband dust", 1, 0, 1]]);
  assert.deepEqual(d.vaults.rooms.rows, [["pepe", "", "heists", "room gang slice", 0, 2000, 1], ["pepe", "", "heists", "room_war_slash", 2000, 0, 1]]);
  assert.deepEqual(d.vaults.gangs.rows, [["pepe", "", "heists", "room wars", 6000, 0, 1], ["pepe", "", "heists", "turf", 0, 6000, 1]]);
  assert.ok(d.matrix.every(([f, t]) => f === "pepe" || t === "pepe"), "every move goes through Pepe-local");
  assert.deepEqual([d.players.src, d.recon.residual, d.recon.supply.gap], [[["pepe", "heists", 6000, 6000, 3]], 0, 0],
                   "the wallet side (room-war-bounty, turf-claim) is Pepe-local's too");
});

test("no read of reserve_claims scans the table (the likeness return's siblings come through reserve_claims_queue)", async () => {
  const seen = [];
  const rec = (sql, params) => { seen.push([sql, params]); return getQuery(sql, params); };
  const span = await EF.computeSpan(["2026-11-22", "2026-11-23", "2026-11-24"], { q: rec });
  const d23 = span.docs.get("2026-11-23");
  assert.ok(d23.vaults.likeness.rows.some((r) => r[0] === "vault" && r[1] === "fortknox" && r[3] === "lkpay:return" && r[5] === 12440), "the return's legs still name Fort Knox");
  const rc = seen.filter(([sql]) => /\breserve_claims\b/.test(sql));
  assert.ok(rc.length >= 3);
  for (const [sql, params] of rc) {
    const plan = (await getQuery("EXPLAIN QUERY PLAN " + sql, params)).map((r) => String(r.detail));
    assert.ok(!plan.some((p) => /^SCAN reserve_claims\b/.test(p)), `no full scan: ${sql.replace(/\s+/g, " ").slice(0, 90)} -> ${plan.join(" / ")}`);
  }
});

test("tools/econflows-backfill.js reads a copy of the database without changing a byte", async () => {
  const { execFileSync } = require("child_process");
  const crypto = require("crypto");
  const copy = path.join(tmp, "copy.db");
  await runQuery("VACUUM INTO ?", [copy]);
  const sqlite3 = require("sqlite3");
  await new Promise((res, rej) => { const db = new sqlite3.Database(copy, (e) => (e ? rej(e) : db.run("DROP TABLE econ_flow_days", (e2) => db.close(() => (e2 ? rej(e2) : res()))))); });
  const hash = () => crypto.createHash("sha256").update(fs.readFileSync(copy)).digest("hex");
  const h0 = hash(), m0 = fs.statSync(copy).mtimeMs;
  const out = execFileSync(process.execPath, [path.join(repo, "tools", "econflows-backfill.js"), "--db", copy, "--from", "2026-11-21", "--to", "2026-12-04",
                                              "--audit", "--types", "--flows", "--rev", "1"], { env: Object.assign({}, process.env, { NODE_PATH: process.env.NODE_PATH || "" }), encoding: "utf8" });
  assert.match(out, /transactions: [\d,]+ rows; 0 out of time order/);
  assert.match(out, /total: paid 304,510,715, taken 197,802,142, net 106,708,573, staking -1,513,575, treasury 299,187; residual -250 \/ unexplained -250/);
  assert.match(out, /unclassified 0, unmapped 0, supply gap 0; 1 "balance now" read/);
  assert.match(out, /cache: no econ_flow_days table/);
  assert.ok(!/pad-a|player-|room:|gang:/.test(out), "counts and amounts only");
  assert.equal(hash(), h0, "not a byte changed");
  assert.equal(fs.statSync(copy).mtimeMs, m0);
  assert.ok(!fs.existsSync(copy + "-wal") && !fs.existsSync(copy + "-journal"), "nothing written next to it");
});

test("the synthetic answer for the page and Pepe's tests (test/fixtures/econflows-sample.json)", () => {
  const doc = JSON.parse(R14json);
  if (process.env.ECONFLOWS_WRITE_SAMPLE === "1" || !fs.existsSync(SAMPLE)) fs.writeFileSync(SAMPLE, JSON.stringify(doc, null, 1) + "\n");
  const onDisk = JSON.parse(fs.readFileSync(SAMPLE, "utf8"));
  assert.deepEqual(onDisk, doc, "the sample is this fixture's answer (ECONFLOWS_WRITE_SAMPLE=1 rewrites it)");
  const t = onDisk.range.players.tot;
  assert.deepEqual([t.net, t.staking, t.treasury, onDisk.range.recon.residual], [106708573, -1513575, 299187, -250]);
});
