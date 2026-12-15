// history.js — a readable PAT transaction history (Pepe 1.68).
//
// The transactions table stores terse machine types ("Wager: Gold Spin", "bonus win", "heist-gear",
// "tip sent"...). This turns each row into a sentence a person understands ("Spun the gold wheel",
// "Sent 50,000 PAT to bob", "Cracked a vault on a heist"), with an icon and a category, and joins in
// what it needs: the real reason behind a "bonus win" (bonus_winners.type) and the other person on
// a tip (the new transactions.counterparty column; older tips are paired by time + amount).
const { runQuery, getQuery } = require("./dbUtils");

const ready = Promise.all([
  runQuery("ALTER TABLE transactions ADD COLUMN counterparty TEXT").catch(() => {}),
  runQuery("ALTER TABLE transactions ADD COLUMN note TEXT").catch(() => {}),     // web-tip message (1.99x)
]);

const CATS = {
  wheel: "🎡 Wheel", casino: "🎰 Casino", loans: "💳 Loans & repayments", heist: "🥷 Heists & turf", games: "🥊 Games & fights",
  tips: "💸 Tips", shop: "🛍️ Shop & prizes", pepe: "🐸 Pepe commands", rewards: "🏅 Rewards & bonuses",
  admin: "🛠️ Admin & other",
};

const nice = (s) => String(s || "").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const game = (s) => (/^tournament$/i.test(s) ? "tournament" : "Sit & Go");               // casino/mtt.js + casino/tourney.js types
const redirected = (s) => (s ? " (redirected)" : "");     // an owner's redirect of an owed payout / refund (casino/owed.js, owedbook.js)
// a refund's reason word: "bounty-expired-refund" -> " (expired)"; the few internal words a member wouldn't read right are reworded
// (casino/retire.js "copy": a table copied from another database, retired at boot)
const WHYS = { noshow: "no-show", cancel: "cancelled", copy: "table moved" };
const why = (s) => (s ? ` (${WHYS[String(s).toLowerCase()] || nice(s)})` : "");
// premium.js: "<emoji> <tier> buy|gift|contribution|renewal: p/<pad> | u/<user> | your Season Pass"
const premium = (tier, m) => {
  const what = m[2] === "your Season Pass" ? "" : `: ${m[2]}`;
  return ({ buy: `Bought ${tier}`, gift: `Gifted ${tier}`, contribution: `Chipped in to ${tier}`, renewal: `${tier} renewed` })[m[1]] + what;
};

