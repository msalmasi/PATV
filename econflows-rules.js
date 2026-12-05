// econflows-rules.js — 1.99app econ flows: the PURE classification tables behind econflows.js (no database, no clock).
//
//   walletBase(type)            a wallet row's type (COALESCE(bonus_winners.type, transactions.type), history.js's join) -> the
//                               first matching rule of RULES (cat, kind, cp) - memoised per distinct type string
//   walletClass(type, points, ctx)   + the side (cp -> SIDE) and the overrides 1-8, in order -> {cat, side, band, label?}
//                               side: vault | within | mint | pepe | exclude | unknown; band (within only): p2p | escrow | stash
//   flowCat(flow)               a pool move's flow -> {cat, cp, known}: FLOW_CAT (exact) + FLOW_PATTERNS; cp says what a SINGLE
//                               leg's other side is (out = paid to players, in = taken from players, pepe, escrow, mint, vault,
//                               p1 / p23 = the room payout / gang rules, keyfam = the key family decides, claim = the claim table)
//   ESCROW_CAT[kind]            an escrow hold kind ("W", "BT", "DN", ...) -> cat
//   claimClass(row)             a website claim (reserve_claims row: flow, type, amount) -> how its settle legs count
//   safeName(name)              the flow-name whitelist: a name leaves the server only if it is a known flow / a jackpotflows name /
//                               "room games: <g>" / "<x> refunds" - anything else is "other" (ids never leave)
//   CATS, HOLDERS, CP_LABELS    the one category enum (shared by the wallet rules and FLOW_CAT) and the labels
//   REV                         bump it when a rule changes: cached days are recomputed through the same path
//
// The raw wallet type never leaves this module: callers get cat / side / band only. The rules are the port of the design's
// walletmap rules (about 150, first match wins); JS regexes use the u flag. Known Python -> JS differences, checked by
// test/econflows-rules.test.js: \w and \d are ASCII-only in JS (Unicode in Python) and `$` never matches before a final "\n".
"use strict";

const REV = 1;

// ── the category enum (wallet rules and FLOW_CAT share it) ──
const CATS = {
  casino_tables: "🃏 Casino tables", wheel: "🎡 Wheel", roulette: "🎯 Roulette", lotto: "🎟️ Lotto", markets: "🔮 Markets",
  loans: "🏦 Loans", heists: "💰 Heists, gangs & turf", pvp: "⚔️ Duels, brawls, wagers & bounties", room_games: "🎲 Room games",
  room_payouts: "💸 Room payouts", rewards: "🏆 Achievements, levels & welcome", chat_bonus: "💬 Chat & platform rewards",
  store_p2p: "🛍️ Store sales (official store + player trades)", site_spend: "🧱 Pad & site spend", tips_p2p: "🤝 Tips & gifts",
  donations_comps: "🎁 Donations & comps", staking_stash: "🔐 Stash deposits & withdrawals", commands: "🐸 Paid commands",
  account: "🗂️ Account housekeeping", likeness: "🪞 Likeness cuts", policy: "🏛️ Monetary policy", treasury: "🏦 Treasury payout",
  staking: "📈 Staking", ops: "🧪 Rehearsals & replays", other: "❓ Other",
};

// ── holders ──
// side: players | vault | outside; group: a holder made of many pools (members listed with members:1)
const HOLDERS = {
  wallets: { label: "👛 Players' wallets", side: "players" },
  stashes: { label: "🔐 Players' stashes", side: "players" },
  escrow: { label: "🔒 Escrow holds", side: "players" },
  auto_escrow: { label: "⏳ Auto-account escrow", side: "players" },
  reserve: { label: "🏛️ Federal Reserve", side: "vault" },
  house: { label: "🎰 House (casino bankroll)", side: "vault" },
  bank: { label: "🏦 Bank vault", side: "vault" },
  mm: { label: "📈 Market-maker vault", side: "vault" },
  vaultfloat: { label: "⏳ Staking float", side: "vault" },
  incentives: { label: "🎁 Incentive budget", side: "vault" },
  fortknox: { label: "🪙 Fort Knox", side: "vault" },
  heist: { label: "💰 Casino vault", side: "vault" },
  stakers: { label: "📈 Staking rewards pool", side: "vault" },
  burn: { label: "🔥 Burn reserve", side: "vault" },
  bingo: { label: "🔢 Bingo pot", side: "vault" },
  lotto: { label: "🎟️ Lotto pot", side: "vault" },
  likeness: { label: "🪞 Likeness cuts held 24 h", side: "vault" },
  chalhold: { label: "🎤 Mic-challenge prizes held", side: "vault" },
  rooms: { label: "🏠 Pad vaults", side: "vault", group: true },
  profiles: { label: "👤 Profile vaults", side: "vault", group: true, noMembers: true },
  gangs: { label: "🎩 Gang treasuries", side: "vault", group: true },
  markets: { label: "🔮 Market pots", side: "vault", group: true },
  mint: { label: "🖨️ Mint", side: "outside" },
  burn_out: { label: "🔥 Burned", side: "outside" },
  pepe: { label: "🐸 Pepe-local", side: "outside" },
  unknown: { label: "❓ Unknown", side: "outside" },
};
const PLAYER_SIDE = new Set(["wallets", "stashes", "escrow", "auto_escrow"]);
const POOL_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
/** A pools key -> its holder: room:user:* = profiles, room:* = rooms, gang:* = gangs, market:* = markets, "jackpot" = the House. */
function holderOfPool(key) {
  const k = String(key || "");
  if (k === "jackpot" || k === "house" || k === "casino") return "house";
  if (k.startsWith("room:user:")) return "profiles";
  if (k.startsWith("room:")) return "rooms";
  if (k.startsWith("gang:")) return "gangs";
  if (k.startsWith("market:")) return "markets";
  if (k === "burn") return "burn";
  return POOL_NAME_RE.test(k) ? k : "unknown";
}
const isGroup = (h) => !!(HOLDERS[h] && HOLDERS[h].group);
function holderLabel(h) {
  if (HOLDERS[h]) return HOLDERS[h].label;
  return `🏦 ${String(h).replace(/_/g, " ")} vault`;
}

