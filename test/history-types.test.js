// history-types.test.js — 1.99apu: every transaction type the site or Pepe writes reads as a real line in the PAT history
// (history.js describe(): a category, an icon and a sentence) - never the "🛠️ Admin & other" fallback ("•" + the raw type).
// The bug: the site's own blackjack (casino/service.js) writes "blackjack bet", "blackjack double", ... with spaces, the rules only
// knew Pepe's "blackjack-bet" / "blackjack wager" - so the site's blackjack (and a long tail of other types) landed in "Admin & other".
//
//   SWEEP   one made-up example per shape a read-only sweep of the fallback found (no real names, pads or ids) -> its category
//   PEPE    what Pepe (and the Discord / Twitch bots) send into the site's transactions, read from the bot's source -> its category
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
  // decided "admin"; reserve-loan moved to the casino's loans: it is repaid as "loan-repayment", a casino row (history.js)
  ["reserve-loan", "casino"],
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
  ["challenge-cancel-refund", "games"], ["challenge-restart-refund", "games"],
  ["bounty-post", "games"], ["bounty-add", "games"], ["bounty-win", "games"], ["bounty-refund-reversal", "games"],
  ["bounty-cancel-refund", "games"], ["bounty-expired-refund", "games"], ["bounty-late-refund", "games"], ["bounty-recovery-refund", "games"],
  ["Wager", "games"], ["Winnings", "games"],
  ["autoclip", "pepe"], ["autoclip-refund", "pepe"], ["command-ask", "pepe"], ["command-imagine", "pepe"], ["command-imagine-refund", "pepe"],
  ["command-camroast", "pepe"], ["music-queue", "pepe"], ["music-queue-refund", "pepe"], ["sponsor", "pepe"], ["dj-shoutout", "pepe"],
  ["dj-shoutout-orphan-refund", "pepe"], ["soundboard Kazoo solo", "pepe"], ["soundboard-refund", "pepe"],
  ["voice-frog", "pepe"], ["voice-unlock-frog", "pepe"], ["voice-refund-frog", "pepe"],
  ...PEPE_COMMANDS.map((c) => [`${c}-refund`, "pepe"]),
  ["sheetregen-refund", "heist"], ["avatarregen-refund", "heist"], ["gangcreate-refund", "heist"], ["heat_reduce-refund", "heist"], ["spin-refund", "wheel"],
  ["heist-buyin", "heist"], ["heist-gear", "heist"], ["heist-refund", "heist"], ["heist-vault", "heist"], ["heist-bail", "heist"],
  ["heist-lawyer", "heist"], ["heist-convoy", "heist"], ["store-score", "heist"], ["sheet-regen", "heist"], ["avatar-regen", "heist"],
  ["gang-create", "heist"], ["gang-deposit", "heist"], ["turf-claim", "heist"], ["turf-claim-refund", "heist"], ["turf-invade", "heist"],
  ["turf-invade-loot", "heist"], ["turf-invade-refund", "heist"], ["turf-bounty", "heist"],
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
  ["loan-principal", "casino"], ["loan-received", "casino"], ["loan-repayment", "casino"], ["loan-cancel-refund", "casino"],
  ["loan-declined-refund", "casino"], ["loan-expired-refund", "casino"], ["loan-recovery-refund", "casino"],
  ["cosmetic-buy", "shop"], ["cosmetic-gift", "shop"], ["cosmetic-listing", "shop"], ["cosmetic-sale", "shop"], ["cosmetic-refund", "shop"],
  ["cosmetic-recovery-refund", "shop"],
  ["donation", "rewards"], ["donation-refund", "rewards"],
  ["fine", "admin"], ["modfine", "admin"], ["modfine-refund", "admin"], ["automod-fine", "admin"], ["automod-fine-refund", "admin"],
  ["camfrog-merge", "admin"], ["stash-deposit", "admin"], ["stash-deposit-refund", "admin"], ["stash-recovery-refund", "admin"],
  ["pad vault deposit", "admin"], ["roomvault-refund", "admin"],
  ["casino-replay", "admin"], ["replay-ask", "admin"], ["payout-rehearsal", "admin"], ["treasury-stagetest", "admin"], ["roomvault-refund-stagetest", "admin"],
  ["discord-raffle", "rewards"], ["discord-casino", "rewards"], ["discord-levelup", "rewards"], ["twitch-raffle", "rewards"], ["twitch-channelpoints", "rewards"],
];

test("the bug: the site's blackjack and hold'em rows are Casino, not Admin & other", () => {
  for (const [type, text] of [["blackjack bet", "Blackjack bet"], ["blackjack double", "Blackjack double"], ["blackjack split", "Blackjack split"],
    ["blackjack insurance", "Blackjack insurance"], ["blackjack autobet", "Blackjack bet (autobet)"],
    ["blackjack refund (left the table)", "Blackjack bet refunded (left the table)"], ["blackjack refund (copy)", "Blackjack bet refunded (copy)"],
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
  assert.equal(D("donation", -1000).text, "Donated PAT to a vault (!donate)");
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
  assert.equal(h.items.find((i) => i.transactionId === "t5").text, "Chat activity reward");
  assert.equal(h.totals.admin.n, 1);
  assert.equal(h.items.find((i) => i.transactionId === "t6").icon, "🗑️");
  const only = await history.forUser("u-alice", { period: "all", cat: "casino" });
  assert.deepEqual(only.items.map((i) => i.transactionId).sort(), ["t1", "t2", "t3", "t4"]);
});
