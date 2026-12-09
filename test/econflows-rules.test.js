// Offline tests for econflows-rules.js (1.99app econ flows) - pure, no database:
//   * every wallet type SHAPE of the 14-day evidence (names, pads, voices and ids replaced) -> its category and side
//   * first match wins (Gold Spins before the store, command-<x>-refund before command-<x>, ...)
//   * the overrides 1-8 (escrow link, donation, convoy, trivia payout, Room Wars, turf, bare "bonus win", rehearsals)
//   * the regex port: the JS u-flag differences from Python (\w / \d are ASCII, `$` never before a final newline)
//   * the flow-name whitelist (ids never leave), the claim table, ESCROW_CAT, the category enum
//   * the FLOW_CAT inventory: every ROUTE_FLOWS key of Pepe's routing table, every site payout / claim flow and every Pepe `why`
//     literal the flows carry maps to a category other than "other"
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-rules.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const R = require(path.join(__dirname, "..", "econflows-rules"));

// [type, points, ctx, cat, side(, band)] - ctx.link: the wallet row is an escrow hold's / settle's / refund's (or a stash move's)
const E = { link: "escrow" }, S = { link: "stash" }, B = { bonus: true };
const SHAPES = [
  ["tip sent", -100, {}, "tips_p2p", "within", "p2p"], ["tip received", 100, {}, "tips_p2p", "within", "p2p"],
  ["blackjack payout", 100, {}, "casino_tables", "vault"], ["blackjack bet", -100, {}, "casino_tables", "vault"],
  ["blackjack double", -100, {}, "casino_tables", "vault"], ["blackjack split", -100, {}, "casino_tables", "vault"],
  ["blackjack insurance", -100, {}, "casino_tables", "vault"], ["blackjack refund (left the table)", 100, {}, "casino_tables", "vault"],
  ["donation", 1000, {}, "donations_comps", "mint"], ["donation", -1000, E, "donations_comps", "within", "escrow"],
  ["bounty-expired-refund", 100, E, "pvp", "within", "escrow"],
  ["stash-withdraw", 100, S, "staking_stash", "within", "stash"], ["stash-deposit", -100, S, "staking_stash", "within", "stash"],
  ["brawl-stake", -100, E, "pvp", "within", "escrow"], ["brawl-refund", 100, E, "pvp", "within", "escrow"], ["brawl-win", 100, E, "pvp", "within", "escrow"],
  ["store sale: Item - virtual collectible to someone (website)", 100, {}, "store_p2p", "within", "p2p"],
  ["purchase of Item - virtual collectible", -100, {}, "store_p2p", "within", "p2p"],
  ["Duel wager", -100, E, "pvp", "within", "escrow"], ["Duel winnings", 100, E, "pvp", "within", "escrow"], ["Duel refund", 100, E, "pvp", "within", "escrow"],
  ["bonus win", 100, {}, "other", "unknown"],
  ["command-say", -10, {}, "commands", "vault"], ["command-imagine", -10, {}, "commands", "vault"], ["command-ask", -10, {}, "commands", "vault"],
  ["command-chart", -10, {}, "commands", "vault"], ["command-camsurcharge", -10, {}, "commands", "vault"], ["command-roast", -10, {}, "commands", "vault"],
  ["command-clip", -10, {}, "commands", "vault"], ["command-snap", -10, {}, "commands", "vault"],
  ["Wager: Public Spin", -5000, {}, "wheel", "vault"], ["Reward: Public Spin", 10, {}, "wheel", "vault"], ["Wager: Gold Spin", -5000, {}, "wheel", "vault"],
  ["Reward: Gold Spin", 10, {}, "wheel", "vault"], ["Jackpot Win (partial)", 10, {}, "wheel", "vault"],
  ["💸 room payout (regulars' share) p/pad-a", 10, {}, "room_payouts", "vault"], ["💸 room payout (owner share) p/pad-b", 10, {}, "room_payouts", "vault"],
  ["heist-gear", -10, {}, "heists", "vault"], ["heist-buyin", -10, {}, "heists", "vault"], ["gang-withdraw", 10, {}, "heists", "vault"],
  ["sheet-regen", -10, {}, "heists", "vault"], ["avatar-regen", -10, {}, "heists", "vault"],
  ["roulette bet", -10, {}, "roulette", "vault"], ["roulette payout", 10, {}, "roulette", "vault"], ["roulette refund (undo)", 10, {}, "roulette", "vault"],
  ["roulette refund (clear)", 10, {}, "roulette", "vault"],
  ["lotto-tickets", -10, {}, "lotto", "vault"], ["lotto-3pb", 10, {}, "lotto", "vault"], ["lotto-1pb", 10, {}, "lotto", "vault"], ["lotto-0pb", 10, {}, "lotto", "vault"],
  ["lotto-2", 10, {}, "lotto", "vault"], ["lotto-3", 10, {}, "lotto", "vault"], ["lotto-2pb", 10, {}, "lotto", "vault"],
  ["Level 5 milestone", 10, {}, "rewards", "vault"], ["Level 10 milestone", 10, {}, "rewards", "vault"], ["Level-up reward (Lv 1)", 10, {}, "rewards", "vault"],
  ["Level-up reward (Lv 42)", 10, {}, "rewards", "vault"], ["Achievement: Some Name", 10, {}, "rewards", "vault"], ["Achievement: Pop the Lock", 10, {}, "rewards", "vault"],
  ["Achievement: First Post!", 10, {}, "rewards", "vault"], ["Achievement: B-I-N-G-O", 10, {}, "rewards", "vault"], ["Welcome PAT", 10, {}, "rewards", "vault"],
  ["arena-buyin", -10, {}, "pvp", "pepe"], ["showdown-buyin", -10, {}, "pvp", "pepe"],
  ["holdem cash-out", 10, {}, "casino_tables", "within", "p2p"], ["holdem buy-in", -10, {}, "casino_tables", "within", "p2p"],
  ["market-win", 10, {}, "markets", "vault"], ["account-deleted", -10, {}, "account", "vault"], ["stale-restore", 10, {}, "account", "vault"],
  ["voice-voice1", -10, {}, "commands", "vault"], ["voice-another_voice", -10, {}, "commands", "vault"],
  ["loan-repayment", -10, {}, "loans", "vault"], ["reserve-loan", 10, {}, "loans", "vault"],
  ["purchase of 📼 Play from Plex: Some Film (2026) on some_pad", -10, {}, "site_spend", "vault"], ["sponsor", -10, {}, "commands", "vault"],
  ["bingo-cards", -10, E, "room_games", "within", "escrow"], ["bingo-blackout", 10, E, "room_games", "within", "escrow"],
  ["bingo-cancel-refund", 10, E, "room_games", "within", "escrow"], ["bingo-line", 10, E, "room_games", "within", "escrow"],
  ["bingo-false-call", -10, E, "room_games", "within", "escrow"], ["bingo-rollover", 1, {}, "room_games", "vault"],
  ["convoy-hijack-buyin", -10, {}, "heists", "vault"], ["convoy-hijack-buyin", -10, E, "heists", "within", "escrow"],
  ["🪞 likeness royalties (lkr:00000000-0000-4000-8000-000000000000:2026-12-03:606)", 10, {}, "likeness", "vault"],
  // the bonus_winners sub-types (COALESCE(bonus_winners.type, transactions.type))
  ["camfrog-raffle", 10, B, "room_games", "vault"], ["mic-hourly", 10, B, "room_games", "vault"], ["pictionary-win", 10, B, "room_games", "vault"],
  ["heist-vault", 10, B, "heists", "vault"], ["heist-escape", 10, B, "heists", "vault"], ["store-score", 10, B, "heists", "vault"],
  ["say-refund", 10, B, "commands", "vault"], ["imagine-refund", 10, B, "commands", "vault"], ["voice-refund-voice1", 10, B, "commands", "vault"],
  ["beg", 10, B, "chat_bonus", "vault"], ["discord-boost", 10, B, "chat_bonus", "vault"], ["arena-win", 10, B, "pvp", "pepe"],
  ["trivia-buyin", -10, B, "room_games", "pepe"],
];