// counterparty classes (a holder's rows: [cp, cpKey, cat, name, in, out, n])
const CP_LABELS = {
  players: "Players' wallets", stashes: "Stashes", escrow: "Escrow", vault: "Vaults", mint: "Mint", burn: "Burned",
  pepe: "Pepe-local", unknown: "Unknown", book: "Cutover / rollback",
};

// ── the wallet rules (the port; first match wins) ──
// [regex, cat, kind, cp]
const RULES = [
  // casino tables (site casino backend; House = jackpot_rakes cbj: / chm:)
  [/^blackjack (bet|autobet|double|split|insurance)$/u, "casino_tables", "stake", "house"],
  [/^blackjack payout( \(redirected\))?$/u, "casino_tables", "win", "house"],
  [/^blackjack refund \(.+\)$/u, "casino_tables", "refund", "house"],
  [/^holdem cash-out( \(redirected\))?$/u, "casino_tables", "win", "players"],
  [/^holdem buy-in$/u, "casino_tables", "stake", "players"],
  [/^holdem refund \(.+\)$/u, "casino_tables", "refund", "players"],
  // legacy Pepe-run tables
  [/^(blackjack wager|blackjack-bet|blackjack-autobet|blackjack-(double|split|insurance))$/u, "casino_tables", "stake", "house"],
  [/^(blackjack-payout|blackjack payout)$/u, "casino_tables", "win", "house"],
  [/^blackjack-restart-refund$/u, "casino_tables", "refund", "house"],
  [/^(holdem-buyin|holdem-cashout|holdem-restart-refund|Poker Buy-in)$/u, "casino_tables", "stake", "players"],
  [/^(tournament|sit & go) entry$/u, "casino_tables", "stake", "escrow"],
  [/^(tournament|sit & go) prize$/u, "casino_tables", "win", "escrow"],
  [/^(tournament|sit & go) refund$/u, "casino_tables", "escrow_refund", "escrow"],
  // wheel (House = jackpot_rakes rows joined to wheel_spins)
  [/^Wager: (Gold|Public) Spin$/u, "wheel", "stake", "house"],
  [/^(Reward: (Gold|Public) Spin|Jackpot Win( \(partial\))?|Jackpot Near Miss)$/u, "wheel", "win", "house"],
  [/^wheel prize shortfall$/u, "wheel", "win", "reserve"],
  [/^purchase of \+?100 Daily Gold Spins/u, "wheel", "charge", "house"],
  // roulette (House = crl:)
  [/^roulette bet$/u, "roulette", "stake", "house"],
  [/^roulette payout$/u, "roulette", "win", "house"],
  [/^roulette refund( \(.+\))?$/u, "roulette", "refund", "house"],
  // lotto (House = lotto:T<d>, pot = lotto_pot)
  [/^lotto-tickets$/u, "lotto", "stake", "house+lotto_pot"],
  [/^lotto-jackpot$/u, "lotto", "win", "lotto_pot"],
  [/^lotto-\d(pb)?$/u, "lotto", "win", "house"],
  [/^lotto-.*refund$/u, "lotto", "refund", "house+lotto_pot"],
  // markets
  [/^market-(stake|buy)$/u, "markets", "stake", "market_pot"],
  [/^market-(win|sell)( \(re-settled\))?$/u, "markets", "win", "market_pot"],
  [/^market-resettle-(clawback|undo)$/u, "markets", "transfer", "market_pot"],
  [/^market-(.+-)?refund$/u, "markets", "escrow_refund", "escrow"],
  // loans
  [/^reserve-loan$/u, "loans", "transfer", "bank"],
  [/^loan-repayment$/u, "loans", "transfer", "bank|players"],
  [/^loan-(principal|received)$/u, "loans", "transfer", "players"],
  [/^loan-.*refund$/u, "loans", "escrow_refund", "escrow"],
  // heists, turf, gangs, heist market
  [/^heist-buyin$/u, "heists", "stake", "casino_vault|fortknox"],
  [/^heist-gear$/u, "heists", "charge", "routed"],
  [/^(heist-(vault|bail|lawyer|escape|convoy|round|win)|store-score)$/u, "heists", "win", "casino_vault|fortknox"],
  [/^heist-refund$/u, "heists", "refund", "casino_vault|fortknox"],
  [/^(sheet-regen|avatar-regen)$/u, "heists", "charge", "routed"],
  [/^turf-(claim|invade)$/u, "heists", "stake", "pepe_pot"],
  [/^turf-(claim-refund|invade-refund|invade-loot|bounty|wages)$/u, "heists", "win", "pepe_pot"],
  [/^gang-(create)$/u, "heists", "charge", "routed"],
  [/^gang-(deposit|withdraw|disband)$/u, "heists", "transfer", "gang_treasury"],
  [/^heist-market-(buy|sale|refund)$/u, "store_p2p", "transfer", "players"],
  [/^heist-pawn$/u, "heists", "win", "house_pool"],
  [/^(room-raid-buyin|convoy-hijack-buyin)$/u, "heists", "stake", "room_vault"],
  [/^(room-raid-refund|room-war-.*refund|convoy-hijack-(refund|buyin-back))$/u, "heists", "escrow_refund", "escrow"],
  [/^(room-wars(-disband)?|rw-rehearsal(-return)?)$/u, "heists", "win", "gang_treasury"],
  [/^(room-war-bounty|convoy-hijack)$/u, "heists", "win", "room_vault|gang_treasury"],
  [/^(challenge|wager|pvp)-.*refund$/u, "pvp", "escrow_refund", "escrow"],
  [/^cosmetic-(recovery-)?refund$/u, "store_p2p", "escrow_refund", "escrow"],
  [/^bounty-refund-reversal$/u, "pvp", "stake", "escrow"],
  // PvP: arena / duels / brawls / wagers / bounties / showdown / mic challenges
  [/^(Duel wager|brawl-stake|wager-stake|challenge-stake|challenge-entry)$/u, "pvp", "stake", "escrow"],
  [/^(Duel winnings|brawl-win|wager-win|challenge-pot)$/u, "pvp", "win", "escrow"],
  [/^(Duel refund|brawl-refund)$/u, "pvp", "escrow_refund", "escrow"],
  [/^(arena-buyin|showdown-buyin)$/u, "pvp", "stake", "pepe_pot"],
  [/^(arena-win|showdown-win|showdown-bullseye)$/u, "pvp", "win", "pepe_pot"],
  [/^(arena-refund|showdown-refund)$/u, "pvp", "refund", "pepe_pot"],
  [/^bounty-(post|add)$/u, "pvp", "stake", "escrow"],
  [/^bounty-win$/u, "pvp", "win", "escrow"],
  [/^bounty-.*refund(-reversal)?$/u, "pvp", "escrow_refund", "escrow"],
  // room games
  [/^bingo-(cards|false-call)$/u, "room_games", "stake", "escrow"],
  [/^bingo-(line|blackout)$/u, "room_games", "win", "escrow"],
  [/^bingo-rollover$/u, "room_games", "win", "bingo_pool"],
  [/^bingo-.*refund$/u, "room_games", "escrow_refund", "escrow"],
  [/^(camfrog-raffle|mic-hourly|pictionary-win|camfrog-trivia|moan-bonus|trivia-payout)$/u, "room_games", "reward", "room_vault|incentives"],
  [/^(trivia-buyin|trivia-refund)$/u, "room_games", "stake", "pepe_pot"],
  // room payouts / pads paying people
  [/^💸 room payout \(.+\) p\/.+/u, "room_payouts", "reward", "room_vault"],
  [/^🎤 mic challenge prize p\/.+/u, "room_payouts", "reward", "room_vault"],
  [/^🚀 Pad welcome: p\/.+/u, "room_payouts", "reward", "incentives"],
  [/^pad owner royalties( \(final\))?: .+/u, "room_payouts", "reward", "incentives"],
  // achievements / level-ups / milestones / welcome
  [/^Achievement: .+/u, "rewards", "reward", "incentives"],
  [/^Level-up reward \(Lv \d+\)$/u, "rewards", "reward", "incentives"],
  [/^Level \d+ milestone$/u, "rewards", "reward", "incentives"],
  [/^level-up-bonus$/u, "rewards", "reward", "incentives"],
  [/^Welcome PAT$/u, "rewards", "reward", "incentives"],
  [/^(twitch connect|discord connect|connect bonus.*)$/u, "rewards", "reward", "incentives"],
  // chat bonus (incentive faucets)
  [/^(activity-reward|beg)$/u, "chat_bonus", "reward", "incentives"],
  [/^(discord|twitch)-.+$/u, "chat_bonus", "reward", "incentives"],
  [/^Claimed: PAT earned in chat$/u, "chat_bonus", "reward", "auto_escrow"],
  // store / P2P sales
  [/^store sale: .+/u, "store_p2p", "transfer", "store_owner"],
  [/^store refund: .+/u, "store_p2p", "transfer", "store_owner"],
  [/^shop (purchase|sale): .+/u, "store_p2p", "transfer", "players"],
  [/^shop refund: .+/u, "store_p2p", "refund", "store_owner|players"],
  [/^purchase of 📼 Play from Plex: .+/u, "site_spend", "charge", "fortknox+room_vault"],
  [/^purchase of .+/u, "store_p2p", "transfer", "store_owner"],
  [/^cosmetic-(sale)$/u, "store_p2p", "transfer", "players"],
  [/^cosmetic-(?!refund|recovery).+$/u, "store_p2p", "transfer", "escrow"],
  [/^creator (earnings|refund|clawback)$/u, "store_p2p", "transfer", "players"],
  [/^(raffle tickets R\d+|raffle prize( item)?|raffle ticket sales|store sale \(raffle prize\))$/u, "store_p2p", "transfer", "escrow"],
  [/^(raffle refund R\d+|raffle prize back R\d+)$/u, "store_p2p", "escrow_refund", "escrow"],
  // tips / gifts (P2P)
  [/^tip (sent|received)$/u, "tips_p2p", "transfer", "players"],
  [/^gift (sent|accepted)$/u, "tips_p2p", "transfer", "escrow"],
  [/^gift returned$/u, "tips_p2p", "escrow_refund", "escrow"],
  // donations / comps / grants
  [/^donation$/u, "donations_comps", "mint|transfer", "mint(card)|vault(!donate)"],
  [/^donation-crypto$/u, "donations_comps", "mint", "mint"],
  [/^donation-(reversal|restored)$/u, "donations_comps", "transfer", "reserve"],
  [/^donation-refund$/u, "donations_comps", "escrow_refund", "escrow"],
  [/^jackpot-donation$/u, "donations_comps", "transfer", "house"],
  [/^staff transfer$/u, "donations_comps", "transfer", "incentives"],
  [/^reserve-grant$/u, "donations_comps", "transfer", "reserve"],
  [/^redemption \(.+\)$/u, "donations_comps", "reward", "incentives"],
  // the design's shared enum: likeness payouts are "likeness" on both sides (the walletmap had donations_comps)
  [/^🪞 likeness royalties \(.+\)$/u, "likeness", "reward", "likeness"],
  [/^voice-royalty/u, "likeness", "reward", "likeness"],
  // staking / stashes
  [/^stash-(deposit|withdraw|closed-credit)$/u, "staking_stash", "transfer", "stash"],
  [/^stash-(deposit|recovery)-refund$/u, "staking_stash", "escrow_refund", "escrow"],
  [/^pad vault deposit$/u, "site_spend", "transfer", "room_vault"],
  [/^roomvault-refund$/u, "site_spend", "escrow_refund", "escrow"],
  // commands / charges
  [/^command-.+-refund$/u, "commands", "refund", "routed"],
  [/^command-.+$/u, "commands", "charge", "routed"],
  [/^voice-unlock-.+$/u, "commands", "charge", "routed"],
  [/^voice-refund-.+$/u, "commands", "refund", "routed"],
  [/^voice-.+$/u, "commands", "charge", "routed"],
  [/^(sponsor|autoclip|music-queue|dj-shoutout)$/u, "commands", "charge", "routed"],
  [/^soundboard .+$/u, "commands", "charge", "routed"],
  // frida-bot _refund_pat writes "<command>-refund" for any DEFAULT_PAT_COSTS key (the mic clip, !epstein, the jukebox, a sponsor,
  // a DJ shout-out too); the heist / gang ones are heists, as their charges are
  [/^(ask|roast|look|imagine|chart|video|clip|snap|topic|remind|relay|say|music|web|camsurcharge|micsurcharge|autoclip|soundboard|music-queue|clipmic|epstein|queue|sponsor|shoutout)-refund(-stagetest)?$/u, "commands", "refund", "routed"],
  [/^(sheetregen|avatarregen|gangcreate)-refund(-stagetest)?$/u, "heists", "refund", "routed"],
  [/^dj-shoutout-.*refund$/u, "commands", "escrow_refund", "escrow"],
  [/^(fine|modfine|automod-fine|exploit|clawback)$/u, "commands", "charge", "reserve|routed"],
  [/^(fine|modfine|automod-fine)-refund$/u, "commands", "refund", "reserve|routed"],
  // pad & site spend
  [/^🚀 boost p\/.+/u, "site_spend", "charge", "routed"],
  [/^(🎨 pad cosmetic|🎁 pad cosmetic gift): .+/u, "site_spend", "charge", "routed"],
  [/^🧱 new pad p\/.+/u, "site_spend", "charge", "fortknox|reserve"],
  [/^stage slot (hold \(\d+ min max\)|refund \(.+\))$/u, "site_spend", "charge", "routed"],
  [/^📣 homepage banner (hold|refund): .+/u, "site_spend", "charge", "routed"],
  [/^feed (post|crosspost) \S+( refund \(not posted\))?$/u, "site_spend", "charge", "reserve"],
  [/^💬 chat quote$/u, "site_spend", "charge", "routed"],
  [/^🧸 sticker pack( gift)?: .+/u, "site_spend", "charge", "routed"],
  [/^🔊 soundboard: .+/u, "site_spend", "charge", "routed"],
  [/^🗣️ voice unlock: .+/u, "site_spend", "charge", "routed"],
  [/^\S+ .+ (contribution|buy|gift|renewal): .+/u, "site_spend", "charge", "routed"],
  // account housekeeping
  [/^account-deleted$/u, "account", "transfer", "reserve"],
  [/^(account merge|camfrog-merge|balance-zeroed)$/u, "account", "transfer", "players"],
  [/^stale-reclaim$/u, "account", "transfer", "reserve"],
  [/^stale-restore$/u, "account", "transfer", "reserve"],
  [/^ledger-correction$/u, "account", "transfer", "none"],
  // replays / rehearsals / stage tests (override 8 makes these "ops" whatever rule matched first)
  [/^.+-(replay|rehearsal|stagetest)$/u, "ops", "transfer", "pool(flow)"],
  [/^Refund$/u, "commands", "refund", "routed"],
  [/^🗣️ voice deleted by its owner - half your unlock back \(.+\)$/u, "site_spend", "refund", "reserve"],
  [/^bot account cleanup$/u, "account", "transfer", "reserve"],
  [/^creator (subscription|unlock)$/u, "store_p2p", "transfer", "escrow"],
  [/^[\w-]+-(cancel|expired|declined|void|late|deadline|recovery|settle|restart|error|entry|orphan)-refund$/u, "other", "escrow_refund", "escrow"],
  [/^[\s\S]*$/u, "other", "unclassified", "unknown"],
];

