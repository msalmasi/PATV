// Tests for econflows.js / econflows-rules.js (1.99app econ flows: reconcile) - the site and Pepe agree:
//   * the shared classifier contract: test/fixtures/econflows-contract.json is exactly what econflows-rules.js exportContract()
//     makes now (deep-equal and byte for byte), LF only, its sha256 pinned here AND in camfrog-bot's econcontract_test.py (Pepe
//     builds his outbox classifier from his byte-identical copy, data/econflows-contract.json). A rule change fails here until
//     the fixture is regenerated (node tools/econflows-contract.js --write), copied to the bot and BOTH pins are updated.
//     PEPE_BOT_DIR=<a camfrog-bot checkout> also compares the bot's copy.
//   * Pepe's House adjusts (bot:<uuid> jackpot_rakes rows named by their bot_credit_log `source`): a table of every source Pepe's
//     REAL code sends (Pepe 1.99apq: a routed charge's House leg names its flow - pepe_routes._route_apply why=flow -, the
//     Camfrog tables' draws, the heist names, refunds, returns, ...) -> the House cp it must get; each row is a day on the
//     fixture DB in the exact shapes the bot sends (wallet rows its caller writes, the jackpot-adjust, the pool legs), and every
//     day reconciles: R = 0, by_cat empty, nothing unmapped or unclassified, supply gap 0
//   * a Camfrog blackjack round (a win drawn from the House, a loss routed House / pad, a push) and a hold'em hand with
//     its rake routed, on one day: R = 0
//   * every why / flow / tag / source renamed between Pepe 1.99apo (prod) and 1.99apq: the old AND the new name mapped
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-shared.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const FIXTURE = path.join(__dirname, "fixtures", "econflows-contract.json");
// Update together with camfrog-bot's copy (data/econflows-contract.json) and its pin (econcontract_test.py PIN):
// node tools/econflows-contract.js --sha prints the new one.
const PIN = "b940e53846f73b3aed29b2f16d39d6f199c063e963dc1cb6f0e2711f96d77bdb";
const RAW = fs.readFileSync(FIXTURE);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "econflows-shared-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.ECONFLOWS_JOB = "0";
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const FX = require(path.join(__dirname, "fixtures", "econflows-prod-shape"));
const EF = require(path.join(repo, "econflows"));
const R = require(path.join(repo, "econflows-rules"));
const at = FX.at, sqlTs = FX.sqlTs;

// ── the contract ──
test("the shared contract: the committed fixture is exactly what the rules export now, LF only, sha256 pinned", () => {
  assert.equal(RAW.includes(Buffer.from("\r\n")), false, "LF line ends (.gitattributes: text eol=lf)");
  assert.equal(RAW.toString("utf8"), R.contractJson(), "stale: node tools/econflows-contract.js --write (then copy it to camfrog-bot)");
  assert.deepEqual(JSON.parse(RAW.toString("utf8")), JSON.parse(JSON.stringify(R.exportContract())));
  assert.equal(sha(RAW), PIN, "test/fixtures/econflows-contract.json changed: copy it to camfrog-bot's data/ and re-pin BOTH tests");
  const other = process.env.PEPE_BOT_DIR;          // optional: a camfrog-bot checkout - the copies must be byte-identical
  if (other) assert.equal(sha(fs.readFileSync(path.join(other, "data", "econflows-contract.json"))), PIN, "the bot's copy");
});

test("the contract carries every rule flowCat applies, and its answers are the module's own", () => {
  const C = JSON.parse(RAW.toString("utf8"));
  assert.equal(C.contract, R.CONTRACT);
  assert.equal(C.rev, R.REV);
  assert.deepEqual(Object.keys(C.flow_cat), Object.keys(R.FLOW_CAT).sort());
  assert.deepEqual(C.flow_patterns.map((p) => p[0]), R.FLOW_PATTERNS.map((p) => p[0].source), "the patterns, in order");
  assert.deepEqual(C.undo.map((p) => p[0]), R.UNDO_RES.map((re) => re.source));
  assert.deepEqual(C.derived.map((p) => p[0]), R.DERIVED.map((d) => d[0].source));
  assert.deepEqual(C.cp_side, Object.assign({}, R.CP_SIDE));
  assert.deepEqual(C.mint_flows, [...R.MINT_FLOWS].sort());
  // every regex the port reads is anchored and flagged "u" only (the bot refuses anything else)
  for (const [id, src, flags] of C.regex_hits) assert.ok(src.startsWith("^") && flags === "u", `${id}: ${src} /${flags}`);
  // every cp a rule can give has a side (a new cp needs one here AND in the bot's SIDE_CLASS)
  for (const [cat, cp] of Object.values(R.FLOW_CAT)) assert.ok(R.CATS[cat] && R.CP_SIDE[cp], `${cat}/${cp}`);
  for (const [re, , cp] of R.FLOW_PATTERNS) assert.ok(R.CP_SIDE[cp], `${re.source}: ${cp}`);
  for (const n of C.names) {
    const c = R.flowCat(n);
    assert.deepEqual(C.expect[n], [c.cat, c.cp, c.known, R.houseAdjustSide(n)], JSON.stringify(n));
  }
});