test("every evidence type shape gets its category and side", () => {
  for (const [type, pts, ctx, cat, side, band] of SHAPES) {
    const c = R.walletClass(type, pts, ctx);
    assert.equal(c.cat, cat, `${type}: cat`);
    assert.equal(c.side, side, `${type}: side`);
    if (band) assert.equal(c.band, band, `${type}: band`);
    assert.ok(R.CATS[c.cat], `${type}: ${c.cat} is in the enum`);
  }
});

test("first match wins", () => {
  assert.equal(R.walletBase("purchase of +100 Daily Gold Spins (a pack)").cat, "wheel", "Gold Spins before the store");
  assert.equal(R.walletBase("purchase of 📼 Play from Plex: X on y").cat, "site_spend", "a Plex play before the store");
  assert.equal(R.walletBase("purchase of A Thing").cat, "store_p2p");
  assert.equal(R.walletBase("command-say-refund").kind, "refund", "command-<x>-refund before command-<x>");
  assert.equal(R.walletBase("command-say").kind, "charge");
  assert.equal(R.walletBase("voice-refund-v1").kind, "refund", "voice-refund-<x> before voice-<x>");
  assert.equal(R.walletBase("voice-unlock-v1").kind, "charge");
  assert.equal(R.walletBase("cosmetic-refund").kind, "escrow_refund", "cosmetic-refund before cosmetic-<x>");
  assert.equal(R.walletBase("cosmetic-hat").cp, "escrow");
  assert.equal(R.walletBase("lotto-ab-refund").kind, "refund");
  assert.equal(R.walletBase("bingo-x-refund").kind, "escrow_refund");
  assert.equal(R.walletBase("anything else at all").cp, "unknown");
  assert.equal(R.walletBase("").cp, "unknown");
});