// cp -> side (the design's table)
const SIDE = {
  house: "vault", reserve: "vault", bank: "vault", lotto_pot: "vault", "house+lotto_pot": "vault", market_pot: "vault",
  "casino_vault|fortknox": "vault", routed: "vault", gang_treasury: "vault", room_vault: "vault", "room_vault|incentives": "vault",
  "room_vault|gang_treasury": "vault", incentives: "vault", likeness: "vault", bingo_pool: "vault", "fortknox+room_vault": "vault",
  house_pool: "vault", "reserve|routed": "vault", "fortknox|reserve": "vault", "bank|players": "vault", "pool(flow)": "vault",
  players: "within", escrow: "within", stash: "within", store_owner: "within", "store_owner|players": "within", auto_escrow: "within",
  pepe_pot: "pepe", mint: "mint", "mint(card)": "mint", "mint(card)|vault(!donate)": "donation", none: "exclude", unknown: "unknown",
};
const BAND = { players: "p2p", store_owner: "p2p", "store_owner|players": "p2p", escrow: "escrow", auto_escrow: "escrow", stash: "stash" };

const baseMemo = new Map();
/** -> {cat, kind, cp, i} for a type string: the first rule that matches. Memoised (the cache is capped). */
function walletBase(type) {
  const t = String(type == null ? "" : type);
  let b = baseMemo.get(t);
  if (b) return b;
  for (let i = 0; i < RULES.length; i++) {
    if (RULES[i][0].test(t)) { b = { cat: RULES[i][1], kind: RULES[i][2], cp: RULES[i][3], i }; break; }
  }
  if (baseMemo.size > 20000) baseMemo.clear();
  baseMemo.set(t, b);
  return b;
}

