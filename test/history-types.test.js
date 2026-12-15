// history-types.test.js — 1.99apu: every transaction type the site or Pepe writes reads as a real line in the PAT history
// (history.js describe(): a category, an icon and a sentence) - never the "🛠️ Admin & other" fallback ("•" + the raw type).
// The bug: the site's own blackjack (casino/service.js) writes "blackjack bet", "blackjack double", ... with spaces, the rules only
// knew Pepe's "blackjack-bet" / "blackjack wager" - so the site's blackjack (and a long tail of other types) landed in "Admin & other".
//
//   SWEEP   one made-up example per shape a read-only sweep of the fallback found (no real names, pads or ids) -> its category
//   PEPE    what Pepe (and the Discord / Twitch bots) send into the site's transactions, read from the bot's source -> its category
//   scan    every literal type the site's own code passes to a writer (test/history-typescan.js: ledger.post, the casino / escrow /
//           capital / funding / pools helpers, INSERT INTO transactions, ...) is described; what the scan can't follow is on ALLOW
//           with the reason (and, where it can be named, the types it stands for)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "history-types-test-"));
process.chdir(tmp);
const history = require(path.join(repo, "history"));

const D = (type, points = -100) => history.describe({ type, points });
const FALLBACK = "•";

// ── the sweep's shapes (made-up examples) -> the decided category ──
const LKR = (n) => `🪞 likeness royalties (lkr:00000000-0000-4000-8000-00000000000${n}:2030-01-0${n}:${n}${n})`;
const SWEEP = [
  ["blackjack bet", "casino"], ["blackjack double", "casino"], ["blackjack split", "casino"], ["blackjack insurance", "casino"],
  ["blackjack autobet", "casino"], ["blackjack refund (left the table)", "casino"], ["holdem buy-in", "casino"], ["holdem cash-out", "casino"],
  ["market-buy", "casino"], ["market-sell", "casino"], ["market-refund", "casino"], ["bingo-restart-refund", "casino"],
  ["sit & go entry", "casino"], ["sit & go refund", "casino"], ["tournament entry", "casino"], ["tournament refund", "casino"],
  ["💸 room payout (regulars' share) p/tea room", "rewards"], ["💸 room payout (owner share) p/night owls", "rewards"],
  ["💸 room payout (streamer share) p/tea room", "rewards"], ["activity-reward", "rewards"], ["Level 7 milestone", "rewards"],
  ["pad owner royalties (final): Tea Room", "rewards"], ["pad owner royalties: Night Owls", "rewards"],
  ["🎤 mic challenge prize p/night owls", "rewards"], ["🚀 Pad welcome: p/tea room", "rewards"], ["bonus win", "rewards"],
  [LKR(1), "pepe"], [LKR(2), "pepe"], [LKR(3), "pepe"],
  ["soundboard Kazoo solo", "pepe"], ["soundboard Frog choir", "pepe"], ["soundboard-refund", "pepe"], ["command-imagine-refund", "pepe"],
  ["💬 chat quote", "pepe"],
  ["raffle tickets R12", "games"], ["raffle refund R12", "games"], ["raffle prize back R12", "games"], ["raffle prize item", "games"],
  ["bounty-refund-reversal", "games"],
  ["convoy-hijack", "heist"], ["convoy-hijack-buyin", "heist"], ["convoy-hijack-buyin-back", "heist"], ["heist-market-buy", "heist"],
  ["heist-market-sale", "heist"],
  ["cosmetic-buy", "shop"], ["🔊 soundboard: Pond Sounds", "shop"], ["🧸 sticker pack: Lily Pads", "shop"], ["🎟️ Season Pass buy: u/alice", "shop"],
  ["🎟️ Season Pass gift: u/bob", "shop"], ["📺 Prime Time gift: p/tea room", "shop"], ["🚀 boost p/night owls", "shop"],
  ["stage slot hold (30 min max)", "shop"], ["stage slot refund (12 of 30 min used)", "shop"], ["stage feature hold (15 min max)", "shop"],
  ["store refund: 🎬 Request: A Frog Movie (1999) (order #42)", "shop"],
  // first decided "admin"; the owner then gave every loan row its own "Loans & repayments" category (a Reserve loan sits with its
  // "loan-repayment")
  ["reserve-loan", "loans"],
  ["account-deleted", "admin"], ["bot account cleanup", "admin"], ["fine: inaccessible account (to the Federal Reserve)", "admin"],
  ["pad vault deposit", "admin"],
];

// ── what Pepe writes into the site's transactions (camfrog-bot, read-only: _heist_charge / _heist_credit, _wager_charge / payout,
// _escrow_hold / refund / settle payouts, _ps_charge / _charge_routed, _pat_adjust + /api/bonus/chatwinner types, pool user legs,
// _refund_pat's "<command>-refund" for every priced command) + the Discord / Twitch bots' chatwinner types ──
const PEPE_COMMANDS = ["ask", "roast", "say", "imagine", "video", "chart", "music", "epstein", "web", "look", "topic", "clip", "snap", "camsurcharge",
  "micsurcharge", "queue", "sponsor", "remind", "relay", "shoutout", "clipmic", "xp", "autoclip", "soundboard", "music-queue"];