test("override 1: the escrow link - a linked row is within whatever its type; an escrow-typed row Pepe charged / paid himself is pepe", () => {
  assert.deepEqual(R.walletClass("heist-gear", -10, { link: "escrow" }), { cat: "heists", side: "within", band: "escrow" });
  assert.deepEqual(R.walletClass("arena-refund", 10, { link: "escrow" }), { cat: "pvp", side: "within", band: "escrow" }, "a keyed refund's txid");
  assert.deepEqual(R.walletClass("stash-deposit", -10, { link: "stash" }), { cat: "staking_stash", side: "within", band: "stash" });
  assert.equal(R.walletClass("brawl-stake", -10, {}).side, "pepe", "an unlinked escrow-typed debit");
  assert.equal(R.walletClass("Duel winnings", 10, { bonus: true }).side, "pepe", "an escrow-typed credit with a bonus_winners row");
  assert.equal(R.walletClass("Duel winnings", 10, {}).side, "within", "an escrow-typed credit without one stays within");
});

test("overrides 2-8", () => {
  assert.equal(R.walletClass("donation", 500, {}).side, "mint");
  assert.deepEqual(R.walletClass("donation", -500, {}), { cat: "donations_comps", side: "within", band: "escrow" });
  assert.equal(R.walletClass("heist-convoy", 10, {}).side, "pepe");
  assert.equal(R.walletClass("trivia-payout", 10, {}).side, "pepe");
  assert.equal(R.walletClass("camfrog-trivia", 10, {}).side, "vault");
  for (const t of ["room-wars", "room-wars-disband", "room-war-bounty", "convoy-hijack", "rw-rehearsal", "rw-rehearsal-return"]) {
    assert.equal(R.walletClass(t, 10, {}).side, "pepe", t);
  }
  for (const t of ["turf-claim", "turf-wages", "turf_bonus", "turf season pot"]) assert.equal(R.walletClass(t, 10, {}).side, "pepe", t);
  assert.deepEqual(R.walletClass("bonus win", 10, {}), { cat: "other", side: "unknown", label: "chat credit (no sub-type)" });
  assert.deepEqual(R.walletClass("say-refund-stagetest", 10, {}), { cat: "ops", side: "vault" }, "a stage test - not a refund");
  assert.deepEqual(R.walletClass("blackjack-replay", 10, {}), { cat: "ops", side: "vault" });
  assert.equal(R.walletClass("ledger-correction", 10, {}).side, "exclude");
  assert.equal(R.walletClass("Claimed: PAT earned in chat", 10, {}).band, "escrow");
});

test("the regex port: JS u-flag behaviour where it differs from Python", () => {
  assert.equal(R.walletBase("tip sent\n").cp, "unknown", "`$` never matches before a final newline in JS");
  assert.equal(R.walletBase("x-cancel-refund").cp, "escrow");
  assert.equal(R.walletBase("é-cancel-refund").cp, "unknown", "\\w is ASCII in JS");
  assert.equal(R.walletBase("lotto-٣pb").cp, "unknown", "\\d is ASCII in JS");
  assert.equal(R.walletBase("🗣️ voice unlock: v").cat, "site_spend", "emoji with a variation selector");
  assert.equal(R.walletBase("⭐ Gold Tier renewal: x").cat, "site_spend", "\\S matches an astral / BMP symbol");
  assert.equal(R.walletBase("💸 room payout (x) p/y").cat, "room_payouts");
});

test("the flow-name whitelist keeps ids out", () => {
  for (const n of ["say", "room games: raffle", "room payout: gang", "say refunds", "treasury: waterfall fed", "treasury: protocol dividend",
                   "funded: levelup", "capital: market_buy", "vault deposits", "wheel spins", "escrow:RH", "pepe adjust: showdown bullseye",
                   "fortknox overflow", "untagged pepe move", "lkpay:release"]) {
    assert.equal(R.safeName(n), n, n);
  }
  for (const n of ["room:pad-a", "gang:g1", "u1", "funded: u123", "room games: Raffle 2", "room games: x:y", "a1b2c3d4-uuid", "claim:abc",
                   "incentives:levelup", "pepe adjust: Some Name", "treasury: some id 1"]) {
    assert.equal(R.safeName(n), "other", n);
  }
  assert.equal(R.safeName(""), "");
});