const RW_RE = /^(room-wars(-disband)?|room-war-bounty|convoy-hijack|rw-rehearsal(-return)?)$/u;
const TURF_RE = /^turf[-_ ].*/u;
const OPS_RE = /^.+-(replay|rehearsal|stagetest)$/u;
// the pads' room payouts (rule P-1's players' share). Not "🎤 mic challenge prize": a prize is paid out of its own hold
// ("chalhold", E-8: fund:chalpay:<ref>, flow "challenge") or, before E-8, by Pepe's own debit of the pad (flow "mic challenge
// prizes") - never out of a "room payouts" move, so counting it here paid it twice
const ROOM_PAYOUT_RE = /^💸 room payout \(.+\) p\/.+/u;

/**
 * A wallet row -> {cat, side, band, label?}. ctx: {link: "escrow"|"stash"|null (override 1: the row is an escrow hold's /
 * settle's / refund's or a stash move's wallet row), bonus: true when a bonus_winners row named it}. Overrides, in order:
 *   1. a linked row is within (its band), whatever the type; a rule whose cp is escrow: an UNLINKED debit, or a credit with a
 *      bonus_winners row, is Pepe charging / paying from his own pots -> pepe
 *   2. donation: a credit is a card-donation mint; a debit a !donate hold (within)
 *   3. heist-convoy -> pepe (the convoy pays out of its own cargo)
 *   4. trivia-payout -> pepe (camfrog-trivia stays vault)
 *   5. Room Wars (bonds, cargo) -> pepe
 *   6. turf* -> pepe
 *   7. "bonus win" with no sub-type -> other / unknown, "chat credit (no sub-type)"
 *   8. *-replay / *-rehearsal / *-stagetest -> ops / vault
 */