test("the House-adjust rule is byFlow's: the players' exactly when a single pool leg of the source flow is", () => {
  for (const f of Object.keys(R.FLOW_CAT)) {
    const fc = R.flowCat(f);
    assert.equal(R.houseAdjustSide(f) === "players", R.cpSide(fc.cp) === "players", f);
  }
  assert.equal(R.houseAdjustSide("pepe"), "pepe", "an older bot's routed House legs (source \"pepe\"): Pepe-local by the rule (econflows.js pairs them with their route's pool leg)");
  assert.equal(R.houseAdjustSide("no such flow"), "pepe");
});

// ── Pepe's House adjusts, end to end ──
let n = 0, uid = 0;
async function T(user, type, points, ms) {
  const id = `zh-${++n}`;
  await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES (?, ?, ?, ?, ?)", [id, user, type, points, sqlTs(ms)]);
  await runQuery("UPDATE users SET points_balance = points_balance + ? WHERE userId = ?", [points, user]);
  return id;
}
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
/** Pepe's jackpot-adjust: the House row (spinId bot:<uuid>) and its bot_credit_log row 300 ms later (botcredits.js) */
async function HOUSE(amount, source, ref, ms) {
  const sid = `bot:5f0c2d9e-0000-4000-8000-${String(++uid).padStart(12, "0")}`;
  await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount, timestamp) VALUES (?, ?, NULL, ?, ?)", [`zj-${uid}`, sid, amount, sqlTs(ms)]);
  await runQuery(`INSERT INTO bot_credit_log (ref, ts, endpoint, userId, type, amount, source, outcome) VALUES (?, ?, 'jackpot-adjust', NULL, 'house', ?, ?, 'ok')`,
                 [ref, ms + 300, amount, source]);
}
// The exact shapes Pepe's real code sends (camfrog-bot econcontract_test.py drives the same calls through the real router and
// checks these sources): an unkeyed routed charge = a House jackpot-adjust (source = the flow, ref ja-<uuid>) + the pad's credit
// (pepe_roomvault._rv_credit: pool move "rv-<pad>-<seq>:in", flow = the route's) + the Reserve's rest (a "pv-<uuid>" pool move,
// flow = the route's). `house`, `pad`, `rest` are the split's amounts.
const route = (flow, house, pad = 0, rest = 0) => ({ house: [[house, flow]], moves: [
  ...(pad ? [[`rv-pad-a-${9000 + (++uid)}:in`, flow, [["room:pad-a", pad]]]] : []),
  ...(rest ? [[`pv-${(++uid).toString(16).padStart(32, "0")}`, flow, [["reserve", rest]]]] : [])] });
// [name, House cp, wallet rows [type, points] (their caller's), the bot's sends, escrow (a hold settled with all of it kept)]
const PAID = ["ask", "roast", "look", "imagine", "chart", "video", "snap", "topic", "remind", "relay", "say", "camsurcharge", "micsurcharge",
              "music", "web", "epstein", "clipmic"];