const PEPE = [
  ["activity-reward", "rewards"], ["beg", "rewards"], ["mic-hourly", "rewards"], ["camfrog-raffle", "rewards"], ["reserve-grant", "admin"],
  ["arena-buyin", "games"], ["arena-refund", "games"], ["arena-win", "games"], ["brawl-stake", "games"], ["brawl-refund", "games"], ["brawl-win", "games"],
  ["Duel wager", "games"], ["Duel refund", "games"], ["Duel winnings", "games"], ["pvp-restart-refund", "games"],
  ["showdown-buyin", "games"], ["showdown-win", "games"], ["showdown-bullseye", "games"], ["showdown-refund", "games"],
  ["trivia-buyin", "games"], ["pictionary-win", "games"],
  ["challenge-stake", "games"], ["challenge-entry", "games"], ["challenge-pot", "games"], ["challenge-entry-refund", "games"],
  ...["cancel", "restart", "declined", "expired", "noshow", "error", "void", "tie"].map((w) => [`challenge-${w}-refund`, "games"]),
  ["trivia-payout", "games"], ["trivia-refund", "games"],
  ["bounty-post", "games"], ["bounty-add", "games"], ["bounty-win", "games"], ["bounty-refund-reversal", "games"],
  ["bounty-cancel-refund", "games"], ["bounty-expired-refund", "games"], ["bounty-late-refund", "games"], ["bounty-recovery-refund", "games"],
  ["Wager", "games"], ["Winnings", "games"],
  ["autoclip", "pepe"], ["autoclip-refund", "pepe"], ["command-ask", "pepe"], ["command-imagine", "pepe"], ["command-imagine-refund", "pepe"],
  ["command-camroast", "pepe"], ["music-queue", "pepe"], ["music-queue-refund", "pepe"], ["sponsor", "pepe"], ["dj-shoutout", "pepe"],
  ["dj-shoutout-orphan-refund", "pepe"], ["dj-shoutout-expired", "pepe"], ["dj-shoutout-cancel", "pepe"], ["soundboard Kazoo solo", "pepe"], ["soundboard-refund", "pepe"],
  ...["chart", "clip", "clipmic", "epstein", "look", "music", "relay", "remind", "roast", "say", "snap", "topic", "video", "web"].map((c) => [`command-${c}`, "pepe"]),
  ["voice-frog", "pepe"], ["voice-unlock-frog", "pepe"], ["voice-refund-frog", "pepe"],
  ...PEPE_COMMANDS.map((c) => [`${c}-refund`, "pepe"]),
  ["sheetregen-refund", "heist"], ["avatarregen-refund", "heist"], ["gangcreate-refund", "heist"], ["heat_reduce-refund", "heist"], ["spin-refund", "wheel"],
  ["heist-buyin", "heist"], ["heist-gear", "heist"], ["heist-refund", "heist"], ["heist-vault", "heist"], ["heist-bail", "heist"],
  ["heist-lawyer", "heist"], ["heist-convoy", "heist"], ["store-score", "heist"], ["sheet-regen", "heist"], ["avatar-regen", "heist"],
  ["gang-create", "heist"], ["gang-deposit", "heist"], ["gang-withdraw", "heist"], ["gang-disband", "heist"], ["heist-win", "heist"],
  ["turf-claim", "heist"], ["turf-claim-refund", "heist"], ["turf-invade", "heist"], ["turf-invade-loot", "heist"], ["turf-invade-refund", "heist"],
  ["turf-stake-refund", "heist"], ["turf-bounty", "heist"],
  ["room-raid-buyin", "heist"], ["room-raid-refund", "heist"], ["room-war-late-refund", "heist"], ["room-war-restart-refund", "heist"],
  ["room-wars", "heist"], ["room-wars-disband", "heist"], ["room-war-bounty", "heist"], ["rw-rehearsal", "heist"], ["rw-rehearsal-return", "heist"],
  ["convoy-hijack", "heist"], ["convoy-hijack-buyin", "heist"], ["convoy-hijack-buyin-back", "heist"], ["convoy-hijack-refund", "heist"],
  ["blackjack-bet", "casino"], ["blackjack-autobet", "casino"], ["blackjack-double", "casino"], ["blackjack-split", "casino"],
  ["blackjack-insurance", "casino"], ["blackjack-payout", "casino"], ["blackjack-restart-refund", "casino"],
  ["holdem-buyin", "casino"], ["holdem-cashout", "casino"], ["holdem-restart-refund", "casino"],
  ["bingo-cards", "casino"], ["bingo-false-call", "casino"], ["bingo-line", "casino"], ["bingo-blackout", "casino"], ["bingo-rollover", "casino"],
  ["bingo-cancel-refund", "casino"], ["bingo-late-refund", "casino"], ["bingo-settle-refund", "casino"], ["bingo-restart-refund", "casino"],
  ["lotto-tickets", "casino"], ["lotto-3", "casino"], ["lotto-4pb", "casino"], ["lotto-jackpot", "casino"], ["lotto-late-refund", "casino"],
  ["lotto-recovery-refund", "casino"],
  ["market-stake", "casino"], ["market-buy", "casino"], ["market-win", "casino"], ["market-refund", "casino"], ["market-late-refund", "casino"],
  ["market-recovery-refund", "casino"], ["market-resettle-clawback", "casino"],
  ["wager-stake", "casino"], ["wager-win", "casino"], ["wager-cancel-refund", "casino"], ["wager-deadline-refund", "casino"],
  ["wager-declined-refund", "casino"], ["wager-expired-refund", "casino"], ["wager-recovery-refund", "casino"], ["wager-void-refund", "casino"],
  ["loan-principal", "loans"], ["loan-received", "loans"], ["loan-repayment", "loans"], ["loan-cancel-refund", "loans"],
  ["loan-declined-refund", "loans"], ["loan-expired-refund", "loans"], ["loan-recovery-refund", "loans"], ["reserve-loan", "loans"],
  // Pepe's escrow: a hold / payout with no reason, a refund, a hold refunded after a restart (the generic "-recovery-refund" rule: casino)
  ["escrow", "admin"], ["escrow-refund", "admin"], ["escrow-recovery-refund", "casino"],
  ["cosmetic-buy", "shop"], ["cosmetic-gift", "shop"], ["cosmetic-listing", "shop"], ["cosmetic-sale", "shop"], ["cosmetic-refund", "shop"],
  ["cosmetic-recovery-refund", "shop"],
  // Pepe's "donation" is always a debit (!donate into a shared pool, pepe_donate) and "donation-refund" its refund: "Admin & other"
  ["donation", "admin"], ["donation-refund", "admin"],
  ["fine", "admin"], ["modfine", "admin"], ["modfine-refund", "admin"], ["automod-fine", "admin"], ["automod-fine-refund", "admin"],
  ["camfrog-merge", "admin"], ["stash-deposit", "admin"], ["stash-withdraw", "admin"], ["stash-deposit-refund", "admin"], ["stash-recovery-refund", "admin"],
  ["pad vault deposit", "admin"], ["roomvault-refund", "admin"],
  ["casino-replay", "admin"], ["replay-ask", "admin"], ["payout-rehearsal", "admin"], ["treasury-stagetest", "admin"], ["roomvault-refund-stagetest", "admin"],
  ["discord-raffle", "rewards"], ["discord-casino", "rewards"], ["discord-levelup", "rewards"], ["twitch-raffle", "rewards"], ["twitch-channelpoints", "rewards"],
];