function walletClass(type, points, ctx = {}) {
  const t = String(type == null ? "" : type);
  const amt = Number(points) || 0;
  const b = walletBase(t);
  const cat = b.cat;
  if (ctx.link) return { cat, side: "within", band: ctx.link === "stash" ? "stash" : "escrow" };
  if (b.cp === "escrow" && (amt < 0 || ctx.bonus)) return { cat, side: "pepe" };
  if (t === "donation") return amt > 0 ? { cat, side: "mint" } : { cat, side: "within", band: "escrow" };
  if (t === "heist-convoy" || t === "trivia-payout" || RW_RE.test(t) || TURF_RE.test(t)) return { cat, side: "pepe" };
  if (t === "bonus win" && !ctx.bonus) return { cat: "other", side: "unknown", label: "chat credit (no sub-type)" };
  if (OPS_RE.test(t)) return { cat: "ops", side: "vault" };
  const side = SIDE[b.cp] || "unknown";
  if (side === "within") return { cat, side, band: BAND[b.cp] || "p2p" };
  return { cat, side };
}
/** Is this wallet type a room payout the pads paid (rule P-1's players' share)? */
const isRoomPayoutType = (t) => ROOM_PAYOUT_RE.test(String(t || ""));

// ── escrow kinds ──
// the site's (escrow/ledger.js kindOf: a ref's letters) and Pepe's holds (pepe_*: RV<n> a pad-vault deposit - the pad page's
// "Donate to this pad's vault" too, AC<n> a mic challenge's head-to-head stakes, DJS a DJ shout-out, RW<n> a Room Wars raid's
// buy-ins (RH<n> a convoy hijack's), CS<n> a cosmetic, T<draw> lotto tickets, PV<id> a stash deposit)
const ESCROW_CAT = {
  W: "pvp", X: "pvp", BT: "pvp", CH: "pvp", PVP: "pvp", AC: "pvp", B: "room_games", DN: "donations_comps", RH: "heists", RW: "heists",
  M: "markets", L: "loans", TNY: "casino_tables", VGF: "tips_p2p", CRS: "store_p2p", CRP: "store_p2p", CRT: "store_p2p", CRM: "store_p2p",
  RFT: "store_p2p", RFP: "store_p2p", RFI: "store_p2p", CS: "store_p2p", RV: "site_spend", DJS: "commands", T: "lotto", PV: "staking_stash",
};
const kindOfRef = (ref) => ((/^[A-Za-z]+/.exec(String(ref || "")) || [""])[0].toUpperCase() || "?").slice(0, 8);
const escrowCat = (kindOrRef) => ESCROW_CAT[kindOfRef(kindOrRef)] || "other";

// ── FLOW_CAT: a pool move's flow -> [cat, cp of a single leg] ──
const FLOW_CAT = {};
const def = (cat, cp, ...names) => { for (const f of names) FLOW_CAT[f] = [cat, cp]; };
def("rewards", "out", "achievements", "levelup", "new_account", "connect_bonus", "room_owner", "redeem_codes");
def("chat_bonus", "out", "platform_rewards", "beg", "activity_rewards");
def("heists", "out", "store_heist", "heist loot");
def("heists", "in", "heist buy-ins", "heist_gear", "sheetregen", "avatarregen", "gang_create", "gangcreate", "turf_buyins");
def("room_payouts", "p1", "room payouts");
// mic challenge prizes: E-8's hold (room:<id> -> "chalhold" and back) and its payment (fund:chalpay:<ref>); before E-8 Pepe's own
// debit of the pad (pepe_roomvault TAG_CHAL); a pad's launchpad welcome (an incentive claim, the wallet's "🚀 Pad welcome")
def("room_payouts", "out", "challenge", "mic challenge prizes", "launchpad_welcome");
def("room_payouts", "vault", "challenge_hold");
def("room_games", "out", "raffle", "mic_hourly", "pictionary", "trivia");
def("commands", "in", "say", "ask", "imagine", "chart", "camsurcharge", "micsurcharge", "roast", "clip", "snap", "look", "video",
    "topic", "remind", "relay", "web", "music", "queue", "music_queue", "shoutout", "dj_shoutout", "sponsor", "autoclip",
    "soundboard", "soundboard_room", "voice", "voice_unlock", "cosmetics", "clipmic", "epstein");
def("commands", "out", "voice_refund");
def("commands", "in", "fine_admin", "fine_mod", "fine_automod", "fine_pad");
// + the pad claim flows (boosts.routeInTx kinds: "room:<kind>:<room>" / "fortknox:<kind>" claims - boosts.KIND_FLOW), premium's
// routing rows (premium.bookRoute: tiers, stickers, quotes, soundboards), a new pad's fee (padcreate.js), feed posts (feedstore.js)
def("site_spend", "in", "library_play", "boost", "banner", "premium", "sticker", "stage", "feed", "slot_fee", "pad_cosmetic", "challenge_fee",
    "stage_slot", "pad_cosmetics", "prime_time", "prime_plus", "season_pass", "stickers", "quotes", "soundboard_pack", "soundboard_legend",
    "pad_create", "feed_post");