// [regex on the type, category (or a function of the row: one type that means two things by its sign), icon,
// text(amount, match, row)] - first match wins. 1.99apu: every type the site or Pepe writes
// needs one (a new type falls to "Admin & other" with "•" and the raw type): test/history-types.test.js scans the site's writers
// (ledger.post, the casino / escrow / capital / funding helpers, INSERT INTO transactions...) and lists Pepe's, and fails on one.
const RULES = [
  [/^Wager: (Gold|Public) Spin$/i, "wheel", "🎡", (a, m) => `Spun the ${m[1].toLowerCase()} wheel`],
  [/^Reward: (Gold|Public) Spin$/i, "wheel", "🎡", (a, m) => a > 0 ? `Won ${a.toLocaleString()} PAT on the ${m[1].toLowerCase()} wheel` : `Spun the ${m[1].toLowerCase()} wheel — no prize`],
  [/^Jackpot Win$/i, "wheel", "💥", (a) => `Hit the wheel JACKPOT`],
  [/^Jackpot Win \(partial\)$/i, "wheel", "💥", () => `Won a share of the wheel jackpot`],
  [/^Jackpot Near Miss$/i, "wheel", "😬", () => `Wheel jackpot near miss`],
  [/^purchase of \+?100 Daily Gold Spins$/i, "shop", "🎡", () => `Bought +100 daily gold spins`],
  [/^wheel prize shortfall$/i, "wheel", "🎡", () => `Wheel prize top-up`],
  [/^tip sent$/i, "tips", "💸", (a, m, r) => r.cp ? `Tipped` : `Tipped someone`, ""],
  [/^tip received$/i, "tips", "💰", (a, m, r) => r.cp ? `Tip from` : `Tip from someone`, ""],
  // 1.99ajn padppl 🎁 gifts to frog names (veilgift.js): the sender's row never names anyone (its note is the frog name); the recipient's
  // names the sender (their own history only); never paired with each other (the old tips' pairing reads tip rows only)
  [/^gift sent$/i, "tips", "🎁", () => `Gift to a frog name`, ""],
  [/^gift accepted$/i, "tips", "🎁", (a, m, r) => r.cp ? `Gift from` : `Gift accepted`, ""],
  [/^gift returned$/i, "tips", "🎁", () => `Gift returned (not accepted)`, ""],
  [/^jackpot-donation$/i, "casino", "🎰", () => `Donated to the casino jackpot`],
  [/^roulette bet$/i, "casino", "🛞", () => "Roulette bet"],
  [/^roulette payout( \(redirected\))?$/i, "casino", "🛞", (a, m) => "Roulette winnings" + redirected(m[1])],
  [/^roulette refund(?: \(([^)]+)\))?$/i, "casino", "↩️", (a, m) => "Roulette bet refunded" + (m[1] ? " (" + m[1] + ")" : "")],
  [/^(blackjack wager|blackjack-bet|blackjack-autobet)$/i, "casino", "🂡", () => `Blackjack bet`],
  [/^blackjack-(double|split|insurance)$/i, "casino", "🂡", (a, m) => `Blackjack ${m[1]}`],
  [/^(blackjack payout|blackjack-payout)( \(redirected\))?$/i, "casino", "🂡", (a, m) => `Blackjack winnings` + redirected(m[2])],
  [/^blackjack-restart-refund$/i, "casino", "↩️", () => `Blackjack bet refunded (restart)`],
  [/^holdem-buyin$/i, "casino", "♠️", () => `Bought into hold'em`],
  [/^holdem-(cashout|restart-refund)$/i, "casino", "♠️", () => `Cashed out of hold'em`],
  // 1.99apu: the site's own tables (casino/service.js, holdem.js, mtt.js, tourney.js, retire.js) write their types with spaces -
  // "blackjack bet", "blackjack refund (left the table)", "holdem buy-in", "sit & go entry" - and an owner's redirect of an owed
  // payout / refund adds " (redirected)"; none of them matched the hyphenated rules above, so they all fell to "Admin & other"
  [/^blackjack (bet|autobet)$/i, "casino", "🂡", (a, m) => (/autobet/i.test(m[1]) ? `Blackjack bet (autobet)` : `Blackjack bet`)],
  [/^blackjack (double|split|insurance)$/i, "casino", "🂡", (a, m) => `Blackjack ${m[1].toLowerCase()}`],
  [/^blackjack refund(?: \(([^)]+)\))?$/i, "casino", "↩️", (a, m) => `Blackjack bet refunded` + why(m[1])],
  [/^holdem buy-in$/i, "casino", "♠️", () => `Bought into hold'em`],
  [/^holdem cash-out( \(redirected\))?$/i, "casino", "♠️", (a, m) => `Cashed out of hold'em` + redirected(m[1])],
  [/^holdem payout( \(redirected\))?$/i, "casino", "♠️", (a, m) => `Hold'em winnings` + redirected(m[1])],
  [/^holdem refund(?: \(([^)]+)\))?$/i, "casino", "↩️", (a, m) => `Hold'em buy-in refunded` + why(m[1])],
  [/^(tournament|sit & go) entry$/i, "casino", "♠️", (a, m) => `Entered a ${game(m[1])}`],
  [/^(tournament|sit & go) prize( \(redirected\))?$/i, "casino", "🏆", (a, m) => `Won a ${game(m[1])} prize` + redirected(m[2])],
  [/^tournament guarantee$/i, "casino", "🏆", () => `Won a tournament prize (from its guarantee)`],
  [/^(tournament|sit & go) refund( \(redirected\))?$/i, "casino", "↩️", (a, m) => `${cap(game(m[1]))} entry refunded` + redirected(m[2])],
  [/^sit & go cancelled$/i, "casino", "↩️", () => `Sit & Go called off - entry refunded`],
  [/^lotto-tickets$/i, "casino", "🎟️", () => `Bought lotto tickets`],
  [/^lotto-jackpot$/i, "casino", "🎰", () => `Won the LOTTO JACKPOT`],
  [/^lotto-(\d)(pb)?$/i, "casino", "🎟️", (a, m) => `Lotto prize (${m[1]}${m[2] ? " + Pepe Ball" : ""})`],
  [/^lotto-.*refund$/i, "casino", "↩️", () => `Lotto tickets refunded`],
  [/^bingo-cards$/i, "casino", "🔢", () => `Bought bingo cards`],
  [/^bingo-(line|blackout|rollover)$/i, "casino", "🔢", (a, m) => `Won bingo (${m[1]})`],
  [/^bingo-false-call$/i, "casino", "🔢", () => `Bingo false-call penalty`],
  // before Pepe 1.99d a bingo restart refunded every "B..." hold, live bounty pots too (taken back as "bounty-refund-reversal")
  [/^bingo-restart-refund$/i, "casino", "↩️", () => `Refunded at a bingo restart`],
  [/^wager-stake$/i, "casino", "🤝", () => `Put up a wager`, "vs"],
  [/^wager-win$/i, "casino", "🤝", () => `Won a wager`, "vs"],
  [/^loan-principal$/i, "loans", "💳", () => `Lent PAT`, "to"],
  [/^bounty-post$/i, "games", "🎯", () => `Posted a bounty`],
  [/^bounty-add$/i, "games", "🎯", () => `Chipped in to a bounty`],
  [/^bounty-win$/i, "games", "🎯", () => `Collected a bounty`, "from"],
  [/^stash-deposit$/i, "admin", "🔐", () => `Moved PAT into a personal vault`],
  [/^stash-withdraw$/i, "admin", "🔐", () => `Took PAT out of a personal vault`],
  [/^stash-(deposit|recovery)-refund$/i, "admin", "↩️", () => `Vault deposit refunded`],
  // PO-0b (a): a payout / refund for a personal vault its owner already closed is paid to the owner's wallet (stashes.closedCredit)
  [/^stash-closed-credit$/i, "admin", "🔐", () => `Paid to your wallet - the personal vault it was for is closed`],
  [/^loan-received$/i, "loans", "💳", () => `Borrowed PAT`, "from"],
  [/^loan-repayment$/i, "loans", "💳", (a, m, r) => r.points < 0 ? `Repaid a loan` : `Loan repayment`, (r) => r.points < 0 ? "to" : "from"],
  [/^market-stake$/i, "casino", "🔮", () => `Bet on a prediction market`],
  [/^market-win$/i, "casino", "🔮", () => `Won a prediction market bet`],
  // 1.99ka: an admin re-settled a market (pepe_mktresettle): the wrong payout taken back, the right one paid
  [/^market-win \(re-settled\)$/i, "casino", "🔮", () => `Won a prediction market bet (re-settled)`],
  [/^market-resettle-clawback$/i, "casino", "⚖️", () => `Market payout taken back (re-settled)`],
  [/^market-resettle-undo$/i, "casino", "↩️", () => `Market re-settle undone - payout returned`],
  // 1.99apu: the site's markets (capital/markets.js) and the Federal Reserve's loans (capital/reserve.js). Every loan row - player
  // loans (escrow/loans.js, Pepe's pepe_loan), a Reserve loan and its "loan-repayment", a loan's refunds - has its own
  // "Loans & repayments" category (owner's call), never the casino's or "Admin & other"
  [/^market-buy$/i, "casino", "🔮", () => `Bought prediction market shares`],
  [/^market-sell$/i, "casino", "🔮", () => `Sold prediction market shares`],
  [/^market-refund$/i, "casino", "↩️", () => `Prediction market bet refunded`],
  [/^reserve-loan$/i, "loans", "💳", () => `Borrowed PAT from the Federal Reserve`],
  // a loan's held PAT given back - an offer declined / cancelled / expired, or any loan hold refunded after a restart ("recovery"):
  // "loan-declined-refund" -> "Loan PAT returned (declined)"
  [/^loan-(?:([\w-]+)-)?refund$/i, "loans", "↩️", (a, m) => `Loan PAT returned` + why(m[1])],
  [/^loan-/i, "loans", "💳", (a, m, r) => cap(nice(r.type))],
  [/^heist-buyin$/i, "heist", "🥷", () => `Joined a heist`],
  [/^heist-gear$/i, "heist", "🧰", () => `Bought heist gear`],
  [/^heist-vault$/i, "heist", "🔓", () => `Heist loot / cracked a vault`],
  [/^heist-bail$/i, "heist", "🏃", () => `Bailed out of a heist with the loot`],
  [/^heist-lawyer$/i, "heist", "⚖️", () => `Lawyer saved some heist loot`],
  [/^heist-escape$/i, "heist", "🚪", () => `Escaped a heist with the loot`],
  [/^heist-convoy$/i, "heist", "🚚", () => `Took a convoy`],
  [/^store-score$/i, "heist", "🏪", () => `Store heist score`],
  [/^(sheet-regen)$/i, "heist", "🎲", () => `Re-rolled heist character sheet`],
  [/^avatar-regen$/i, "heist", "🖼️", () => `Re-rolled avatar`],
  [/^turf-claim(-refund)?$/i, "heist", "🗺️", (a, m) => m[1] ? `Turf claim buy-in refunded` : `Turf claim buy-in`],
  [/^turf-invade(-refund|-loot)?$/i, "heist", "⚔️", (a, m) => m[1] === "-loot" ? `Turf war loot` : m[1] ? `Raid buy-in refunded` : `Joined a turf raid`],
  [/^turf-stake-refund$/i, "heist", "↩️", () => `Turf stake refunded`],   // 1.99apu: Pepe's turf season release (pepe_turfseason)
  [/^turf-bounty$/i, "heist", "🎯", () => `Most-wanted bounty`],
  [/^gang-(create|deposit|withdraw|disband)$/i, "heist", "🎩", (a, m) => ({ create: "Founded a gang", deposit: "Deposited to gang treasury", withdraw: "Withdrew from gang treasury", disband: "Gang disbanded — treasury share" })[m[1].toLowerCase()]],
  [/^Duel wager$/i, "games", "⚔️", () => `Duel stake`, "vs"],
  [/^Duel winnings$/i, "games", "⚔️", () => `Won a duel`, "vs"],
  [/^Duel refund$/i, "games", "↩️", () => `Duel stake refunded`],
  [/^brawl-stake$/i, "games", "🥊", () => `Brawl stake`, "vs"],
  [/^brawl-win$/i, "games", "🥊", () => `Won a brawl`, "vs"],
  [/^arena-buyin$/i, "games", "🏟️", () => `Arena buy-in`],
  [/^arena-win$/i, "games", "🏟️", () => `Won the arena`],
  [/^showdown-(buyin|win|bullseye|refund)$/i, "games", "🎯", (a, m) => ({ buyin: "Showdown buy-in", win: "Won a showdown", bullseye: "Showdown bullseye bonus", refund: "Showdown refunded" })[m[1].toLowerCase()]],
  [/^trivia-(buyin|payout|refund)$/i, "games", "🧠", (a, m) => ({ buyin: "Trivia buy-in", payout: "Won trivia", refund: "Trivia refunded" })[m[1].toLowerCase()]],
  [/^pictionary-win$/i, "games", "🖼️", () => `Won a Pictionary round`],
  [/^voice-unlock-(.+)$/i, "pepe", "🗣️", (a, m) => `Unlocked Pepe's ${m[1]} voice`],
  [/^voice-royalty/i, "pepe", "🗣️", () => `Voice royalty`],
  [/^voice-refund-(.+)$/i, "pepe", "↩️", (a, m) => `Pepe's ${m[1]} voice refunded`],      // 1.99apu: Pepe's _refund_pat (was "Used Pepe's refund-<v> voice")
  [/^voice-(.+)$/i, "pepe", "🗣️", (a, m) => `Used Pepe's ${m[1]} voice`],
  [/^sponsor$/i, "pepe", "📺", () => `Sponsored the room`],
  [/^(music-queue|queue)$/i, "pepe", "🎵", () => `Queued a song`],
  [/^autoclip(-refund)?$/i, "pepe", "📹", (a, m) => m[1] ? `Autoclip refunded` : `Prepaid autoclips`],
  [/^(ask|roast|look|imagine|chart|video|clip|snap|topic|remind|relay|say|music|web|epstein|camsurcharge|micsurcharge)(-refund)?$/i,
   "pepe", "🐸", (a, m) => `!${m[1].toLowerCase()}${m[2] ? " refunded" : ""}`],
  // 1.99apu: Pepe's _refund_pat ("<command>-refund") for the rest of his priced commands, his web job refunds ("command-imagine-refund")
  [/^(clipmic|shoutout|sponsor|soundboard|xp)-refund$/i, "pepe", "↩️", (a, m) => ({ shoutout: "DJ shout-out refunded", xp: "Bonus XP refunded" })[m[1].toLowerCase()] ||
    `!${m[1].toLowerCase()} refunded`],
  [/^(sheetregen|avatarregen|gangcreate|heat_reduce)-refund$/i, "heist", "↩️", (a, m) => ({ sheetregen: "Heist sheet re-roll", avatarregen: "Avatar re-roll",
    gangcreate: "Gang founding", heat_reduce: "Heat reduction" })[m[1].toLowerCase()] + " refunded"],
  [/^spin-refund$/i, "wheel", "↩️", () => `Wheel spin refunded`],
  [/^command-([\w-]+)-refund$/i, "pepe", "↩️", (a, m) => `!${m[1].toLowerCase()} refunded`],
  [/^command-camroast$/i, "pepe", "🔥", () => `!camroast`],
  [/^command-(\w+)$/i, "pepe", "🐸", (a, m) => ({ camsurcharge: "-cam surcharge", micsurcharge: "-mic surcharge" })[m[1].toLowerCase()] || `!${m[1].toLowerCase()}`],
  [/^(music-queue|queue)-refund$/i, "pepe", "↩️", () => `Song queue refunded`],
  [/^soundboard (.+)$/i, "pepe", "🔊", (a, m) => `Played "${m[1]}" on the soundboard`],     // Pepe's !sb (pepe_soundboard: "soundboard <label>")
  [/^dj-shoutout$/i, "pepe", "📣", () => `DJ shout-out`],
  // Pepe's shout-out refunds (pepe_patter _shoutout_refund): "-orphan-refund", and "-expired" / "-cancel" with no "-refund"
  [/^dj-shoutout-(?:(?:[\w-]+-)?refund|(expired|cancel))$/i, "pepe", "↩️", (a, m) => (m[1] ? ({ expired: "DJ shout-out refunded (the DJ didn't get to it)",
    cancel: "DJ shout-out cancelled - refunded" })[m[1].toLowerCase()] : `DJ shout-out refunded`)],
  [/^💬 chat quote$/u, "pepe", "💬", () => `Clipped a chat quote`],   // quotes.js: the Live tab's ✂️ Clip chat (or Pepe's) - like !clip
  // 1.99apu likeness.js: a subject's cut of the paid commands that used their cam / mic / words / voice (the voice-royalty family),
  // released daily in batches - the batch id is never shown
  [/^🪞 likeness royalties \(.+\)$/u, "pepe", "🪞", () => `Likeness royalties - your cam, mic, words or voice in paid commands`],
  [/^🗣\u{FE0F}? voice unlock: (.+)$/u, "pepe", "🗣️", (a, m) => `Unlocked the ${m[1]} voice`],
  [/^🗣\u{FE0F}? voice deleted by its owner - half your unlock back \(.+\)$/u, "pepe", "↩️", () => `Half your voice unlock back - its owner deleted the voice`],
  [/^camfrog-trivia$/i, "games", "🧠", () => `Trivia`],
  [/^heist-(round|win)$/i, "heist", "🥷", () => `Heist loot`],
  [/^heist-refund$/i, "heist", "↩️", () => `Heist buy-in refunded`],
  [/^turf-wages$/i, "heist", "🎩", () => `Gang wages`],
  [/^(brawl|arena)-refund$/i, "games", "↩️", (a, m) => `${cap(m[1])} stake refunded`],
  [/^Poker Buy-in$/i, "casino", "♠️", () => `Bought into poker`],
  // ── 1.99apu: the rest of what the site and Pepe write (a prod sweep of the "Admin & other" fallback + test/history-types.test.js).
  // Bounties, Room Wars, mic challenges and cosmetics come BEFORE the catch-all "-refund" rule below, which reads any of them as casino.
  [/^bounty-refund-reversal$/i, "games", "🎯", () => `Bounty refund reversed - your stake is back in the bounty`],
  [/^bounty-(?:([\w-]+)-)?refund$/i, "games", "↩️", (a, m) => `Bounty stake refunded` + why(m[1])],
  [/^room-raid-buyin$/i, "heist", "⚔️", () => `Room Wars raid buy-in`],
  [/^room-(?:raid|war-([\w-]+))-refund$/i, "heist", "↩️", (a, m) => `Room Wars buy-in refunded` + why(m[1])],
  [/^room-wars$/i, "heist", "⚔️", () => `Room Wars payout`],
  [/^room-wars-disband$/i, "heist", "🎩", () => `Room Wars gang disbanded - treasury share`],
  [/^room-war-bounty$/i, "heist", "🎯", () => `Room Wars bounty`],
  [/^rw-rehearsal(-return)?$/i, "heist", "⚔️", (a, m) => m[1] ? `Room Wars rehearsal payout taken back` : `Room Wars rehearsal payout`],
  [/^convoy-hijack-buyin$/i, "heist", "🚚", () => `Joined a convoy hijack`],
  [/^convoy-hijack-(buyin-back|refund)$/i, "heist", "↩️", () => `Convoy hijack buy-in returned`],
  [/^convoy-hijack$/i, "heist", "🚚", () => `Convoy hijack loot`],
  [/^heist-market-buy$/i, "heist", "🏪", () => `Bought an item on the heist market`],
  [/^heist-market-sale$/i, "heist", "🏪", () => `Sold an item on the heist market`],
  [/^heist-market-refund$/i, "heist", "↩️", (a, m, r) => r.points < 0 ? `Heist market sale undone` : `Heist market purchase refunded`],
  [/^heist-pawn$/i, "heist", "🏪", () => `Pawned an item to the heist market`],
  [/^challenge-(stake|entry)$/i, "games", "🎤", (a, m) => /entry/i.test(m[1]) ? `Entered a mic challenge` : `Mic challenge stake`],
  [/^challenge-pot$/i, "games", "🎤", () => `Won a mic challenge pot`],
  [/^challenge-(?:([\w-]+)-)?refund$/i, "games", "↩️", (a, m) => (/^entry$/i.test(m[1] || "") ? `Mic challenge entry fee refunded` : `Mic challenge stake refunded` + why(m[1]))],
  [/^pvp-(?:([\w-]+)-)?refund$/i, "games", "↩️", (a, m) => `Duel / brawl stake refunded` + why(m[1])],
  [/^cosmetic-(buy|gift|listing)$/i, "shop", "🎨", (a, m) => ({ buy: "Bought a cosmetic", gift: "Gifted a cosmetic", listing: "Bought a cosmetic from a player" })[m[1].toLowerCase()]],
  [/^cosmetic-sale$/i, "shop", "🎨", () => `Sold a cosmetic`],
  [/^cosmetic-(?:recovery-)?refund$/i, "shop", "↩️", () => `Cosmetic purchase refunded`],
  [/^raffle tickets R(\d+)$/i, "games", "🎫", (a, m) => `Bought raffle tickets (R${m[1]})`],
  [/^raffle refund R(\d+)$/i, "games", "↩️", (a, m) => `Raffle tickets refunded (R${m[1]})`],
  [/^raffle prize back R(\d+)$/i, "games", "↩️", (a, m) => `Raffle prize returned (R${m[1]})`],
  [/^raffle prize item$/i, "games", "🎫", () => `Paid for a raffle's prize item`],
  [/^raffle prize$/i, "games", "🎫", (a, m, r) => r.points < 0 ? `Put up a raffle prize` : `Won a raffle prize`],
  [/^raffle ticket sales$/i, "games", "🎫", () => `Raffle ticket sales`],
  [/^(Wager|Winnings)$/, "games", "⚔️", (a, m) => m[1] === "Wager" ? `Put up a stake` : `Winnings`],   // Pepe's /api/wager defaults
  [/^💸 room payout \((.+?)\) p\/(.+)$/u, "rewards", "💸", (a, m) => `Pad payout (${m[1]}) from p/${m[2]}`],   // recipe.js
  [/^pad owner royalties( \(final\))?: (.+)$/i, "rewards", "👑", (a, m) => `Pad owner royalties${m[1] ? " (final)" : ""}: ${m[2]}`],
  [/^🎤 mic challenge prize(?: p\/(.+))?$/u, "rewards", "🎤", (a, m) => `Mic challenge prize` + (m[1] ? ` on p/${m[1]}` : "")],   // challengepay.js: a score prize
  [/^🚀 Pad welcome: p\/(.+)$/u, "rewards", "🚀", (a, m) => `Pad welcome bonus: p/${m[1]}`],   // launchpad.js (paid from the incentive budget)
  [/^Level (\d+) milestone$/i, "rewards", "⬆️", (a, m) => `Level ${m[1]} milestone reward`],
  [/^levelup$/i, "rewards", "⬆️", () => `Level-up reward`],
  [/^activity-reward$/i, "rewards", "💬", () => `Daily activity reward (chat + mic)`],   // Pepe's monetary tick: chat lines + mic minutes
  [/^bonus win$/i, "rewards", "🎁", () => `Bonus`],   // a "bonus win" with no bonus_winners row to say what it was for
  [/^Claimed: PAT earned in chat$/i, "rewards", "⏳", () => `Claimed the PAT you earned in chat`],   // autoescrow.js
  [/^reward$/i, "rewards", "🎁", () => `Reward`],     // pools.js: a pool payout that named no type
  // donationpromo.js reverseDonation: a card refund AND a dispute write this type (the row's note says which)
  [/^donation-reversal$/i, "rewards", "💳", () => `Card donation reversed - its PAT taken back`],
  [/^donation-restored$/i, "rewards", "💖", () => `Donation dispute closed in your favour - PAT back`],
  // Pepe's !donate refunded (pepe_donate: the gift didn't go through) - with its debit in "Admin & other" (owner's call)
  [/^donation-refund$/i, "admin", "↩️", () => `Donation (!donate) refunded - your PAT is back`],
  [/^🔊 soundboard: (.+)$/u, "shop", "🔊", (a, m) => `Bought the ${m[1]} soundboard`],   // soundboards.js
  [/^🧸 sticker pack gift: (.+) for (\S+)$/u, "shop", "🧸", (a, m) => `Gifted the ${m[1]} sticker pack to ${m[2]}`],
  [/^🧸 sticker pack( gift)?: (.+)$/u, "shop", "🧸", (a, m) => (m[1] ? `Gifted the ${m[2]} sticker pack` : `Bought the ${m[2]} sticker pack`)],
  [/^📺 Prime Time (buy|gift|contribution|renewal): (.+)$/u, "shop", "📺", (a, m) => premium("Prime Time", m)],
  [/^💎 Prime Time Plus (buy|gift|contribution|renewal): (.+)$/u, "shop", "💎", (a, m) => premium("Prime Time Plus", m)],
  [/^🎟\u{FE0F}? Season Pass (buy|gift|contribution|renewal): (.+)$/u, "shop", "🎟️", (a, m) => premium("Season Pass", m)],
  [/^🚀 boost p\/(.+)$/u, "shop", "🚀", (a, m) => `Boosted p/${m[1]}`],   // boosts.js
  [/^🎨 pad cosmetic: (.+) p\/(.+)$/u, "shop", "🎨", (a, m) => `Bought ${m[1]} for p/${m[2]}`],   // padcosmetics.js
  [/^🎁 pad cosmetic gift: (.+) p\/(.+)$/u, "shop", "🎁", (a, m) => `Gifted ${m[1]} to p/${m[2]}`],
  [/^🧱 new pad p\/(.+)$/u, "shop", "🧱", (a, m) => `Made a new pad: p/${m[1]}`],   // padcreate.js
  [/^📣 homepage banner hold: (.+)$/u, "shop", "📣", (a, m) => `Booked the homepage banner: ${m[1]}`],   // banner.js
  [/^📣 homepage banner refund: (.+)$/u, "shop", "↩️", (a, m) => `Homepage banner refunded: ${m[1]}`],
  [/^stage (slot|feature) hold \((\d+) min max\)$/i, "shop", "🎬", (a, m) => (/slot/i.test(m[1]) ? `Booked a stage slot` : `Paid to be featured on stage`) + ` (up to ${m[2]} min)`],
  [/^stage (slot|feature) refund \((.+)\)$/i, "shop", "↩️", (a, m) => `Stage ${m[1].toLowerCase()} refund (${m[2]})`],   // mainstage.js
  [/^store refund: (.+?) \(order #\d+\)$/i, "shop", "↩️", (a, m) => `Refunded a store order: ${m[1]}`],   // shop.js: the store owner's side
  [/^store sale \(raffle prize\)$/i, "shop", "🛍️", () => `Store sale: a raffle's prize item`],
  [/^feed (post|crosspost) \S+ refund \(not posted\)$/i, "shop", "↩️", (a, m) => (/cross/i.test(m[1]) ? `Cross-post refunded (not posted)` : `Feed post refunded (not posted)`)],
  [/^feed (post|crosspost) \S+$/i, "shop", "📝", (a, m) => (/cross/i.test(m[1]) ? `Cross-posted to the feed` : `Posted to the feed`)],
  [/^creator (subscription|unlock|refund|earnings|clawback)$/i, "shop", "⭐", (a, m) => ({ subscription: "Subscribed to a creator", unlock: "Unlocked a creator post",
    refund: "Creator purchase refunded", earnings: "Creator earnings", clawback: "Creator earnings taken back (a refund)" })[m[1].toLowerCase()]],
  [/^command$/i, "pepe", "🐸", () => `Paid command`],   // pools.js: a charge that named no reason
  [/^account-deleted$/i, "admin", "🗑️", () => `Account deleted - its balance was moved out`],   // accountdelete.js: by the account_deleted PAT Routing row
  [/^bot account cleanup$/i, "admin", "🧹", () => `Bot account cleaned up - its balance went to the Federal Reserve`],   // tools/bot-account-cleanup.js
  [/^fine: (.+)$/i, "admin", "⚖️", (a, m) => `Fined: ${m[1]}`],   // a one-off admin fine with its reason
  [/^pad vault deposit$/i, "admin", "🏦", () => `Moved PAT into a pad vault`],   // Pepe's pad vault deposit (escrow RV), like stash-deposit
  [/^roomvault-refund$/i, "admin", "↩️", () => `Pad vault deposit refunded`],
  // escrow/ledger.js (and Pepe's escrow): a hold - or a settle payout - that named no reason
  [/^escrow$/i, "admin", "🔒", (a, m, r) => (r.points < 0 ? `PAT held in escrow` : `Paid out of escrow`)],
  [/^escrow-refund$/i, "admin", "↩️", () => `Escrow hold returned`],
  [/^[\w-]+-(cancel|expired|declined|void|late|deadline|recovery|settle)-refund$/i, "casino", "↩️", (a, m, r) => cap(nice(r.type))],
  [/^store sale: (.+?) to (\S+)/i, "shop", "🛍️", (a, m) => `Sold ${m[1]} to ${m[2]}`],
  [/^shop purchase: (.+?) \(order #\d+\)$/i, "shop", "🛍️", (a, m) => `Ordered ${m[1]} in the shop`],
  [/^shop sale: (.+?) to (\S+)/i, "shop", "🛍️", (a, m) => `Sold ${m[1]} to ${m[2]} in the shop`],
  [/^shop refund: (.+?) \(order #\d+, clawback\)$/i, "shop", "↩️", (a, m) => `Shop sale reversed: ${m[1]}`],
  [/^shop refund: (.+?) \(order #\d+\)$/i, "shop", "↩️", (a, m) => `Shop refund: ${m[1]}`],
  [/^(camfrog-merge|account merge)$/i, "admin", "🔀", () => `Account merge`],
  [/^Exploit (clawback|bounty.*)$/i, "admin", "🛠️", (a, m) => `Exploit ${m[1]}`],
  [/^purchase of (.+)$/i, "shop", "🛍️", (a, m) => `Bought ${m[1]} from the prize store`],
  [/^Level-up reward/i, "rewards", "⬆️", (a, m, r) => r.type],
  [/^Achievement: (.+)$/i, "rewards", "🏅", (a, m) => `Achievement unlocked: ${m[1]}`],
  [/^Welcome PAT$/i, "rewards", "👋", () => `Welcome PAT`],
  [/^redemption \((.+)\)$/i, "rewards", "🎁", (a, m) => `Redeemed code ${m[1]}`],
  [/^(twitch|discord) connect$/i, "rewards", "🔗", (a, m) => `${cap(m[1])} connect bonus`],
  [/^camfrog-raffle$/i, "rewards", "🎟️", () => `Won the chat raffle`],
  [/^(discord|twitch)-(raffle|casino|levelup|channelpoints)$/i, "rewards", "🎁", (a, m) => `${cap(m[1])} ${nice(m[2])}`],
  [/^beg$/i, "rewards", "🥺", () => `Begged Pepe`],
  [/^mic-hourly$/i, "rewards", "🎙️", () => `Top mic of the hour`],
  [/^moan-bonus$/i, "rewards", "😏", () => `Moan bonus`],
  [/^level-up-bonus$/i, "rewards", "⬆️", () => `Level-up bonus`],
  [/^reserve-grant$/i, "admin", "🏛️", () => `Paid from the Federal Reserve`],
  [/^staff transfer$/i, "admin", "🛠️", () => `Staff transfer`],
  // 1.99jw: Stripe donation (stripebilling.js); 1.99apu: a debit "donation" is Pepe's !donate (pepe_donate), never a card - a gift of
  // PAT to a shared pool (the Casino vault, the Lotto pot, the House or Fort Knox), so it goes under "Admin & other" (owner's call);
  // the card's credit is a reward
  [/^donation$/i, (r) => (r.points < 0 ? "admin" : "rewards"), "💖", (a, m, r) => r.points < 0 ? `Donated PAT (!donate)` : `Supported PATV by card - thank you!`],
  [/^donation-crypto$/i, "rewards", "💖", () => `Supported PATV with a stablecoin donation - thank you!`],   // 1.99ks: cryptopay.js
  [/^(fine|modfine|automod-fine)(-refund)?$/i, "admin", "⚖️", (a, m) => m[2] ? `Fine refunded` : `Fined`],
  [/^Refund$/i, "admin", "↩️", () => `Refund`],
  [/^ledger-correction$/i, "admin", "📒", () => `Balance carried over from before the full history (merges, resets, older records)`],
  [/^balance-zeroed$/i, "admin", "🔀", () => `Balance moved out (account merge)`],
  [/^stale-reclaim$/i, "admin", "🗄️", () => `Inactive account archived - balance held by the Federal Reserve (signing in gives it back)`],
  [/^stale-restore$/i, "admin", "🗄️", () => `Welcome back - archived balance returned from the Federal Reserve`],
  // 1.99apu: Pepe's replays / rehearsals / stage tests ("<x>-replay", "replay-<x>", "<x>-rehearsal", "<x>-stagetest") - last, so a
  // real type above always wins (rw-rehearsal is Room Wars)
  [/^(?:replay-.+|.+-(?:replay|rehearsal|stagetest))$/i, "admin", "🧪", () => `Test move (a replay or rehearsal)`],
];

// A rule's optional 5th field is the word that joins the counterparty on ("vs", "to", "from";
// "" for tips) — or a function of the row. The page renders the name itself, with a tooltip.
function describe(row) {
  const t = String(row.type || "");
  for (const [re, cat, icon, fn, prep] of RULES) {
    const m = t.match(re);
    if (m) {
      const p = typeof prep === "function" ? prep(row) : prep;
      return { cat: typeof cat === "function" ? cat(row) : cat, icon, text: fn(Math.abs(row.points || 0), m, row), cpPrep: p === undefined ? null : p };
    }
  }
  return { cat: "admin", icon: "•", text: cap(nice(t)) || "Transaction", cpPrep: null };
}

// How a user is known elsewhere — shown in parentheses / on hover next to their name.
function identity(u) {
  if (!u) return null;
  const bits = [];
  if (u.camfrogUsername) bits.push(["Camfrog", u.camfrogUsername]);
  if (u.discordUsername) bits.push(["Discord", u.discordUsername]);
  if (u.twitchDisplayname) bits.push(["Twitch", u.twitchDisplayname]);
  const name = u.username;
  const alt = bits.map((b) => b[1]).filter((v) => v && v.toLowerCase() !== String(name).toLowerCase());
  return {
    name,
    alt: alt.length ? alt[0] : null,                              // the most useful other name, in ( )
    title: bits.length ? bits.map((b) => `${b[0]}: ${b[1]}`).join(" · ") : "PAT account only",
    archived: u.archived_at != null,
  };
}

// ── Counterparties for rows written before Pepe recorded them (1.72) ──
// Duel / brawl stakes are charged to both fighters in the same second for the same amount, and a
// loan repayment debits the borrower and credits the lender in the same second; a win comes a
// few seconds after its own stake; a loan's "received" follows the lender's "principal" of the
// same amount. Paired heuristically from the other users' rows around the same time.
const PAIR_SAME = { "Duel wager": 0, "brawl-stake": 0, "loan-repayment": 0.25 };   // type -> amount tolerance
const WIN_OF = { "Duel winnings": "Duel wager", "brawl-win": "brawl-stake" };
const ms = (ts) => Date.parse(String(ts).replace(" ", "T") + "Z");

async function backfillCounterparties(userId, rows) {
  const need = rows.filter((r) => !r.counterparty &&
    (PAIR_SAME[r.type] !== undefined || WIN_OF[r.type] || /^loan-(principal|received)$/.test(r.type)));
  if (!need.length) return;
  const times = need.map((r) => ms(r.timestamp)).filter((x) => !isNaN(x));
  const lo = new Date(Math.min(...times) - 86400000).toISOString().slice(0, 19).replace("T", " ");
  const hi = new Date(Math.max(...times) + 86400000).toISOString().slice(0, 19).replace("T", " ");
  const others = await getQuery(
    `SELECT t.userId, t.points, t.timestamp, COALESCE(b.type, t.type) AS type
       FROM transactions t LEFT JOIN bonus_winners b ON b.transactionId = t.transactionId
      WHERE t.userId != ? AND t.timestamp BETWEEN ? AND ?
        AND (t.type IN ('Duel wager','loan-repayment','loan-principal','loan-received')
             OR (t.type = 'bonus win' AND b.type = 'brawl-stake') OR t.type = 'brawl-stake')`,
    [userId, lo, hi]);
  for (const o of others) { o.t = ms(o.timestamp); o.points = Number(o.points) || 0; }
  const pairOf = (r) => {                      // the other side of a same-second pair
    const t = ms(r.timestamp), tol = PAIR_SAME[r.type], amt = Math.abs(Number(r.points) || 0);
    let best = null;
    for (const o of others) {
      if (o.type !== r.type || Math.abs(o.t - t) > 2000) continue;
      if (Math.abs(Math.abs(o.points) - amt) > amt * tol) continue;
      if (r.type === "loan-repayment" && Math.sign(o.points) === Math.sign(r.points)) continue;
      const d = Math.abs(o.t - t) + Math.abs(Math.abs(o.points) - amt);
      if (!best || d < best.d) best = { d, userId: o.userId };
    }
    return best && best.userId;
  };
  const mine = rows.map((r) => ({ r, t: ms(r.timestamp) }));
  for (const r of need) {
    if (PAIR_SAME[r.type] !== undefined) {
      r.counterparty = pairOf(r);
    } else if (WIN_OF[r.type]) {
      // my own stake just before the win -> whoever was on the other side of it
      const t = ms(r.timestamp);
      const stake = mine.filter((x) => x.r.type === WIN_OF[r.type] && x.t <= t && t - x.t < 180000)
        .sort((a, b) => b.t - a.t)[0];
      if (stake) r.counterparty = stake.r.counterparty || pairOf(stake.r);
    } else {
      const t = ms(r.timestamp), amt = Math.abs(Number(r.points) || 0);
      const lend = r.type === "loan-principal";
      const want = lend ? "loan-received" : "loan-principal";
      const cand = others.filter((o) => o.type === want && Math.abs(o.points) === amt &&
        (lend ? o.t >= t : o.t <= t) && Math.abs(o.t - t) < 86400000)
        .sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
      if (cand) r.counterparty = cand.userId;
    }
  }
}

const PERIODS = { "7d": "-7 days", "30d": "-30 days", "90d": "-90 days", all: null };

async function forUser(userId, { period = "30d", cat = null, page = 1, perPage = 100 } = {}) {
  await ready;
  const since = PERIODS[period] !== undefined ? PERIODS[period] : PERIODS["30d"];
  const where = since ? "AND t.timestamp >= datetime('now', ?)" : "";
  const params = since ? [userId, since] : [userId];
  const rows = await getQuery(
    `SELECT t.transactionId, t.type AS rawType, t.points, t.timestamp, t.counterparty, t.note,
            COALESCE(b.type, t.type) AS type
       FROM transactions t
       LEFT JOIN bonus_winners b ON b.transactionId = t.transactionId
      WHERE t.userId = ? ${where}
      ORDER BY t.timestamp DESC, t.rowid DESC`, params);
  try { await backfillCounterparties(userId, rows); } catch (e) { console.error("history cp backfill:", e.message); }
  // Older tips have no counterparty: pair "tip sent" with the "tip received" of the same amount
  // written at the same moment (the tip endpoint writes both rows together).
  const tipRows = rows.filter((r) => /^tip (sent|received)$/i.test(r.rawType) && !r.counterparty);
  if (tipRows.length) {
    const opp = await getQuery(
      `SELECT t.type, t.points, t.timestamp, t.userId FROM transactions t
        WHERE t.type IN ('tip sent','tip received') AND t.userId != ? AND t.timestamp IN (${tipRows.map(() => "?").join(",")})`,
      [userId, ...tipRows.map((r) => r.timestamp)]);
    for (const r of tipRows) {
      const want = /sent/i.test(r.rawType) ? "tip received" : "tip sent";
      const hit = opp.find((o) => o.type === want && o.timestamp === r.timestamp && Math.abs(o.points) === Math.abs(r.points));
      if (hit) r.counterparty = hit.userId;
    }
  }
  // Everyone named on the page, with how they're known on Camfrog / Discord / Twitch
  const ids = [...new Set(rows.map((r) => r.counterparty).filter(Boolean))];
  const people = {};
  const arch = ids.length ? await require("./userlinks").archivedCol() : "NULL";   // 1.99dt: an archived account is named, never linked
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const us = await getQuery(
      `SELECT userId, username, camfrogUsername, discordUsername, twitchDisplayname, ${arch} AS archived_at FROM users
        WHERE userId IN (${chunk.map(() => "?").join(",")})`, chunk);
    for (const u of us) people[u.userId] = identity(u);
  }
  for (const r of rows) r.points = Number(r.points) || 0;       // some legacy rows store points as text
  const items = rows.map((r) => {
    const cp = r.counterparty ? people[r.counterparty] || null : null;
    return { ...r, cp, ...describe({ type: r.type, points: r.points, cp: cp && cp.name }) };
  });
  const totals = {};
  for (const it of items) {
    const c = (totals[it.cat] = totals[it.cat] || { label: CATS[it.cat] || it.cat, in: 0, out: 0, n: 0 });
    if (it.points > 0) c.in += it.points; else c.out += -it.points;
    c.n++;
  }
  const filtered = cat ? items.filter((i) => i.cat === cat) : items;
  const pages = Math.max(1, Math.ceil(filtered.length / perPage));
  page = Math.max(1, Math.min(page, pages));
  return { totals, items: filtered.slice((page - 1) * perPage, page * perPage), page, pages, count: filtered.length };
}

module.exports = { forUser, describe, identity, CATS, PERIODS, _RULES: RULES };   // _RULES: tests only