test("the bug: the site's blackjack and hold'em rows are Casino, not Admin & other", () => {
  for (const [type, text] of [["blackjack bet", "Blackjack bet"], ["blackjack double", "Blackjack double"], ["blackjack split", "Blackjack split"],
    ["blackjack insurance", "Blackjack insurance"], ["blackjack autobet", "Blackjack bet (autobet)"],
    ["blackjack refund (left the table)", "Blackjack bet refunded (left the table)"], ["blackjack refund (copy)", "Blackjack bet refunded (table moved)"],
    ["blackjack refund (restart)", "Blackjack bet refunded (restart)"], ["blackjack payout", "Blackjack winnings"],
    ["blackjack payout (redirected)", "Blackjack winnings (redirected)"], ["holdem buy-in", "Bought into hold'em"],
    ["holdem cash-out", "Cashed out of hold'em"], ["holdem refund (restart)", "Hold'em buy-in refunded (restart)"],
    ["sit & go entry", "Entered a Sit & Go"], ["tournament prize", "Won a tournament prize"], ["sit & go refund (redirected)", "Sit & Go entry refunded (redirected)"]]) {
    const d = D(type);
    assert.equal(d.cat, "casino", type);
    assert.equal(d.text, text, type);
    assert.notEqual(d.icon, FALLBACK, type);
  }
  // Pepe's own spellings still read the same
  assert.equal(D("blackjack-bet").text, "Blackjack bet");
  assert.equal(D("blackjack wager").cat, "casino");
});

test("the sweep's shapes: each has its category, a real icon and a sentence (no raw type, no batch id)", () => {
  for (const [type, cat] of SWEEP) {
    for (const points of [-250, 250]) {
      const d = D(type, points);
      assert.notEqual(d.icon, FALLBACK, type);
      assert.equal(d.cat, cat, type);
      assert.ok(history.CATS[d.cat], type);
      assert.ok(d.text && !/^undefined|undefined$/.test(d.text), type);
    }
  }
  assert.equal(D(LKR(1), 500).text, "Likeness royalties - your cam, mic, words or voice in paid commands");   // never the lkr:... batch id
  assert.equal(D("💸 room payout (regulars' share) p/tea room", 40).text, "Pad payout (regulars' share) from p/tea room");
  assert.equal(D("🎟️ Season Pass renewal: your Season Pass").text, "Season Pass renewed");
  assert.equal(D("🎟️ Season Pass gift: u/bob").text, "Gifted Season Pass: u/bob");
  assert.equal(D("stage slot refund (12 of 30 min used)", 60).text, "Stage slot refund (12 of 30 min used)");
  assert.equal(D("raffle prize", -500).text, "Put up a raffle prize");
  assert.equal(D("raffle prize", 500).text, "Won a raffle prize");
  assert.equal(D("soundboard Kazoo solo").text, 'Played "Kazoo solo" on the soundboard');
  assert.equal(D("donation", 1000).text, "Supported PATV by card - thank you!");
  assert.equal(D("donation", -1000).text, "Donated PAT (!donate)");
  assert.equal(D("voice-refund-frog", 10).text, "Pepe's frog voice refunded");
  // an unknown type still falls back - the guards below are what keep real types out of it
  assert.deepEqual([D("zz unheard of").cat, D("zz unheard of").icon], ["admin", FALLBACK]);
});

test("what Pepe and the chat bots write: each has its category and a real icon", () => {
  for (const [type, cat] of PEPE) {
    const d = D(type);
    assert.notEqual(d.icon, FALLBACK, type);
    assert.equal(d.cat, cat, type);
  }
});

const DESC = (type, points) => { const d = D(type, points); return [d.cat, d.icon, d.text]; };

test("owner's calls: every loan row is under its own Loans & repayments; a !donate debit and its refund are Admin & other", () => {
  assert.equal(history.CATS.loans, "💳 Loans & repayments");
  // both sides of every loan, player-to-player and the Federal Reserve's, and every refund of one (made-up amounts)
  for (const type of ["loan-principal", "loan-received", "loan-repayment", "reserve-loan", "loan-cancel-refund", "loan-declined-refund",
    "loan-expired-refund", "loan-recovery-refund", "loan-anything-new"]) {
    for (const points of [-300, 300]) {
      const d = D(type, points);
      assert.equal(d.cat, "loans", `${type} ${points}`);
      assert.equal(d.icon, /-refund$/.test(type) ? "↩️" : "💳", type);   // a refund reads like every other refund
    }
  }
  assert.deepEqual(DESC("loan-repayment", -300), ["loans", "💳", "Repaid a loan"]);
  assert.deepEqual(DESC("loan-repayment", 300), ["loans", "💳", "Loan repayment"]);
  assert.deepEqual(DESC("reserve-loan", 300), ["loans", "💳", "Borrowed PAT from the Federal Reserve"]);
  assert.deepEqual(DESC("loan-declined-refund", 300), ["loans", "↩️", "Loan PAT returned (declined)"]);
  assert.deepEqual(DESC("loan-cancel-refund", 300), ["loans", "↩️", "Loan PAT returned (cancelled)"]);
  assert.deepEqual(DESC("loan-expired-refund", 300), ["loans", "↩️", "Loan PAT returned (expired)"]);
  assert.deepEqual(DESC("loan-recovery-refund", 300), ["loans", "↩️", "Loan PAT returned (recovery)"]);
  // a Reserve grant is not a loan: it stays Admin & other
  assert.equal(D("reserve-grant", 300).cat, "admin");
  // one type, two meanings by its sign: the card's credit is a reward, Pepe's !donate debit is Admin & other
  assert.deepEqual(DESC("donation", 1000), ["rewards", "💖", "Supported PATV by card - thank you!"]);
  assert.deepEqual(DESC("donation", -1000), ["admin", "💖", "Donated PAT (!donate)"]);
  assert.deepEqual(DESC("donation-refund", 1000), ["admin", "↩️", "Donation (!donate) refunded - your PAT is back"]);
  // the card's other rows are unchanged
  assert.equal(D("donation-crypto", 1000).cat, "rewards");
  assert.equal(D("donation-restored", 1000).cat, "rewards");
  assert.equal(D("donation-reversal", -1000).cat, "rewards");
});