// the shop's fee on a player sale (shop.js) and its refund; a creator subscription's platform cut (creators.js: out of the escrow)
def("store_p2p", "in", "shop_fee");
def("store_p2p", "out", "shop_fee_refund");
def("store_p2p", "escrow", "creators");
def("casino_tables", "keyfam", "blackjack_losses", "holdem_rake");
// the incentive budget's casino tournament prizes (casino/mttbudget.js: spend "incentives:casino_mtt"); a Pepe-run (Camfrog) blackjack
// win's profit drawn from the House (frida-bot _bj_settle -> _mo_house_debit(draw, "blackjack_payout"): a jackpot-adjust source)
def("casino_tables", "out", "casino_mtt", "blackjack_payout");
// A Pepe-run table's routed losses / rake (frida-bot _bj_settle / the hold'em rake -> _route_pat): Pepe took them from the players'
// wallets (the wallet rules book those rounds' blackjack-bet / -payout on the House side, holdem-buyin / -cashout within players), so
// the House leg of the route - Pepe's jackpot-adjust with that source - is the players' too, like the pad's leg (keyfam -> players).
// Only these: another keyfam flow's House leg can follow PAT that was already Pepe-local (bingo_house after a kept escrow)
const PEPE_TABLE_FLOWS = new Set(["blackjack_losses", "holdem_rake"]);
def("lotto", "keyfam", "lotto_tickets");
def("room_games", "keyfam", "bingo_house");
def("pvp", "keyfam", "wager_fee", "bounty_fee");
def("markets", "keyfam", "market_fee");
def("store_p2p", "keyfam", "heist_market_fee", "raffle_fee");
def("wheel", "keyfam", "wheel");
def("pvp", "pepe", "fight_rake", "dust");
def("markets", "keyfam", "market_resolve", "market_seed", "market_buy", "market_sell", "market_resettle");
def("loans", "keyfam", "reserve_loan", "reserve_loan_repay", "loan_interest");
def("loans", "vault", "bank_insurance");
def("account", "in", "account_deleted", "stale_reclaim", "bot_cleanup");
def("account", "out", "stale_restore");
def("donations_comps", "out", "!reserve pay", "staff_grant");
def("wheel", "out", "wheel_shortfall");
def("heists", "keyfam", "gang_withdraw_cut");
def("heists", "in", "gang_deposit");
def("heists", "out", "gang_disband");
def("heists", "p23", "turf", "turf_tick", "room_upkeep", "turf spill", "convoy", "turf_upgrades", "turf_upkeep", "turf_fortify",
    "turf_income", "turf_season", "room_owner_hold");
// Room Wars' own vault / pad legs (pepe_roomwars._rw_tx_run: a leg's flow, else "room wars"; a pad credit's journal flow is
// "room_wars") and the turf season's releases (pepe_turfseason): Pepe's bonds, cargo, tills and stakes moving to or from a vault -
// Pepe-local, as rule P-3 counts the gang side (gc-rw / gd-rw) and override 5 the wallet side. A pad credit's cap excess is not a
// flow: pepe_roomvault._rv_credit tags EVERY ":ovf" leg "room vault overflow" (Fort Knox), whoever credits the pad - Room Wars, a
// routed charge's pad share (whose leg travels under the route's flow), a pad top-up (paired with its ":out" half), the pools replay's
// "room_credit", the staging recipe rehearsal - so econflows.js names its group by the credit's own leg, and a lone one (the pad was
// full) by its key family: Room Wars' ("rv-<tx>:<i>:ovf") is Pepe-local, any other is counted unmapped
def("heists", "pepe", "room wars", "room_wars", "room wars bounty", "room wars police raid", "room wars disband dust", "room wars (gang gone)",
    "room wars disband (member unreachable)", "room_war_slash", "room_neglect_slash", "room gang slice",
    "turf tills (released)", "turf convoy cargo (released)", "turf stake (no holder left)", "turf stake (member unreachable)",
    "turf season pot (no next season)", "gang disband (member unreachable)", "gang withdrawal (member unreachable)");
// pepe_gangstore's reversal of a treasury move whose answer was lost and whose caller gave up (it carries no flow: Pepe-local, P-3's
// default for a gang move), and the same why on a gone gang's credit ("<why> (gang gone)")
def("heists", "pepe", "undo (the answer was lost and the caller gave up)", "undo (the answer was lost and the caller gave up) (gang gone)");
// a recipe slice the payee never got goes back to its pad (pepe_recipe: Pepe-local -> the pad, after rule P-1 paid it out)
def("room_payouts", "pepe", "room payout returned");
// the incentive budget funding a pad's launchpad (policy/budget.js SPEND_FLOWS; Pepe's legacy transfer whys)
def("policy", "vault", "launchpad_grant", "launchpad_match", "launchpad grant", "launchpad match", "room vault follows its pad");
// staging rehearsals and replays (never on prod): Room Wars' rehearsal goes Reserve -> Pepe -> a gang
def("ops", "pepe", "room wars rehearsal (staging)");
def("ops", "vault", "activity pool rehearsal (staging)", "recipe rehearsal (staging)", "rehearsal: staging's float for prod's queued stakes",
    "staging test house profit", "replay house profit");
def("chat_bonus", "escrow", "auto_escrow_expired");
def("policy", "vault", "incentive guarantee", "fortknox overflow", "casino overflow", "floor top-up", "activity top-up pool",
    "reserve fund", "fortknox migration", "vault econ seed", "vault fed loan", "vault fed loans", "room vault migration",
    "pad vault transfer", "house_adjust");