test("claims: the claim table", () => {
  const c = (flow, type = "", amount = 1) => R.claimClass({ flow, type, amount });
  assert.deepEqual([c("incentives:achievements").cls, c("incentives:achievements").cat, c("incentives:achievements").player], ["players", "rewards", true]);
  assert.equal(c("fortknox:library_play").cat, "site_spend");
  assert.equal(c("stale_restore").cat, "account");
  assert.equal(c("room:boost:pad-a").cat, "site_spend");
  assert.deepEqual([c("lkhold:voice").cls, c("lkhold:voice").cat], ["players", "likeness"]);
  assert.deepEqual([c("lkpay:release").cls, c("likeness_legacy").cls], ["players", "players"]);
  for (const f of ["lkpay:return", "lkret", "fortknox:lkret", "room:lkret:pad-a"]) assert.equal(c(f).cls, "lkreturn", f);
  assert.equal(R.lkretPool("room:lkret:pad-a"), "room:pad-a");
  assert.equal(R.lkretPool("lkret"), "reserve");
  for (const f of ["house_adjust", "flash:house:wheel"]) assert.deepEqual([c(f).cls, c(f).player], ["house", false], f);
  assert.deepEqual([c("wheel_shortfall", "wheel jackpot reseed").cls, c("wheel_shortfall", "wheel jackpot reseed").cat], ["house", "wheel"]);
  assert.equal(c("wheel_shortfall", "wheel prize shortfall").cls, "players");
  assert.deepEqual([c("mint:donation").cls, c("mint:donation").player], ["mint", false]);
  assert.deepEqual([c("creators").cls, c("creators").cat], ["escrow", "store_p2p"]);
});

test("escrow kinds, pool keys, the category enum", () => {
  assert.deepEqual(["W", "X", "BT", "CH", "PVP"].map(R.escrowCat), ["pvp", "pvp", "pvp", "pvp", "pvp"]);
  assert.equal(R.escrowCat("BT12"), "pvp", "a ref's letters");
  assert.deepEqual(["B", "DN", "RH", "M", "L", "TNY", "VGF", "CRS", "RFT", "ZZ"].map(R.escrowCat),
                   ["room_games", "donations_comps", "heists", "markets", "loans", "casino_tables", "tips_p2p", "store_p2p", "store_p2p", "other"]);
  assert.deepEqual(["reserve", "jackpot", "room:pad-a", "room:user:u1", "gang:g1", "market:94", "burn", "Bad Key!"].map(R.holderOfPool),
                   ["reserve", "house", "rooms", "profiles", "gangs", "markets", "burn", "unknown"]);
  for (const r of R.RULES) assert.ok(R.CATS[r[1]], `rule cat ${r[1]}`);
  for (const [f, [cat]] of Object.entries(R.FLOW_CAT)) assert.ok(R.CATS[cat], `FLOW_CAT ${f}: ${cat}`);
  for (const cat of Object.values(R.ESCROW_CAT)) assert.ok(R.CATS[cat], cat);
  for (const cp of new Set(R.RULES.map((r) => r[3]))) assert.ok(cp in R.SIDE, `the side table knows cp ${cp}`);
  assert.ok(Number.isInteger(R.REV) && R.REV >= 1);
});

// Pepe's routing table (pepe_routes.py ROUTE_FLOWS, Pepe 1.99apo): every key
const ROUTE_FLOWS = ["ask", "roast", "look", "imagine", "chart", "video", "clip", "snap", "topic", "remind", "relay", "shoutout", "say", "camsurcharge",
  "micsurcharge", "queue", "voice", "voice_unlock", "soundboard", "soundboard_room", "heist_gear", "sponsor", "cosmetics", "sheetregen", "avatarregen",
  "gangcreate", "blackjack_losses", "holdem_rake", "lotto_tickets", "bingo_house", "wager_fee", "market_fee", "bounty_fee", "heist_market_fee",
  "raffle_fee", "wheel", "fight_rake", "fine_admin", "fine_mod", "fine_automod", "fine_pad", "loan_interest", "turf_buyins", "turf_upgrades",
  "turf_upkeep", "turf_fortify", "gang_withdraw_cut", "dust", "auto_escrow_expired", "levelup", "new_account", "connect_bonus", "redeem_codes",
  "platform_rewards", "wheel_shortfall", "achievements", "room_owner", "raffle", "mic_hourly", "beg", "pictionary", "turf_income", "turf_season",
  "store_heist", "room_owner_hold"];
// the site's payout / claim flows (funding.js fundPayout / takeFunds callers, boosts.routeInTx kinds, likeness.js, staffgrant.js, ...)
const SITE_FLOWS = ["levelup", "new_account", "connect_bonus", "redeem_codes", "platform_rewards", "wheel_shortfall", "room_owner", "staff_grant",
  "voice_refund", "achievements", "library_play", "boost", "slot_fee", "challenge_fee", "pad_cosmetic", "house_adjust", "stale_restore",
  "account_deleted", "stale_reclaim", "activity_rewards", "lkpay:release", "lkpay:return", "lkret", "fortknox:lkret", "likeness_legacy",
  "incentives:achievements", "fortknox:library_play", "room:boost:pad-a", "escrow:RH", "escrow:B", "escrow:DN", "market_resolve", "market_seed",
  "market_buy", "market_sell", "reserve_loan", "reserve_loan_repay", "vaults", "waterfall stakers", "waterfall fed", "waterfall incentives",
  "vault fed loan repaid", "incentive guarantee", "fortknox overflow", "casino overflow", "floor top-up", "fed-mint", "undo achievements (credit failed)"];