const TABLE = [
  ["blackjack_losses (its default route: House 98.8 / pad 1.2)", "players", [["blackjack-bet", -5000]], route("blackjack_losses", 4940, 60)],
  ["holdem_rake (its default route: House 80 / pad 20)", "players", [["holdem-buyin", -10000], ["holdem-buyin", -10000], ["holdem-cashout", 19500]],
   route("holdem_rake", 400, 100)],
  // every paid command / purchase Pepe routes himself after a wallet charge, routed to the House by an admin's override
  ...PAID.map((f) => [`${f} routed to the House`, "players", [[`command-${f}`, -1000]], route(f, 700, 200, 100)]),
  ["clip (prepaid autoclips) routed to the House", "players", [["autoclip", -1000]], route("clip", 700, 200, 100)],
  ["queue routed to the House", "players", [["music-queue", -1000]], route("queue", 700, 200, 100)],
  ["voice routed to the House", "players", [["voice-alto", -1000]], route("voice", 700, 200, 100)],
  ["voice_unlock routed to the House", "players", [["voice-unlock-alto", -1000]], route("voice_unlock", 700, 200, 100)],
  ["soundboard routed to the House", "players", [["soundboard honk", -1000]], route("soundboard", 700, 200, 100)],
  ["soundboard_room routed to the House", "players", [["soundboard honk", -1000]], route("soundboard_room", 700, 200, 100)],
  ["sponsor routed to the House", "players", [["sponsor", -1000]], route("sponsor", 700, 200, 100)],
  ["heist_gear routed to the House", "players", [["heist-gear", -1000]], route("heist_gear", 700, 200, 100)],
  ["sheetregen routed to the House", "players", [["sheet-regen", -1000]], route("sheetregen", 700, 200, 100)],
  ["avatarregen routed to the House", "players", [["avatar-regen", -1000]], route("avatarregen", 700, 200, 100)],
  ["gangcreate routed to the House", "players", [["gang-create", -1000]], route("gangcreate", 700, 200, 100)],
  ["fine_admin routed to the House", "players", [["fine", -1000]], route("fine_admin", 700, 200, 100)],
  ["fine_mod routed to the House", "players", [["modfine", -1000]], route("fine_mod", 700, 200, 100)],
  ["fine_automod routed to the House", "players", [["automod-fine", -1000]], route("fine_automod", 700, 200, 100)],
  // PAT Pepe already held, routed on: an arena's rake and its dust (the buy-ins are Pepe-local), a turf claim's buy-ins, a DJ
  // shout-out / a cosmetic kept at its escrow settle
  ["fight_rake routed to the House", "pepe", [["arena-buyin", -1000], ["arena-buyin", -1000], ["arena-win", 1800]], route("fight_rake", 80, 120)],
  ["dust routed to the House", "pepe", [["arena-buyin", -1001], ["arena-win", 1000]], route("dust", 1)],
  ["turf_buyins routed to the House", "pepe", [["turf-claim", -3000]], route("turf_buyins", 1800, 0, 1200)],
  ["shoutout routed to the House", "pepe", [["dj-shoutout", -2500]], route("shoutout", 1750, 500, 250), { ref: "DJS9", kind: "DJS" }],
  ["cosmetics routed to the House", "pepe", [["cosmetic-hat", -4000]], route("cosmetics", 4000), { ref: "CS9", kind: "CS" }],
  // payouts paid out of the House (_fund under the flow, the reward's own wallet row)
  ["raffle paid from the House", "players", [["camfrog-raffle", 2000]], { house: [[-2000, "raffle"]], moves: [] }],
  ["mic_hourly paid from the House", "players", [["mic-hourly", 2000]], { house: [[-2000, "mic_hourly"]], moves: [] }],
  ["beg paid from the House", "players", [["beg", 2000]], { house: [[-2000, "beg"]], moves: [] }],
  ["pictionary paid from the House", "players", [["pictionary-win", 2000]], { house: [[-2000, "pictionary"]], moves: [] }],
  ["store_heist paid from the House", "players", [["store-score", 2000]], { house: [[-2000, "store_heist"]], moves: [] }],
  ["turf_income paid from the House (turf wages are Pepe-local)", "pepe", [["turf-wages", 2000]], { house: [[-2000, "turf_income"]], moves: [] }],
  ["turf_season paid from the House", "pepe", [["turf-bounty", 2000]], { house: [[-2000, "turf_season"]], moves: [] }],
  // Pepe's other House sources
  ["blackjack_payout (a won Camfrog hand's profit draw)", "players", [["blackjack-bet", -1000], ["blackjack-payout", 2000]], { house: [[-1000, "blackjack_payout"]], moves: [] }],
  ["heist buy-ins into the House (a convoy job)", "players", [["heist-buyin", -3000], ["heist-buyin", -3000]], { house: [[6000, "heist buy-ins"]], moves: [] }],
  ["heist loot out of the House", "players", [["heist-round", 2500]], { house: [[-2500, "heist loot"]], moves: [] }],
  ["turf spill (_vault_feed: Reserve 50 / House 50)", "pepe", [], { house: [[2001, "turf spill"]], moves: [["pv-" + "e".repeat(32), "turf spill", [["reserve", 2000]]]] }],
  ["a routed charge's turf:item share spilled inside the route (its flow)", "players", [["command-say", -3000]],
   { house: [[1500, "say"]], moves: [["pv-" + "f".repeat(32), "say", [["reserve", 1500]]]] }],
  ["say refunds (_route_reverse)", "players", [["say-refund", 1000]], { house: [[-700, "say refunds"]], moves: [["pv-" + "a".repeat(32), "say refunds", [["reserve", -300]]]] }],
  ["fine_automod refunds", "players", [["automod-fine-refund", 800]], { house: [[-800, "fine_automod refunds"]], moves: [] }],
  ["raffle returned (_unfund: an undelivered House-funded prize)", "players", [], { house: [[-1500, "raffle"], [1500, "raffle returned"]], moves: [] }],
  ["showdown bullseye", "pepe", [["showdown-bullseye", 700]], { house: [[-700, "showdown bullseye"]], moves: [] }],
];
const DAY0 = Date.UTC(2027, 0, 4);
const dayOf = (i) => new Date(DAY0 + i * 86400000).toISOString().slice(0, 10);
const ITEM4 = dayOf(TABLE.length);