def("treasury", "vault", "waterfall stakers", "waterfall fed", "waterfall incentives", "vault fed loan repaid");
// A1: Pepe's own protocol dividend and Reserve top-up of a vault (pepe_vaults DIVIDEND_TAG / RESERVE_TOPUP_TAG) are the Treasury's,
// as the capital "vaults" moves with those whys are - never policy (the "vault <x>" pattern below)
def("treasury", "vault", "vault protocol dividend", "vault top-up");
def("staking", "vault", "vaults");
def("policy", "mint", "fed-mint", "automint", "admin-mint", "mint: lotto jackpot carry-over", "reserve auto-top-up");
def("likeness", "claim", "lkpay:release", "lkpay:return", "lkret", "likeness_legacy");
def("ops", "book", "cutover", "rollback", "policy_rehearsal", "import", "gangs-cutover", "capital-cutover");

const FLOW_PATTERNS = [
  [/^room games: [a-z_]{1,24}$/u, "room_games", "out"],
  [/^room payout: [a-z_ ]{1,24}$/u, "room_payouts", "p1"],
  [/^[a-z_ ]{1,24} refunds$/u, "commands", "out"],
  [/^escrow:[A-Z]{1,8}$/u, "escrow", "escrow"],
  [/^vault [a-z -]{1,40}$/u, "policy", "vault"],              // "vault casino top-up" too (pepe_vaults CASINO_TOPUP_TAG)
  [/^lk(pay|hold):[a-z_]{1,40}$/u, "likeness", "claim"],
  [/^(turf spill|convoy)( .{1,40})?$/u, "heists", "p23"],
  [/^[a-z_ ]{1,30} \(gang gone\)$/u, "heists", "pepe"],     // pepe_gangstore: a credit for a gang that's gone -> the game vault
  [/^heist loot( .{1,40})?$/u, "heists", "out"],
  [/^heist buy-ins?( .{1,40})?$/u, "heists", "in"],
  [/^reserve auto-top-up( .{1,40})?$/u, "policy", "mint"],
  [/^.+-(replay|rehearsal|stagetest)$/u, "ops", "vault"],
];
// a reversal of a move: Pepe's pools outbox "undo <why> (answer lost, caller gave up)" (pepe_poolstore: a debit whose answer was lost
// and whose caller gave up landed after all - its legs reversed under "<key>:undo"), and the site's "undo <f> (credit failed)" (a why
// only, today: policy/budget.js books flow <f> under claim:<id>:undo). It has the counterparty of the move it undoes - the leg's sign
// carries the direction (a payout's undo is taken back from the players) - so its category and cp are the inner flow's
const UNDO_RES = [/^undo (.+) \(credit failed\)$/u, /^undo (.+) \(answer lost, caller gave up\)$/u];
// Pepe's whys built on a known flow -> that flow's category: "<f> returned" (a payout that never reached its payee goes back to
// the vault it came from: pepe_routes._unfund, pepe_monetary's failed activity rewards, the recipe's unused room-games prizes -
// the move that paid it counted it as paid to players, so the return is taken back from them), "<f> refund shortfall" (the Fed
// covers a routed refund the vaults already spent: paid to the player) and "<f> (returned: stash <id> ...)" (a Treasury /
// correction leg a stash never took, back to its vault - vault-side, like the leg it undoes)
const DERIVED = [
  [/^(.{1,60}) returned$/u, (o) => (o.cp === "out" ? "in" : o.cp === "in" ? "out" : null)],
  [/^(.{1,60}) refund shortfall$/u, () => "out"],
  [/^(.{1,60}) \(returned: stash [^()]{1,40}\)$/u, () => "vault"],
];
/** A claim's flow -> the flow FLOW_CAT knows: "incentives:<f>" / "fortknox:<f>" / "room:<f>:<room>" -> f. */
function baseFlow(flow) {
  const f = String(flow == null ? "" : flow);
  let m = /^(incentives|fortknox):(.+)$/u.exec(f);
  if (m) return m[2];
  m = /^room:([^:]+):.+$/u.exec(f);
  if (m) return m[1];
  return f;
}
const fcMemo = new Map();
/** -> {cat, cp, known}. An unknown flow is {cat: "other", cp: "unknown", known: false} (counted in recon.unmapped_flows). */
function flowCat(flow) {
  const f = String(flow == null ? "" : flow);
  let r = fcMemo.get(f);
  if (r) return r;
  if (FLOW_CAT[f]) r = { cat: FLOW_CAT[f][0], cp: FLOW_CAT[f][1], known: true };
  if (!r) {
    const m = /^escrow:([A-Za-z]{1,8})$/u.exec(f);
    if (m) r = { cat: escrowCat(m[1]), cp: "escrow", known: true };
  }
  for (const re of UNDO_RES) {
    if (r) break;
    const u = re.exec(f);
    if (u) { const o = flowCat(u[1]); r = { cat: o.cat, cp: o.cp, known: o.known }; }
  }
  if (!r) {
    for (const [re, cpOf] of DERIVED) {
      const m = re.exec(f);
      if (!m) continue;
      const o = flowCat(m[1]);
      const cp = o.known ? cpOf(o) : null;
      if (cp) { r = { cat: o.cat, cp, known: true }; break; }
    }
  }
  if (!r) for (const [re, cat, cp] of FLOW_PATTERNS) if (re.test(f)) { r = { cat, cp, known: true }; break; }
  if (!r) {
    const b = baseFlow(f);
    if (b !== f) { const o = flowCat(b); r = { cat: o.cat, cp: o.cp, known: o.known }; }
  }
  if (!r) r = { cat: "other", cp: "unknown", known: false };
  if (fcMemo.size > 5000) fcMemo.clear();
  fcMemo.set(f, r);
  return r;
}