// Pepe's `why` / tag literals that travel as a move's flow (pepe_vaultlog MINT_TAGS / MOVE_TAGS, frida-bot !reserve pay, the recipe's slices,
// the heist / turf / room-payout tags) and the flows of the 14-day evidence
const PEPE_WHYS = ["!reserve pay", "room payout: owner", "room payout: regulars", "room payout: gang", "admin-mint", "automint",
  "mint: lotto jackpot carry-over", "fortknox migration", "vault econ seed", "vault fed loan", "vault fed loans", "pad vault transfer", "vault deposit",
  "room vault migration", "reserve fund", "heist buy-ins", "heist loot", "turf spill", "convoy", "reserve auto-top-up", "activity top-up pool",
  "room payouts", "room games: raffle", "room games: mic_hourly", "room games: pictionary", "room_upkeep", "turf", "turf_tick", "say refunds",
  "room vault refunds", "imagine refunds", "camsurcharge refunds", "voice refunds",
  // Room Wars' vault / pad legs (pepe_roomwars._rw_tx_run: a leg's flow, else "room wars"; _rv_credit's flow "room_wars"), the turf
  // season's releases (pepe_turfseason), the pads' cap excess, the gang store's gone-gang credits, the recipe's returns and the
  // staging rehearsals - the bot's why= / "flow": literals from Pepe 1.99apq
  "room wars", "room_wars", "room wars bounty", "room wars police raid", "room wars disband dust", "room wars (gang gone)",
  "room wars disband (member unreachable)", "room_war_slash", "room_neglect_slash", "room gang slice",
  "turf tills (released)", "turf convoy cargo (released)", "turf stake (no holder left)", "turf stake (member unreachable)",
  "turf season pot (no next season)", "gang disband (member unreachable)", "gang withdrawal (member unreachable)", "turf (gang gone)",
  "room payout returned", "activity_rewards returned", "room games: raffle returned", "beg returned", "say refund shortfall",
  "launchpad grant", "launchpad match", "room vault follows its pad", "room wars rehearsal (staging)", "activity pool rehearsal (staging)",
  "recipe rehearsal (staging)", "rehearsal: staging's float for prod's queued stakes", "staging test house profit", "replay house profit",
  // a Pepe-run blackjack win's House draw (frida-bot _bj_settle -> _mo_house_debit), the !clipmic charge, the
  // reversals of a lost-answer move (pepe_poolstore / pepe_gangstore) and a gone gang's credit of one
  "blackjack_payout", "clipmic", "undo activity_rewards (answer lost, caller gave up)", "undo heist loot (answer lost, caller gave up)",
  "undo (the answer was lost and the caller gave up)", "undo (the answer was lost and the caller gave up) (gang gone)"];

// Pepe's DEFAULT_PAT_COSTS keys (frida-bot.py, Pepe 1.99apq): each is a route flow (_charge_pat -> route.flow <key>; the heist / gang ones
// through _charge_routed) and _refund_pat's wallet type "<key>-refund". "spin" is the website wheel's (the chat only shows its price)
const PAT_COST_KEYS = ["ask", "roast", "say", "imagine", "video", "chart", "music", "epstein", "web", "look", "topic", "clip", "snap", "camsurcharge",
  "micsurcharge", "queue", "sponsor", "sheetregen", "avatarregen", "gangcreate", "remind", "relay", "shoutout", "clipmic"];
// every escrow ref prefix Pepe holds under (pepe_*._escrow_hold refs, Pepe 1.99apq) and the site's own (escrow/ledger.js kindOf)
const ESCROW_KINDS = { W: "pvp", X: "pvp", BT: "pvp", CH: "pvp", PVP: "pvp", AC: "pvp", B: "room_games", DN: "donations_comps", RH: "heists",
  RW: "heists", M: "markets", L: "loans", TNY: "casino_tables", VGF: "tips_p2p", CS: "store_p2p", RV: "site_spend", DJS: "commands", T: "lotto",
  PV: "staking_stash" };