test("every category a rule can give - fixed or by the row's sign - is a chip with a label", () => {
  // the rules themselves (not the source text): a fixed category is a CATS key; a category function gives one for a debit, a credit,
  // a zero and a row with no points at all (describe({ type }) alone, as some tests call it)
  const RULES = history._RULES;
  assert.ok(Array.isArray(RULES) && RULES.length > 200, `${RULES && RULES.length} rules`);
  let byRow = 0;
  for (const [re, cat] of RULES) {
    assert.ok(re instanceof RegExp, String(re));
    if (typeof cat === "function") {
      byRow++;
      for (const points of [-1, 0, 1, undefined]) {
        const c = cat({ type: "x", points });
        assert.ok(typeof c === "string" && history.CATS[c], `${re}: points ${points} -> category "${c}" has no label in CATS`);
      }
    } else assert.ok(typeof cat === "string" && history.CATS[cat], `${re}: category "${cat}" has no label in CATS`);
  }
  assert.ok(byRow >= 1, "the donation rule's category is by its sign");
  assert.ok(history.CATS.admin, "the fallback's category");
});

test("review: a card donation's reversal reads true for a refund as well as a dispute (both write \"donation-reversal\")", () => {
  // stripebilling.js passes charge.refunded to donationpromo.reverseDonation as kind "refund": the same type, the note says which
  assert.deepEqual(DESC("donation-reversal", -500), ["rewards", "💳", "Card donation reversed - its PAT taken back"]);
  assert.doesNotMatch(D("donation-reversal", -500).text, /disputed|refunded/);
});

test("review: Pepe's shout-out expiry / cancel refunds and the turf season's stake refund have their own lines", () => {
  // pepe_patter _shoutout_refund(s, "dj-shoutout-expired" | "dj-shoutout-cancel") -> an escrow refund with that reason as the type;
  // pepe_turfseason _ts_credit_user(..., "turf-stake-refund", ...) -> _heist_credit
  assert.deepEqual(DESC("dj-shoutout-expired", 2500), ["pepe", "↩️", "DJ shout-out refunded (the DJ didn't get to it)"]);
  assert.deepEqual(DESC("dj-shoutout-cancel", 2500), ["pepe", "↩️", "DJ shout-out cancelled - refunded"]);
  assert.deepEqual(DESC("dj-shoutout-orphan-refund", 2500), ["pepe", "↩️", "DJ shout-out refunded"]);
  assert.deepEqual(DESC("turf-stake-refund", 300), ["heist", "↩️", "Turf stake refunded"]);
});

test("review: the wording - escrow by sign, a feed refund, entry fees, no-shows, moved tables, what a reward is paid for", () => {
  assert.deepEqual(DESC("escrow", -100), ["admin", "🔒", "PAT held in escrow"]);
  assert.deepEqual(DESC("escrow", 100), ["admin", "🔒", "Paid out of escrow"]);       // escrow/ledger.js settle payout with no reason
  assert.deepEqual(DESC("feed post 7 refund (not posted)", 50), ["shop", "↩️", "Feed post refunded (not posted)"]);
  assert.deepEqual(DESC("feed crosspost 7 refund (not posted)", 50), ["shop", "↩️", "Cross-post refunded (not posted)"]);
  assert.deepEqual(DESC("feed post 7", -50), ["shop", "📝", "Posted to the feed"]);
  assert.deepEqual(DESC("feed crosspost 7", -50), ["shop", "📝", "Cross-posted to the feed"]);
  for (const [type, text] of [["challenge-entry-refund", "Mic challenge entry fee refunded"], ["challenge-noshow-refund", "Mic challenge stake refunded (no-show)"],
    ["challenge-cancel-refund", "Mic challenge stake refunded (cancelled)"], ["challenge-tie-refund", "Mic challenge stake refunded (tie)"],
    ["shoutout-refund", "DJ shout-out refunded"], ["xp-refund", "Bonus XP refunded"], ["clipmic-refund", "!clipmic refunded"],
    ["blackjack refund (copy)", "Blackjack bet refunded (table moved)"], ["holdem refund (copy)", "Hold'em buy-in refunded (table moved)"],
    ["blackjack refund (table closed)", "Blackjack bet refunded (table closed)"],
    ["bingo-restart-refund", "Refunded at a bingo restart"],      // some were bounty pots before Pepe 1.99d (then "bounty-refund-reversal")
    ["🚀 Pad welcome: p/tea room", "Pad welcome bonus: p/tea room"], ["🎤 mic challenge prize p/night owls", "Mic challenge prize on p/night owls"],
    ["🎤 mic challenge prize", "Mic challenge prize"], ["activity-reward", "Daily activity reward (chat + mic)"],
    ["account-deleted", "Account deleted - its balance was moved out"]]) {
    assert.equal(D(type, 100).text, text, type);
  }
});