// ── website claims (reserve_claims) ──
/**
 * How a claim's settle legs count. -> {cls, cat, flow} where cls:
 *   players     the pool paid (amount > 0) or collected (< 0) a player's PAT: incentives:<f>, fortknox:<f>, plain <f> (the Reserve),
 *               room:<f>:<room> (settled as rv-rvc-<id>:in / :ovf), lkhold:<f>, lkpay:release, likeness_legacy, creators (escrow)
 *   lkreturn    lkpay:return and its sibling deposits lkret / fortknox:lkret / room:lkret:<id>: the likeness pool -> the legs (vault)
 *   house       house_adjust, flash:<...>, a "wheel jackpot reseed": the Reserve <-> the House (vault)
 *   mint        mint:% (the wallet "donation" row is the mint; a settle leg, if any, is booked as a mint too)
 * `player` (bool): a players claim counts in the site's in-flight F_claims while it is unsettled.
 */
function claimClass(row) {
  const flow = String((row && row.flow) || "");
  const type = String((row && row.type) || "");
  if (/^mint:/u.test(flow)) return { cls: "mint", cat: "donations_comps", flow, player: false, known: true };
  if (flow === "house_adjust" || /^flash:/u.test(flow) || type === "wheel jackpot reseed") {
    return { cls: "house", cat: flow === "house_adjust" || /^flash:/u.test(flow) ? "policy" : "wheel", flow, player: false, known: true };
  }
  if (flow === "lkpay:return" || flow === "lkret" || flow === "fortknox:lkret" || /^room:lkret:/u.test(flow)) {
    return { cls: "lkreturn", cat: "likeness", flow, player: false, known: true };
  }
  if (/^lkhold:/u.test(flow) || flow === "lkpay:release" || flow === "likeness_legacy") return { cls: "players", cat: "likeness", flow, player: true, known: true };
  // a creator subscription's cut leaves the escrow, whichever vault it goes to ("creators" / "fortknox:creators" / "room:creators:<id>")
  if (baseFlow(flow) === "creators") return { cls: "escrow", cat: "store_p2p", flow, player: true, known: true };
  const fc = flowCat(baseFlow(flow));
  return { cls: "players", cat: fc.cat, flow, player: true, known: fc.known };
}
/** The pool a lkret sibling credits: lkret -> reserve, fortknox:lkret -> fortknox, room:lkret:<id> -> room:<id>. */
function lkretPool(flow) {
  const f = String(flow || "");
  if (f === "lkret") return "reserve";
  if (f === "fortknox:lkret") return "fortknox";
  const m = /^room:lkret:(.+)$/u.exec(f);
  return m ? "room:" + m[1] : null;
}

// ── names: what may leave the server ──
const JF_NAMES = new Set(["wheel spins", "wheel reseeds", "wheel prizes", "wheel refunds", "web blackjack", "web blackjack / rewards",
  "casino tables", "roulette", "lotto (tickets / fixed prizes)", "store boosts", "admin (website)", "vault deposits", "vault withdrawals",
  "vault rebalances", "vault: vault deposit refund", "vault: vault move", "lotto pot", "lotto jackpot", "escrow holds", "escrow refunds",
  "escrow payouts", "escrow fees", "escrow kept", "escrow imports", "escrow returned", "stash deposits", "stash withdrawals",
  "closed-stash credit", "auto escrow", "turf inbox", "room payout cargo", "cargo delivered", "unpaired half", "chat credit (no sub-type)",
  "pepe adjust", "between players", "through escrow", "stash deposits and withdrawals", "untagged pepe move", "room wars", "gang deposits",
  "import", "rollback", "cutover", "burn", "room vault overflow"]);
const NAME_PATTERNS = [/^room games: [a-z_]{1,24}( returned)?$/u, /^room payout: [a-z_ ]{1,24}$/u, /^[a-z_ ]{1,24} refunds$/u,
  /^escrow:[A-Z]{1,8}$/u, /^vault [a-z -]{1,40}$/u, /^pepe adjust: [a-z]+( [a-z]+){0,3}$/u];
/** A name that may leave the server: a known flow, a jackpotflows name, a whitelisted pattern, "treasury: " / "funded: " /
 *  "capital: " + one of those - else "other". */
function safeName(name) {
  const n = String(name == null ? "" : name);
  if (!n) return "";
  if (JF_NAMES.has(n) || FLOW_CAT[n]) return n;
  for (const re of NAME_PATTERNS) if (re.test(n)) return n;
  const m = /^(treasury|funded|capital): (.+)$/u.exec(n);
  if (m && (FLOW_CAT[m[2]] || JF_NAMES.has(m[2]) || /^(protocol dividend|vault top-up|policy|move|reward)$/u.test(m[2]))) return n;
  const fc = flowCat(n);
  if (fc.known && !/:/u.test(n)) return n;
  return "other";
}

// the coverage families (each one's PAT lived in Pepe before its cutover)
const FAMILIES = ["pools", "escrow", "stashes", "lotto", "gangs", "capital"];

const BANDS = { p2p: "between players (fees shown under Taken)", escrow: "through escrow", stash: "stash deposits and withdrawals" };

// the "usual meaning of a nonzero diff" legend (recon.by_cat)
const DIFF_MEANING = {
  casino_tables: "chips in play across midnight", roulette: "chips in play across midnight", heists: "untagged heist moves",
  commands: "Pepe's outbox (Pepe in-flight)", site_spend: "Pepe's outbox (Pepe in-flight)",
  pvp: "held stakes, or kept PAT Pepe has not routed yet", room_games: "held stakes, or kept PAT Pepe has not routed yet",
  other: "unclassified rows, unpaired halves, unmapped flows",
};

module.exports = { REV, CATS, HOLDERS, PLAYER_SIDE, CP_LABELS, BANDS, FAMILIES, DIFF_MEANING, RULES, SIDE, ESCROW_CAT, FLOW_CAT,
                   FLOW_PATTERNS, PEPE_TABLE_FLOWS, walletBase, walletClass, isRoomPayoutType, holderOfPool, holderLabel, isGroup, kindOfRef,
                   escrowCat, flowCat, baseFlow, claimClass, lkretPool, safeName,
                   // tests: forget the memoised answers (after changing a table, as the next REV would)
                   _forget: () => { baseMemo.clear(); fcMemo.clear(); } };