test.before(async () => {
  await FX.build({ runQuery, getQuery });
  await EF.init();
  EF._setWarn(() => {});
  EF._setClock(() => Date.parse(dayOf(TABLE.length + 2) + "T20:00:00Z"));
  for (let i = 0; i < TABLE.length; i++) {
    const [, , wallet, sends, escrow] = TABLE[i];
    const D = dayOf(i);
    let ms = at(D, 10);
    for (const [type, pts] of wallet) {
      const tx = await T("u1", type, pts, ms);
      if (escrow && pts < 0) {       // the hold (its wallet row), settled with all of it kept: Pepe-local (escrow/ledger.js)
        const h = `h-${escrow.ref}-${i}`, st = `st-${escrow.ref}-${i}`;
        await runQuery(`INSERT INTO escrow_holds (id, key, ref, kind, user_id, username, amount, state, created, done_at, done_key, txid, via)
                        VALUES (?, ?, ?, ?, 'u1', 'fixture', ?, 'spent', ?, ?, ?, ?, 'pepe')`, [h, "hold:" + h, escrow.ref, escrow.kind, -pts, ms, ms + 1000, st, tx]);
        await runQuery("INSERT INTO escrow_moves (key, op, ref, ts, amount, via, result) VALUES (?, 'settle', ?, ?, ?, 'pepe', ?)",
                       [st, escrow.ref, ms + 1000, -pts, JSON.stringify({ ok: true, paid: [], fees: [], kept: -pts, holds: [h] })]);
      }
      ms += 60000;
    }
    for (const [amount, source] of sends.house) { await HOUSE(amount, source, `ja-${i}-${uid}`, ms); ms += 10000; }
    for (const [key, flow, legs] of sends.moves) { await MV(key, { flow }, legs, ms); ms += 10000; }
  }
  // one day at a Camfrog table, in _bj_settle's / the hold'em settle's order - u1 bets 1,000 and wins 2,000 (the profit
  // drawn from the House: _mo_house_debit(1000, "blackjack_payout")), u2 loses 5,000 (_route_pat("blackjack_losses"): House 4,940
  // / pad 60), u3 pushes 500; a hold'em hand: two 10,000 buy-ins, 12,000 + 7,500 cashed out, the 500 rake routed (House 400 / pad 100)
  let ms = at(ITEM4, 21);
  for (const [u, type, pts] of [["u1", "blackjack-bet", -1000], ["u2", "blackjack-bet", -5000], ["u3", "blackjack-bet", -500],
                                ["u1", "blackjack-payout", 2000], ["u3", "blackjack-payout", 500]]) { await T(u, type, pts, ms); ms += 1000; }
  await HOUSE(4940, "blackjack_losses", "ja-bj4", ms);
  await MV("rv-pad-a-9701:in", { flow: "blackjack_losses" }, [["room:pad-a", 60]], ms + 500);
  await HOUSE(-1000, "blackjack_payout", "hd-bj-4", ms + 5000);
  ms = at(ITEM4, 22);
  for (const [u, type, pts] of [["u4", "holdem-buyin", -10000], ["u5", "holdem-buyin", -10000], ["u4", "holdem-cashout", 12000],
                                ["u5", "holdem-cashout", 7500]]) { await T(u, type, pts, ms); ms += 60000; }
  await HOUSE(400, "holdem_rake", "ja-hm4", ms);
  await MV("rv-pad-a-9702:in", { flow: "holdem_rake" }, [["room:pad-a", 100]], ms + 500);
});

for (let i = 0; i < TABLE.length; i++) {
  const [name, cp] = TABLE[i];
  test(`House source table: ${name} -> ${cp}, R = 0`, async () => {
    const d = (await EF.serve({ from: dayOf(i), to: dayOf(i) })).days[0];
    const rows = (d.vaults.house && d.vaults.house.rows) || [];
    assert.ok(rows.length > 0, "a House row");
    assert.deepEqual([...new Set(rows.map((r) => r[0]))], [cp], JSON.stringify(rows));
    assert.deepEqual([d.recon.residual, d.recon.by_cat, d.recon.unmapped_flows, d.recon.unclassified, d.recon.supply.gap],
                     [0, [], { n: 0, amount: 0 }, { n: 0, cr: 0, dr: 0 }, 0]);
  });
}