test("the categories follow describe() when the history is read: chips, counts and totals (no stored category)", async () => {
  const { runQuery } = require(path.join(repo, "dbUtils"));
  await runQuery(`CREATE TABLE IF NOT EXISTS users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, discordUsername TEXT, twitchDisplayname TEXT)`);
  await runQuery(`CREATE TABLE IF NOT EXISTS transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL,
                  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, counterparty TEXT, note TEXT)`);
  await runQuery(`CREATE TABLE IF NOT EXISTS bonus_winners (bonusId TEXT PRIMARY KEY, type TEXT NOT NULL, userId TEXT NOT NULL, transactionId TEXT NOT NULL,
                  amount INTEGER NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await runQuery("INSERT INTO users (userId, username, password) VALUES ('u-alice', 'alice', 'x')");
  const rows = [["t1", "blackjack bet", -500], ["t2", "blackjack payout", 1000], ["t3", "blackjack double", -500], ["t4", "holdem buy-in", -2000],
    ["t5", "bonus win", 50], ["t6", "account-deleted", -1]];
  for (const [id, type, pts] of rows) await runQuery("INSERT INTO transactions (transactionId, userId, type, points) VALUES (?, 'u-alice', ?, ?)", [id, type, pts]);
  await runQuery("INSERT INTO bonus_winners (bonusId, type, userId, transactionId, amount) VALUES ('b5', 'activity-reward', 'u-alice', 't5', 50)");
  const h = await history.forUser("u-alice", { period: "all" });
  assert.deepEqual(Object.keys(h.totals).sort(), ["admin", "casino", "rewards"]);
  assert.deepEqual(h.totals.casino, { label: "🎰 Casino", in: 1000, out: 3000, n: 4 });
  assert.equal(h.totals.rewards.n, 1);
  assert.equal(h.items.find((i) => i.transactionId === "t5").text, "Daily activity reward (chat + mic)");
  assert.equal(h.totals.admin.n, 1);
  assert.equal(h.items.find((i) => i.transactionId === "t6").icon, "🗑️");
  const only = await history.forUser("u-alice", { period: "all", cat: "casino" });
  assert.deepEqual(only.items.map((i) => i.transactionId).sort(), ["t1", "t2", "t3", "t4"]);
});

// ── the source scan ──
const scanner = require("./history-typescan");

// ── what the scan can't follow: [file, the hole's text (or the template, with <x> for a ${...}), why, the types it stands for?] ──
// PEPE_SENDS: the value comes in a bot request - those types are the PEPE list above.
const PEPE_SENDS = "PEPE";
// premium.js writes "<emoji> <name> buy | gift | contribution | renewal: <label>" from its TIERS: every tier - a renamed or a new one too -
// with every kind (and a personal tier's "your Season Pass" renewal) must have a rule
const PREMIUM_TYPES = Object.values(require(path.join(repo, "premium")).TIERS).flatMap((T) => [
  ...["buy", "gift", "contribution", "renewal"].map((k) => `${T.emoji} ${T.name} ${k}: ${T.kind === "pad" ? "p/tea room" : "u/bob"}`),
  ...(T.kind === "user" ? [`${T.emoji} ${T.name} renewal: your Season Pass`] : [])]);
const ALLOW = [
  ["autoescrow.js", "type", "autoescrow.credit(): ledger.post with the auto-account hold in front - its callers are the autoescrow.credit writer"],
  ["capital/core.js", "type", "C.wallet(): its callers are the capital wallet writer"],
  ["casino/money.js", "type", "money.charge / credit(): their callers are the casino money writer"],
  ["casino/service.js", "type", "stake(T, uid, amount, op, type): its callers are the casino stake writer"],
  ["casino/service.js", "blackjack <x>", "`blackjack ${action}` - the double / split route", ["blackjack double", "blackjack split"]],
  ["casino/mttbudget.js", "L[...].reason", "the single-destination fallback pays the same legs (reason: \"tournament guarantee\")", ["tournament guarantee"]],
  ["casino/owed.js", "o.type", "an owed payout / refund keeps the type it was made with (refundHeld, settle, the tourney refunds - scanned where made)",
    ["blackjack payout", "blackjack refund (table closed)", "holdem cash-out", "holdem refund (restart)"]],
  ["casino/retire.js", "o.type", "an owed entry's own type, as in casino/owed.js", ["blackjack payout", "blackjack refund (table closed)"]],
  ["casino/owedbook.js", "row.type", "an owed-book row's own type (the Sit & Go / MTT / roulette refunds and prizes it was owed for)",
    ["sit & go refund", "sit & go cancelled", "tournament refund", "tournament prize", "sit & go prize", "roulette payout", "roulette refund (restart)"]],
  ["escrow/ledger.js", "reason", "holdInTx / refundInTx themselves - their callers are the escrow hold / refund writers"],
  ["escrow/ledger.js", "p.reason", "settleInTx / grantInTx themselves - their callers are the escrow settle / grant writers"],
  ["escrow/ledger.js", "b.reason", "Pepe's /api/escrow/hold | refund", PEPE_SENDS],
  ["escrow/ledger.js", "reason of b.payouts", "Pepe's /api/escrow/settle | grant payouts", PEPE_SENDS],
  ["escrow/wagers.js", "reason", "refundHold(hid, reason): its callers are the wager refundHold writer"],
  ["feedstore.js", "label", "chargeFor / refund(u, cost, label): their callers are the feed charge writer"],
  ["funding.js", "type", "fundPayout / paySite's type: their callers are the funding payout writer"],
  ["funding.js", "flow", "the flow is the type only when a caller names none - every funding payout writer call names one"],
  ["funding.js", "c.type", "a queued claim is paid with the type it was queued with (funding payout writer, /api/bonus)"],
  ["funding.js", "c.flow", "as `flow`: only for a claim queued without a type"],
  ["index.js", "req.body.reason", "Pepe's /api/wager/charge | payout (its defaults \"Wager\" / \"Winnings\" are scanned)", PEPE_SENDS],
  ["likeness.js", "type", "payOut(userId, amount, type, ...): its callers are the likeness payOut writer"],
  ["lotto/service.js", "e.reason", "a draw's prize tier (lotto/engine.js reasonOf: lotto-<n>[pb], lotto-jackpot)", ["lotto-3", "lotto-4pb", "lotto-jackpot"]],
  ["lotto/service.js", "why", "refundPurchase(pu, why): its callers are the lotto refundPurchase writer"],
  ["patroutes.js", "reason", "patroutes.charge(): its one caller is /api/wager/charge with Pepe's reason", PEPE_SENDS],
  ["policy/budget.js", "l.reason", "a budget spend's legs: the site's spendInTx callers are the budget spend writer; /api/budget/spend carries Pepe's", PEPE_SENDS],
  ["policy/budget.js", "r.flow", "only for a leg that names no reason (every site leg names one)", PEPE_SENDS],
  ["policy/budget.js", "d.type", "the bonus type a budget spend pays (bonus_winners): Pepe's /api/budget/spend", PEPE_SENDS],
  ["pools.js", "reason", "pools.charge() itself: site callers are the pools charge writer; /api/pat/charge carries Pepe's reason", PEPE_SENDS],
  ["pools.js", "type", "pools.fund() itself: site callers are the pools fund writer; /api/pat/fund carries Pepe's type", PEPE_SENDS],
  ["pools.js", "flow", "pools.fund() with no type pays under its flow (Pepe's /api/pat/fund)", PEPE_SENDS],
  ["shop.js", "label", "move(userId, amount, label): its callers are the shop move writer"],
  ["botcredits.js", "type", "the bonus type of /api/bonus/chatwinner (bonus_winners - what the history shows for its \"bonus win\")", PEPE_SENDS],
  ["user.controller.js", "type", "the bonus type of the older /api/bonus endpoint (bonus_winners / a queued claim)", PEPE_SENDS],
  ["premium.js", /^<x> <x> (buy|gift|contribution|contribute|renewal): /, "`${T.emoji} ${T.name} ...`: T is one of premium.js's tiers", PREMIUM_TYPES],
];

const FILL = ["x", "1", "alice"];          // a ${...} the scan can't follow: described if any of these makes a real line
const described = (tpl) => FILL.some((x) => D(tpl.split(scanner.HOLE).join(x)).icon !== FALLBACK);
const allowFor = (file, what) => ALLOW.find(([f, w]) => f === file && (w instanceof RegExp ? w.test(what) : w === what));

test("the scanner reads a writer's type: literals, templates, locals, defaults, payout lists, INSERTs - never a comment or a string", () => {
  const fake = fs.mkdtempSync(path.join(tmp, "fake-repo-"));
  fs.mkdirSync(path.join(fake, "casino"));
  fs.writeFileSync(path.join(fake, "a.js"), [
    'const ledger = require("./ledger");',
    "async function a(uid, req) {",
    '  await ledger.post(uid, -5, "zz brand new type");',
    "  await ledger.postOrThrow(uid, 5, `zz tpl ${uid} done`.slice(0, 120));",
    '  const kind = uid ? "zz local one" : "zz local two";',
    "  await ledger.post(uid, 5, kind);",
    '  await ledger.post(uid, 5, (req.body && req.body.reason) || "zz default");',
    '  // ledger.post(uid, 1, "zz in a comment");',
    "  const s = \"ledger.post(uid, 1, 'zz in a string')\";",
    "}",
    "async function b(x) {",
    "  await runQuery(\"INSERT INTO transactions (transactionId, userId, type, points) VALUES (?, ?, 'zz sql literal', ?)\", [1, 2, 3]);",
    '  await runQuery("INSERT INTO transactions (transactionId, userId, type, points) VALUES (?, ?, ?, ?)", [1, 2, `zz sql ${x}`, 3]);',
    "}",
  ].join("\n"));
  fs.writeFileSync(path.join(fake, "casino", "x.js"),
    'async function c(list) {\n  await ESC().settleInTx({ key: "k", payouts: list.map((p) => ({ userId: p, amount: 1, reason: "zz payout" })) });\n}\n');
  const res = scanner.scan(fake);
  const strs = res.flatMap((r) => r.strs.map((s) => s.split(scanner.HOLE).join("<x>"))).sort();
  assert.deepEqual(strs, ["zz brand new type", "zz default", "zz local one", "zz local two", "zz payout", "zz sql <x>", "zz sql literal", "zz tpl <x> done"]);
  assert.deepEqual(res.flatMap((r) => r.holes), ["req.body.reason"]);
  assert.ok(strs.every((s) => !described(s)), "made-up types are not described");
});

test("the scanner follows a payouts list filled by push (casino/tourney.js's settle) and never reads a list it can't see as no payouts", () => {
  const fake = fs.mkdtempSync(path.join(tmp, "fake-push-"));
  fs.mkdirSync(path.join(fake, "casino"));
  fs.writeFileSync(path.join(fake, "casino", "t.js"), [
    'const ESC = () => require("../escrow/ledger");',
    "function install() {",
    "  function plan(T) {",
    '    const payouts = T.places.map((p) => ({ userId: p.uid, amount: p.prize, reason: "zz planned prize" }));',
    "    return { key: T.id, payouts };",
    "  }",
    "  async function settle(T) {",
    "    const P = plan(T);",
    "    const present = [], missing = [];",
    "    for (const p of P.payouts) (T.gone[p.userId] ? missing : present).push(p);",
    "    await ESC().settleInTx({ key: P.key, payouts: present });",
    "    const later = [];",
    "    later.splice(0, 0, ...T.extra);",
    "    await ESC().settleInTx({ key: P.key, payouts: later });",
    '    await ESC().settleInTx({ key: P.key, payouts: [], fees: [["jackpot", 1]] });',
    "  }",
    "  return { settle };",
    "}",
  ].join("\n"));
  fs.writeFileSync(path.join(fake, "g.js"), ['const esc = require("./escrow/ledger");', "const ledger = require(\"./ledger\");",
    'async function f(us) { const payouts = []; for (const u of us) payouts.push({ userId: u, amount: 1, reason: "zz pushed" }); await esc.grantInTx({ key: "k", payouts }); }',
    "async function g(u) { await ledger.post(u, 5, null); }"].join("\n"));
  const res = scanner.scan(fake);
  const at = (file, line) => { const r = res.find((x) => x.file === file && x.line === line); return r && [r.strs, r.holes]; };
  assert.deepEqual(at("casino/t.js", 11), [["zz planned prize"], []]);            // plan(T).payouts, pushed into `present` by a for-of
  assert.deepEqual(at("casino/t.js", 14), [[], ["reason of later"]]);             // filled some way the scan doesn't see: a hole
  assert.deepEqual(at("casino/t.js", 15), [[], []]);                              // a literal [] at the call: no payouts at all
  assert.deepEqual(at("g.js", 3), [["zz pushed"], []]);
  assert.deepEqual(at("g.js", 4), [[], ["null (nothing found)"]]);
});

test("the source scan: every type the site's code writes is described, or allowed with a reason", () => {
  const res = scanner.scan(repo);
  assert.ok(res.length > 150, "the scan found the writers (" + res.length + ")");
  const used = new Set();
  const bad = [];
  for (const r of res) {
    for (const s of r.strs) {
      if (described(s)) continue;
      const shown = s.split(scanner.HOLE).join("<x>");
      const a = allowFor(r.file, shown);
      if (a) { used.add(a); continue; }
      bad.push(`${r.file}:${r.line} (${r.writer}) writes ${JSON.stringify(shown)} - history.js has no rule for it`);
    }
    for (const h of r.holes) {
      const a = allowFor(r.file, h);
      if (a) { used.add(a); continue; }
      bad.push(`${r.file}:${r.line} (${r.writer}) writes a type the scan can't follow: ${h} - add a rule or an ALLOW entry with its reason`);
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(PREMIUM_TYPES.length >= 13, `premium.js's tiers were read (${PREMIUM_TYPES.length} types)`);
  for (const a of ALLOW) {
    const [file, what, why, types] = a;
    assert.ok(used.has(a), `ALLOW entry no longer needed: ${file} ${what}`);
    assert.ok(why && why.length > 10, `ALLOW ${file} ${what}: say why`);
    if (Array.isArray(types)) for (const t of types) assert.notEqual(D(t).icon, FALLBACK, `ALLOW ${file} ${what}: ${t}`);
    else if (types !== undefined) assert.equal(types, PEPE_SENDS);
  }
});

// module (resolved from the requiring file: "./ledger" in escrow/ is escrow/ledger) -> the functions that write a type, the names the
// scan's WRITERS read them under (lazy: called as NAME(), like ESC()), where they read those calls (in: [regex, said as]; all files when
// absent) and whether they read an inline require("...").fn(...)
const MODS = {
  ledger: { fns: ["post", "postOrThrow"], names: ["ledger", "L"], inline: true, in: [/^(?!escrow\/(?!ledger\.js$))/, "files outside escrow/ (and escrow/ledger.js)"] },
  "escrow/ledger": { fns: ["holdInTx", "refundInTx", "settleInTx", "grantInTx"], names: ["L", "esc"], lazy: ["ESC"] },
  autoescrow: { fns: ["credit"], names: ["autoescrow"], inline: true },
  funding: { fns: ["fundPayout", "fundPayoutEx", "queueClaim"], names: ["funding", "F"], inline: true },
  "casino/money": { fns: ["charge", "credit"], names: ["money"], in: [/^casino\//, "casino/"] },
  "capital/core": { fns: ["wallet"], names: ["C"], in: [/^capital\//, "capital/"] },
  pools: { fns: ["charge", "fund"], names: ["P", "pools"], inline: true },
  patroutes: { fns: ["charge"], names: ["P", "pools", "patroutes"], inline: true },
  "policy/budget": { fns: ["spendInTx"], names: ["B", "budget"], inline: true },
};
// writers the scan reads only as a bare call inside their own file: never exported, or another file could call them unread
const OWN = { feedstore: ["chargeFor", "refund"], likeness: ["payOut"], shop: ["move"], "lotto/service": ["refundPurchase"], "escrow/wagers": ["refundHold"],
  "casino/service": ["stake"] };
const resolveReq = (f, req) => path.posix.normalize(path.posix.join(path.posix.dirname(f), req)).replace(/\.js$/, "");
const reEsc = (s) => s.replace(/\$/g, "\\$");
/**
 * A writer module the scan can't see written through: required under a name it doesn't read (eagerly, lazily as NAME(), or
 * destructured), called where it doesn't read that writer, called inline where it reads no inline require - or an own-file writer exported.
 */
function aliasProblems(root) {
  const bad = [];
  for (const f of scanner.sourceFiles(root)) {
    const src = fs.readFileSync(path.join(root, f), "utf8");
    const code = scanner.codeMask(src);
    const re = /(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*(\(\s*\)\s*=>\s*)?require\(\s*["']((?:\.{1,2}\/)+[\w/.-]+)["']\s*\)/g;
    let m;
    while ((m = re.exec(src))) {
      if (code[m.index] === " ") continue;                                 // in a comment or a string
      const mod = resolveReq(f, m[3]), M = MODS[mod];
      if (!M) continue;
      if (m[1].startsWith("{")) {
        const got = m[1].slice(1, -1).split(",").map((x) => x.split(":")[0].trim());
        for (const fn of M.fns) if (got.includes(fn)) bad.push(`${f}: { ${fn} } = require(".../${mod}") - call it as ${M.names[0]}.${fn}(...) so the scan reads it`);
        continue;
      }
      const name = m[1], lazy = !!m[2], shown = name + (lazy ? "()" : "");
      for (const fn of M.fns) {
        if (!new RegExp(`(?<![\\w$.])${reEsc(name)}${lazy ? "\\s*\\(\\s*\\)" : ""}\\s*\\.\\s*${fn}\\s*\\(`).test(code)) continue;
        if (M.in && !M.in[0].test(f)) bad.push(`${f}: ${shown}.${fn}(...) - the scan reads require(".../${mod}")'s writers in ${M.in[1]} only`);
        else if (!(lazy ? M.lazy || [] : M.names).includes(name)) {
          bad.push(`${f}: ${shown}.${fn}(...) - require(".../${mod}") is read by the scan as ${[...M.names, ...(M.lazy || []).map((x) => x + "()")].join(" / ")} only`);
        }
      }
    }
    const inl = /require\(\s*["']((?:\.{1,2}\/)+[\w/.-]+)["']\s*\)\s*\.\s*([\w$]+)\s*\(/g;
    while ((m = inl.exec(src))) {
      if (code[m.index] === " ") continue;
      const mod = resolveReq(f, m[1]), M = MODS[mod];
      if (!M || !M.fns.includes(m[2])) continue;
      if (!M.inline || (M.in && !M.in[0].test(f))) bad.push(`${f}: require(".../${mod}").${m[2]}(...) - the scan doesn't read it there: call it as ${M.names[0]}.${m[2]}(...)`);
    }
  }
  for (const [mod, fns] of Object.entries(OWN)) {
    const file = path.join(root, mod + ".js");
    if (!fs.existsSync(file)) continue;
    const code = scanner.codeMask(fs.readFileSync(file, "utf8"));
    const at = code.search(/\bmodule\.exports\b/);
    for (const fn of fns) {
      if ((at >= 0 && new RegExp(`(?<![\\w$.])${fn}(?![\\w$])`).test(code.slice(at))) || new RegExp(`\\bexports\\.${fn}\\b`).test(code)) {
        bad.push(`${mod}.js exports ${fn}() - the scan reads its calls only inside ${mod}.js`);
      }
    }
  }
  return bad;
}
/** An INSERT INTO transactions / bonus_winners the scan didn't read. */
function insertProblems(root) {
  const res = scanner.scan(root);
  const bad = [];
  for (const f of scanner.sourceFiles(root)) {
    if (f === "ledger.js") continue;                     // post() itself
    const src = fs.readFileSync(path.join(root, f), "utf8");
    const n = (src.match(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(?:transactions|bonus_winners)\s*\(/gi) || []).length;
    const seen = res.filter((r) => r.file === f && /^INSERT/.test(r.writer)).length;
    if (seen !== n) bad.push(`${f}: ${n} INSERT INTO transactions / bonus_winners, the scan read ${seen}`);
    // a table name the scan can't read (a ${...} or a + concatenation) with a type column: it could be either table
    const dyn = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s*(?:\$\{[^}]*\}|["'`]\s*\+\s*[\w$.()]+\s*\+\s*["'`])\s*\(([^)]*)\)/gi;
    for (const d of src.matchAll(dyn)) if (/\btype\b/i.test(d[1])) bad.push(`${f}: an INSERT INTO a table the scan can't read, with a type column`);
  }
  return bad;
}

test("the scan can't be walked around: a writer module under another name, or an INSERT it didn't read, fails", () => {
  const fake = fs.mkdtempSync(path.join(tmp, "fake-walk-"));
  fs.writeFileSync(path.join(fake, "a.js"), [
    'const LG = require("./ledger");',
    'const { credit } = require("./autoescrow");',
    'const CC = require("../capital/core");        // read only: never a writer here',
    "async function a(uid, t) {",
    '  await LG.post(uid, 5, "zz hidden");',
    '  const sql = "INSERT INTO transactions (transactionId, userId, type, points) VALUES (?, ?, ?, ?)";',
    "  await runQuery(sql, [1, uid, t, 5]);",
    "  return CC.DEFAULT_CFG;",
    "}",
  ].join("\n"));
  // 1.99apu review: a lazy require, the escrow ledger under another name or inline, casino/money.js outside casino/, an exported own-file writer
  fs.mkdirSync(path.join(fake, "casino"));
  fs.writeFileSync(path.join(fake, "b.js"), [
    'const LG = () => require("./ledger");',
    'const E = require("./escrow/ledger");',
    'const ESC = () => require("./escrow/ledger");',
    'const money = require("./casino/money");',
    "async function b(uid) {",
    '  await LG().post(uid, 5, "zz lazy");',
    '  await E.holdInTx({ key: "k", reason: "zz escrow alias" });',
    '  await ESC().holdInTx({ key: "k", reason: "zz read: ESC()" });',
    '  await require("./escrow/ledger").settleInTx({ key: "k", payouts: [{ reason: "zz inline" }] });',
    '  await money.credit("k", uid, 5, "zz outside casino/");',
    '  await runQuery("INSERT INTO " + TBL + " (transactionId, userId, type, points) VALUES (?, ?, ?, ?)", ["i", uid, "zz concat", 5]);',
    "  await runQuery(`INSERT INTO ${TBL} (key, value) VALUES (?, ?)`, [1, 2]);       // a key / value table: no type column",
    "}",
  ].join("\n"));
  fs.writeFileSync(path.join(fake, "casino", "c.js"), 'const money = require("./money");\nasync function c(uid) { await money.credit("k", uid, 5, "zz read"); }\n');
  fs.writeFileSync(path.join(fake, "likeness.js"), "async function payOut(u, a, type) { return [u, a, type]; }\nmodule.exports = { payOut };\n");
  assert.deepEqual(aliasProblems(fake), [
    'a.js: LG.post(...) - require(".../ledger") is read by the scan as ledger / L only',
    'a.js: { credit } = require(".../autoescrow") - call it as autoescrow.credit(...) so the scan reads it',
    'b.js: LG().post(...) - require(".../ledger") is read by the scan as ledger / L only',
    'b.js: E.holdInTx(...) - require(".../escrow/ledger") is read by the scan as L / esc / ESC() only',
    'b.js: money.credit(...) - the scan reads require(".../casino/money")\'s writers in casino/ only',
    'b.js: require(".../escrow/ledger").settleInTx(...) - the scan doesn\'t read it there: call it as L.settleInTx(...)',
    "likeness.js exports payOut() - the scan reads its calls only inside likeness.js",
  ]);
  assert.deepEqual(insertProblems(fake), ["a.js: 1 INSERT INTO transactions / bonus_winners, the scan read 0",
    "b.js: an INSERT INTO a table the scan can't read, with a type column"]);
  // and the site itself
  assert.deepEqual(aliasProblems(repo), []);
  assert.deepEqual(insertProblems(repo), []);
});