// the site's own flow literals, read from the code (not a curated list): boosts.KIND_FLOW, premium's routing rows (DEFAULTS.routes)
// and every `flow: "<x>"` / `const FLOW = "<x>"` / "fortknox:<x>" / "incentives:<x>" / `room:<x>:${...}` literal, plus the flows the
// reserve_claims writers put in their INSERTs - so a new payout / spend / claim flow fails here until econflows-rules.js knows it
const fs = require("fs");
const repo = path.join(__dirname, "..");
// flows that never reach a pool move or a claim: econ.ingestCharges telemetry only (shop.js)
const NOT_A_MOVE = new Set(["spinboost"]);
function codeFlows() {
  const files = [];
  (function walk(d) {
    for (const f of fs.readdirSync(d)) {
      if (["node_modules", ".git", "test", "public", "views", "docs"].includes(f) || f.startsWith(".")) continue;
      const p = path.join(d, f);
      const s = fs.lstatSync(p);
      if (s.isSymbolicLink()) continue;
      if (s.isDirectory()) walk(p); else if (f.endsWith(".js")) files.push(p);
    }
  })(repo);
  const found = new Map();
  const add = (f, where) => { if (f && !found.has(f)) found.set(f, where); };
  const RES = [/\bflow:\s*"([^"$`\\]{1,64})"/g, /\bflow:\s*'([^'$`\\]{1,64})'/g, /\bconst FLOW = "([^"]{1,64})"/g, /"((?:fortknox|incentives):[a-z_]{1,40})"/g,
               /`room:([a-z_]{1,40}):\$\{/g, /INSERT INTO reserve_claims[^;]*?VALUES \(\?, '([a-z_:]{1,64})'/g,
               /INSERT INTO reserve_claims[^;]*?VALUES \([^)]*\)",\s*\[\s*[^,\]]+,\s*"([a-z_:]{1,64})"/g];
  for (const p of files) {
    const src = fs.readFileSync(p, "utf8"), rel = path.relative(repo, p);
    let m;
    for (const re of RES) { re.lastIndex = 0; while ((m = re.exec(src))) add(m[1], rel); }
  }
  // boosts.KIND_FLOW's values, premium's routing rows
  const kf = /const KIND_FLOW = Object\.freeze\(\{([^}]*)\}\)/.exec(fs.readFileSync(path.join(repo, "boosts.js"), "utf8"));
  assert.ok(kf, "boosts.js KIND_FLOW");
  for (const m of kf[1].matchAll(/:\s*"([a-z_]+)"/g)) add(m[1], "boosts.js KIND_FLOW");
  // the incentive budget's /spend flows (policy/budget.js SPEND_FLOWS: Pepe's _fund_pay flows, the launchpad's grant and match)
  const sf = /const SPEND_FLOWS = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(fs.readFileSync(path.join(repo, "policy", "budget.js"), "utf8"));
  assert.ok(sf, "policy/budget.js SPEND_FLOWS");
  for (const m of sf[1].matchAll(/^\s*([a-z_]+):\s*\{/gm)) add(m[1], "policy/budget.js SPEND_FLOWS");
  const pr = /\broutes: \{([\s\S]*?)\}\s*,?\s*\n\}\);/.exec(fs.readFileSync(path.join(repo, "premium.js"), "utf8"));
  assert.ok(pr, "premium.js DEFAULTS.routes");
  for (const m of pr[1].matchAll(/\b([a-z_]+): \[\[/g)) add(m[1], "premium.js routes");
  return found;
}

test("FLOW_CAT inventory, from the code: every flow the site's own modules move or claim maps to a category", () => {
  const found = codeFlows();
  assert.ok(found.size >= 50, `read ${found.size} flow literals`);
  const miss = ["incentives:casino_mtt", "stage_slot", "pad_cosmetics", "quotes", "stickers", "soundboard_pack", "soundboard_legend", "prime_time",
                "prime_plus", "season_pass", "challenge", "challenge_hold", "creators", "fortknox:pad_create", "feed_post", "shop_fee", "shop_fee_refund",
                "bot_cleanup", "stale_reclaim", "mint:donation", "incentives:launchpad_welcome", "gang_deposit", "gang_disband", "launchpad_grant",
                "launchpad_match", "turf_season"].filter((f) => !found.has(f));
  assert.deepEqual(miss, [], "the scan sees these");
  const bad = [];
  for (const [f, where] of found) {
    if (NOT_A_MOVE.has(f)) continue;
    const c = R.flowCat(f), cc = R.claimClass({ flow: f });
    const ok = (c.known && c.cat !== "other") || (cc.known && cc.cat !== "other");
    if (!ok) bad.push(`${f} (${where})`);
  }
  assert.deepEqual(bad, [], "unmapped flows in the code");
  // claim / spend flows the curated list missed
  assert.deepEqual(["quotes", "stickers", "soundboard_pack", "soundboard_legend", "prime_time", "prime_plus", "season_pass", "stage_slot", "pad_cosmetics"]
                     .map((f) => [R.flowCat(f).cat, R.flowCat(f).cp]), new Array(9).fill(["site_spend", "in"]));
  assert.deepEqual([R.flowCat("incentives:casino_mtt").cat, R.flowCat("incentives:casino_mtt").cp], ["casino_tables", "out"]);
  assert.deepEqual([R.claimClass({ flow: "room:pad_cosmetics:pad-a" }).cat, R.claimClass({ flow: "fortknox:stage_slot" }).cat], ["site_spend", "site_spend"]);
  for (const f of ["creators", "fortknox:creators", "room:creators:pad-a"]) assert.deepEqual([R.claimClass({ flow: f }).cls, R.claimClass({ flow: f }).cat], ["escrow", "store_p2p"], f);
});

test("Pepe's own dividend and Reserve top-up are the Treasury's; the casino top-up stays policy", () => {
  assert.deepEqual([R.flowCat("vault protocol dividend").cat, R.flowCat("vault top-up").cat, R.flowCat("vault casino top-up").cat], ["treasury", "treasury", "policy"]);
  assert.ok(R.flowCat("vault casino top-up").known, "the pattern takes a '-'");
  for (const n of ["vault protocol dividend", "vault top-up", "vault casino top-up", "treasury: protocol dividend", "treasury: vault top-up"]) assert.equal(R.safeName(n), n, n);
});

test("a mic challenge prize is never a room payout (the room-payout rule); its hold and payment flows are known", () => {
  assert.equal(R.isRoomPayoutType("💸 room payout (regulars' share) p/pad-a"), true);
  assert.equal(R.isRoomPayoutType("🎤 mic challenge prize p/pad-a"), false, "paid from its hold, not a room payouts move");
  assert.deepEqual(R.walletClass("🎤 mic challenge prize p/pad-a", 100, {}), { cat: "room_payouts", side: "vault" }, "still a pad's payout on the wallet side");
  assert.deepEqual([R.flowCat("challenge").cat, R.flowCat("challenge").cp], ["room_payouts", "out"]);
  assert.deepEqual([R.flowCat("challenge_hold").cat, R.flowCat("challenge_hold").cp], ["room_payouts", "vault"]);
  assert.deepEqual([R.flowCat("mic challenge prizes").cat, R.flowCat("mic challenge prizes").cp], ["room_payouts", "out"], "Pepe's own debit before the prize holds");
});

test("Room Wars and the turf season: Pepe's vault / pad legs are Pepe-local (the Room Wars rule's side), never unmapped; derived whys take their flow's category", () => {
  for (const f of ["room wars", "room_wars", "room wars bounty", "room wars disband dust", "room wars (gang gone)", "room_war_slash", "room gang slice",
                   "turf tills (released)", "turf (gang gone)"]) {
    assert.deepEqual([R.flowCat(f).cat, R.flowCat(f).cp, R.flowCat(f).known], ["heists", "pepe", true], f);
    assert.equal(R.safeName(f), f, f + " may leave the server");
  }
  // a pad credit's cap excess is not a flow: Pepe tags every ":ovf" leg so, whoever credits the pad (econflows.js names it by its
  // group's own leg, or a lone one by its key family) - its name may still leave the server
  assert.deepEqual([R.flowCat("room vault overflow").known, R.safeName("room vault overflow")], [false, "room vault overflow"]);
  // "<f> returned": the payout's return is taken back from players; a refund shortfall is paid to them; a stash's refused leg is vault-side
  assert.deepEqual([R.flowCat("activity_rewards returned").cat, R.flowCat("activity_rewards returned").cp], ["chat_bonus", "in"]);
  assert.deepEqual([R.flowCat("room games: raffle returned").cat, R.flowCat("room games: raffle returned").cp], ["room_games", "in"]);
  assert.equal(R.safeName("room games: raffle returned"), "room games: raffle returned");
  assert.deepEqual([R.flowCat("say refund shortfall").cat, R.flowCat("say refund shortfall").cp], ["commands", "out"]);
  const st = R.flowCat("waterfall stakers (returned: stash 12 closed)");
  assert.deepEqual([st.cat, st.cp, st.known], ["treasury", "vault", true]);
  assert.equal(R.safeName("waterfall stakers (returned: stash 12 closed)"), "other", "a stash id never leaves");
  assert.deepEqual([R.flowCat("room payout returned").cat, R.flowCat("room payout returned").cp], ["room_payouts", "pepe"]);
  assert.equal(R.flowCat("xyz returned").known, false, "only a known flow's return");
  assert.equal(R.flowCat("convoy returned").cp, "p23", "a pattern flow keeps its pattern");
  assert.deepEqual([R.flowCat("launchpad_grant").cat, R.flowCat("launchpad_match").cp], ["policy", "vault"]);
});

test("FLOW_CAT inventory: every routing key, site flow and Pepe why maps to a category", () => {
  for (const f of [...ROUTE_FLOWS, ...SITE_FLOWS, ...PEPE_WHYS]) {
    const c = R.flowCat(f);
    assert.ok(c.known, `${f} is known`);
    assert.notEqual(c.cat, "other", `${f} has a category`);
  }
  assert.deepEqual(R.flowCat("xyz"), { cat: "other", cp: "unknown", known: false });
  assert.equal(R.flowCat("").known, false, "an untagged move is unmapped (econflows.js guesses it from its pool)");
  assert.equal(R.flowCat("fight_rake").cp, "pepe");
  assert.equal(R.flowCat("room payouts").cp, "p1");
  assert.equal(R.flowCat("turf").cp, "p23");
  assert.equal(R.flowCat("vaults").cat, "staking");
  assert.equal(R.flowCat("waterfall stakers").cat, "treasury");
  assert.equal(R.flowCat("fed-mint").cp, "mint");
  // a reversal keeps the counterparty of the move it undoes (the leg's sign is the direction)
  assert.deepEqual([R.flowCat("undo levelup (credit failed)").cat, R.flowCat("undo levelup (credit failed)").cp], ["rewards", "out"]);
  assert.equal(R.flowCat("blackjack-replay").cat, "ops");
});

test("Pepe's paid commands and their refunds, Pepe's escrow kinds, the Camfrog tables' House legs, the reversals", () => {
  for (const k of PAT_COST_KEYS) {
    const c = R.flowCat(k);
    // reconcile: a DJ shout-out is held in Pepe's escrow and KEPT at its settle (escrow kept: Pepe-local), then routed out of
    // Pepe-local (pepe_patter._shoutout_settle) - cp pepe; every other priced command is charged from the wallet and routed (in)
    const want = k === "shoutout" ? "pepe" : "in";
    assert.ok(c.known && ["commands", "heists"].includes(c.cat) && c.cp === want, `${k}: a paid command (${c.cat}/${c.cp})`);
    const w = R.walletClass(`${k}-refund`, 500, {});
    assert.deepEqual(w, { cat: c.cat, side: "vault" }, `${k}-refund: the refund of its charge`);
    assert.deepEqual(R.walletClass(`command-${k}`, -500, {}), { cat: "commands", side: "vault" }, `command-${k}`);
  }
  assert.deepEqual(R.walletClass("clipmic-refund", 500, {}), { cat: "commands", side: "vault" }, "the mic clip's refund");
  for (const [kind, cat] of Object.entries(ESCROW_KINDS)) {
    assert.equal(R.escrowCat(kind), cat, kind);
    assert.equal(R.escrowCat(kind + "77"), cat, kind + "77: a ref's letters");
    assert.equal(R.flowCat("escrow:" + kind).cat, cat, "escrow:" + kind);
  }
  // Pepe-run (Camfrog) tables: the won hand's House draw is paid to players; the routed losses / rake are the players' at the House
  assert.deepEqual([R.flowCat("blackjack_payout").cat, R.flowCat("blackjack_payout").cp], ["casino_tables", "out"]);
  // reconcile: the House-adjust rule is general (R.houseAdjustSide: the players' when a single pool leg of the source flow is), so
  // a routed charge's House leg counts like its pool legs - the Camfrog tables' losses / rake (keyfam) among them
  for (const f of ["blackjack_losses", "holdem_rake"]) {
    assert.deepEqual([R.flowCat(f).cat, R.flowCat(f).known, R.houseAdjustSide(f)], ["casino_tables", true, "players"], f);
  }
  for (const f of ["fight_rake", "dust", "turf spill", "shoutout", "cosmetics", "turf_buyins", "pepe", "showdown bullseye", "vault casino feed"]) {
    assert.equal(R.houseAdjustSide(f), "pepe", `${f}: Pepe-local <-> the House`);
  }
  // reversals: the inner flow's category and counterparty; the gangs' (no inner flow) and its gone-gang credit are Pepe-local
  const u = R.flowCat("undo activity_rewards (answer lost, caller gave up)");
  assert.deepEqual([u.cat, u.cp, u.known], ["chat_bonus", "out", true]);
  assert.deepEqual([R.flowCat("undo heist buy-ins (answer lost, caller gave up)").cat, R.flowCat("undo heist buy-ins (answer lost, caller gave up)").cp], ["heists", "in"]);
  assert.equal(R.flowCat("undo xyz (answer lost, caller gave up)").known, false, "only a known flow's reversal");
  for (const f of ["undo (the answer was lost and the caller gave up)", "undo (the answer was lost and the caller gave up) (gang gone)"]) {
    assert.deepEqual([R.flowCat(f).cat, R.flowCat(f).cp, R.flowCat(f).known], ["heists", "pepe", true], f);
  }
  assert.equal(R.safeName("undo xyz (answer lost, caller gave up)"), "other", "an unknown inner why never leaves");
});

test("a fine with its reason in the type is a fine (commands / charge / the Reserve or routed)", () => {
  const b = R.walletBase("fine: inaccessible account (to the Federal Reserve)");
  assert.deepEqual([b.cat, b.kind, b.cp], ["commands", "charge", "reserve|routed"]);
  assert.equal(R.walletClass("fine: inaccessible account (to the Federal Reserve)", -1000).side, "vault");
  assert.deepEqual([R.walletBase("fine").cat, R.walletBase("fine").kind], ["commands", "charge"], "the plain fine still matches");
  assert.equal(R.walletBase("fine:").cp, "unknown", "a reason is needed after the colon");
  assert.equal(R.walletBase("finesse").cp, "unknown", "no prefix match");
  assert.equal(R.walletBase("fine-refund").kind, "refund", "the fine refund keeps its own rule");
});

test("the retired paid-feature hold and refund are site spend, settled like a stage slot", () => {
  for (const t of ["stage feature hold (10 min max)", "stage feature hold (14 min max)", "stage feature refund (unfeatured)"]) {
    const b = R.walletBase(t);
    assert.deepEqual([b.cat, b.kind, b.cp], ["site_spend", "charge", "routed"], t);
    assert.equal(R.walletClass(t, -10000).side, "vault", t);
  }
  assert.equal(R.walletBase("stage slot hold (5 min max)").cat, "site_spend", "the slot hold still matches");
  assert.equal(R.walletBase("stage slot refund (3 of 5 min used)").cat, "site_spend", "the slot refund still matches");
  assert.equal(R.walletBase("stage feature hold").cp, "unknown", "no minutes, no match");
});