test("a Camfrog blackjack round (win drawn, loss routed, push) and a hold'em hand with its rake - R = 0 on the day", async () => {
  const d = (await EF.serve({ from: ITEM4, to: ITEM4 })).days[0];
  assert.deepEqual(d.vaults.house.rows, [["players", "", "casino_tables", "blackjack_losses", 4940, 0, 1],
                                         ["players", "", "casino_tables", "blackjack_payout", 0, 1000, 1],
                                         ["players", "", "casino_tables", "holdem_rake", 400, 0, 1]]);
  assert.deepEqual(d.players.src, [["house", "casino_tables", 1000, 5340, 3], ["rooms", "casino_tables", 0, 160, 2]]);
  assert.deepEqual([d.recon.residual, d.recon.by_cat, d.recon.unmapped_flows, d.recon.unclassified, d.recon.pepe_in, d.recon.pepe_out,
                    d.recon.supply.gap], [0, [], { n: 0, amount: 0 }, { n: 0, cr: 0, dr: 0 }, 0, 0, 0]);
  assert.equal(d.players.tot.net, -4500, "the players lost 4,000 at blackjack and 500 of rake");
});

// ── renamed between Pepe 1.99apo (prod) and 1.99apq: the old and the new name ──
// [old, new, cat, House / single-leg side] - "(none)": the old bot sent no why (the site saw "pepe" at the House, an untagged
// Pepe move on a pool - econflows.js's untagged rule)
const RENAMED = [
  ["undo (the answer was lost and the caller gave up)", "undo lost answer", "heists", "pepe"],                     // pepe_gangstore GANG_UNDO_WHY
  ["undo (the answer was lost and the caller gave up) (gang gone)", "undo lost answer (gang gone)", "heists", "pepe"],
  ["(none)", "heist buy-ins", "heists", "players"],                                     // frida-bot heist buy-ins
  ["(none)", "heist loot", "heists", "players"],
  ["(none)", "turf spill", "heists", "deferred"],                                       // _vault_feed
  ["(none)", "reserve auto-top-up", "policy", "mint"],
  ["turf", "room payout: gang", "room_payouts", "deferred"],                            // a gang credit's flow (pepe_roomwars)
  ["turf", "convoy", "heists", "deferred"],
  ["vault deposit", "vault lotto reseed", "policy", "vault"],                           // pepe_lotto / pepe_vaults whys
  ["vault deposit", "vault launch seed", "policy", "vault"],
  ["vault withdrawal", "vault stakers pool close", "policy", "vault"],
  ["vault withdrawal", "vault protocol dividend", "treasury", "vault"],
  ["vault deposit", "vault top-up", "treasury", "vault"],
  ["vault deposit", "vault casino top-up", "policy", "vault"],
  ["vault deposit", "vault casino feed", "policy", "vault"],
  ["vault deposit", "vault casino overflow", "policy", "vault"],
  ["vault deposit", "vault loan insurance", "policy", "vault"],
  ["vault deposit", "vault house refill (1.98b)", "policy", "vault"],
  ["pepe", "blackjack_losses", "casino_tables", "players"],                             // a routed House leg's source
  ["pepe", "holdem_rake", "casino_tables", "players"],
  ["undo activity_rewards (answer lost, caller gave up)", "activity_rewards", "chat_bonus", "players"],   // a pools undo's flow
];
test("every name renamed between Pepe 1.99apo and 1.99apq: the old one and the new one both mapped", () => {
  for (const [oldName, newName, cat, side] of RENAMED) {
    const nw = R.flowCat(newName);
    assert.deepEqual([nw.cat, nw.known, R.cpSide(nw.cp)], [cat, true, side], newName);
    if (oldName === "(none)") continue;
    const od = R.flowCat(oldName);
    if (oldName === "pepe") assert.equal(R.houseAdjustSide(oldName), "pepe", "the old bot's routed House legs: Pepe-local by the rule, as before");
    else if (oldName === "turf") assert.equal(R.cpSide(od.cp), "deferred", oldName);
    else assert.ok(od.known && (oldName.startsWith("vault ") ? R.cpSide(od.cp) === "vault" : od.cat === cat), `${oldName}: ${od.cat}/${od.cp}`);
  }
});
