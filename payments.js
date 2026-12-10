// payments.js — /admin/payments, "Donations & purchases": every real-money payment the site has recorded, in one list, for
// Admins (payments.view, locked: it shows who paid what). Real money only - PAT is points and never shows here (shop items,
// creator subs, gifts, stage slots, banners, stickers and tiers bought with PAT are on /admin/comps#gifts and /shop/admin).
//
// READS ONLY: the rows come from the tables the payment rails already write; this module never calls Stripe or a chain, and
// never writes a payment. Its one table, payments_settings, holds a switch (the optional new-payment alerts), no payment data.
//
// SOURCES - one UNION ALL, each row the same shape (COLS below):
//   a  donation_usd_log   card donations (via 'card', status 'credited'); donation_credits gives the refunds and the points,
//                         donation_disputes the latest dispute state; a donation that gave points before donation_credits existed
//                         has them on its reserve_claims "mint:donation" row (amount, meta.bonus); none = perks only. The time is
//                         when Stripe told the site it was paid (its stripe_events row), else when the checkout opened
//   b  reserve_claims     card donations from before donation_usd_log existed ("don-..." mint:donation claims with a dollar
//                         amount and no log row); "promofix-..." corrections and $0 claims are never donations
//   c  crypto_payments    every stablecoin transfer, whatever its status (a credited one ALSO has a donation_usd_log row, via
//                         'crypto' - that's why (a) reads 'card' only: nothing is counted twice; that row's over-a-limit flags are
//                         read here, matched by the mint claim id, else by account + seen time + amount). Coin amount = raw_amount /
//                         1e6 (every accepted token has 6 decimals, cryptopay.js TOKENS)
//   d  premium_ledger     card subscriptions (via 'stripe', kind 'stripe' = one paid invoice): the amount and currency Stripe sent
//                         (routing JSON), the tier and its pad / account, the subscription's state now (premium_subs)
// Card refunds and disputes: donation_credits / donation_disputes for a donation that gave points (donationpromo.reverseDonation),
// card_pay_refs / card_pay_disputes for every other card payment recorded since refund tracking began (stripebilling.js; one that
// reached the site before its payment's own event is applied when that event lands).
// Every row then joins users: the account's name, "deleted account" (a finished deletion, or the deleted-account tombstone) or
// "unknown account" (no users row); a crypto transfer from a wallet nobody linked shows its sending address instead.
//
// WHAT IT CAN'T SHOW (nothing stores it): Stripe's fees (amounts are gross), the payer's email / name / card country, refunds and
// disputes of card payments that gave no points and were paid before refund tracking began (they match no record: "Needs a look"
// lists them, and the totals count how many), started-but-unpaid checkouts.
"use strict";
const { getQuery, runQuery } = require("./dbUtils");
const JF = require("./jackpotflows");

let clock = () => Date.now();
const PER = 50;
const CSV_MAX = 10000;
const ATTN_DAYS = 90;                          // flagged donations and Stripe events: the last 90 days
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = ["donation", "subscription"];
const METHODS = ["card", "crypto"];
// status codes -> words (public/js/admin-payments.js has the same map; test/payments.test.js checks they match)
const STATUS_WORDS = Object.freeze({
  paid: "paid", trial: "trial", refunded: "refunded", part_refunded: "part refunded", disputed: "disputed", charged_back: "charged back",
  confirming: "confirming", held: "held for review", unclaimed: "received, no account", suspect: "needs a look",
  refunded_offsite: "refunded (off-site)", not_counted: "not counted",
});
// the status filter's groups (null = everything). A $0 trial invoice isn't a payment: it's under Everything only, like the totals
const GROUPS = Object.freeze({
  counted: ["paid", "refunded", "part_refunded", "disputed", "charged_back", "refunded_offsite"],
  refunds: ["refunded", "part_refunded", "disputed", "charged_back", "refunded_offsite"],
  pending: ["confirming", "held", "unclaimed", "suspect"],
  not_counted: ["not_counted"],
  all: null,
});
// in the totals: received (and counted) - the same set as the default "Counted" list
const IN_TOTALS = new Set(GROUPS.counted);
const NOT_YET = new Set(["confirming", "held", "unclaimed"]);    // crypto that arrived but isn't counted yet
const HOLD_WORDS = Object.freeze({ max: "over the per-transfer maximum", daily_limit: "over the member's daily limit",
                                   global_daily_limit: "over today's global donation cap" });
const TIER_NAMES = Object.freeze({ prime_time: "Prime Time", prime_plus: "Prime Time Plus", season_pass: "Season Pass" });
// Stripe event outcomes that are the normal path (stripebilling.js handleEvent); anything else is listed under "Needs a look"
const OK_OUTCOMES = new Set(["donation-credited", "donation-perks", "donation-dup", "extended", "extended-over-cap", "already", "upgraded", "dup",
                             "linked", "hold-released", "already-unlinked", "card-refund", "card-dispute", "card-inquiry", "card-dispute-won",
                             "card-dispute-lost", "invoice-payment-noted", "invoice-payment-early"]);
// events the site gets as a matter of course and has nothing to do with ("ignored"): a new subscription (its invoice is what
// counts), a renewal or a trial ending, an unpaid checkout timing out, a dispute's follow-ups (its created / closed events are
// what the site applies - or lists here when they match no payment), and an invoice payment with no payment_intent (paid out of
// band: nothing to link). An ignored refund, dispute or unknown type IS listed.
const ROUTINE_IGNORED = Object.freeze(["customer.subscription.created", "customer.subscription.updated", "checkout.session.expired",
                                       "charge.dispute.updated", "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated",
                                       "invoice_payment.paid"]);
// a card refund or dispute the site couldn't match to any payment (stripebilling.js leaves those "ignored")
const REVERSAL_TYPES = Object.freeze(["charge.refunded", "charge.dispute.created", "charge.dispute.closed"]);
const ALERT_MODES = ["off", "inbox", "inbox_telegram"];
const ALERT_MAX = 12;                          // alerts an hour (inbox mode here; opsalerts has the same limit for Telegram)

// ── schema: the tables and optional columns this database has (an older or test database may lack some) ──
async function schema() {
  const tables = new Set((await getQuery("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name));
  const cols = async (t) => (tables.has(t) ? new Set((await getQuery(`SELECT name FROM pragma_table_info('${t}')`)).map((r) => r.name)) : new Set());
  return { tables, users: await cols("users"), claims: await cols("reserve_claims"), crypto: await cols("crypto_payments"),
           log: await cols("donation_usd_log"), ledger: await cols("premium_ledger") };
}

// every source selects these, in this order (UNION ALL takes the first SELECT's names)
const COLS = ["ref", "at_ms", "kind", "method", "user_id", "wallet", "tier", "target", "target_label", "target_gone", "cents", "currency",
              "coin_raw", "coin", "chain", "tx", "ext_ref", "pi", "refunded_cents", "lost_cents", "dispute", "open_dispute_cents", "pts_donor",
              "pts_bonus", "raw_status", "hold_reason", "over_limit", "over_global", "sub_state", "sub_through", "anon"];
const select = (map, from) => "SELECT " + COLS.map((c) => `${map[c] === undefined ? "NULL" : map[c]} AS ${c}`).join(", ") + " " + from;
const jx = (col, path) => `(CASE WHEN json_valid(${col}) THEN json_extract(${col}, '${path}') END)`;

/** a users alias -> 1 when it's a deleted account (a finished deletion, or the tombstone the deletion leaves), else 0 */
function goneSql(H, a) {
  const done = H.tables.has("account_deletions") ? `EXISTS (SELECT 1 FROM account_deletions ad WHERE ad.user_id = ${a}.userId AND ad.state = 'done')` : "0";
  const tomb = H.users.has("archived_at") && H.users.has("displayname") ? `(${a}.archived_at IS NOT NULL AND ${a}.displayname = 'Deleted user')` : "0";
  return `(CASE WHEN ${a}.userId IS NULL THEN 0 WHEN ${done} OR ${tomb} THEN 1 ELSE 0 END)`;
}
/**
 * The refund and dispute columns of a card payment by its ref: donation_credits / donation_disputes (a donation that gave points)
 * and card_pay_refs / card_pay_disputes (stripebilling.js: any other card payment recorded since refund tracking began). Refunds are
 * Stripe's cumulative figure (the larger of the two records); disputes one list from both tables. dcRefunded = the donation_credits
 * column when the source joins it.
 */
function reversalCols(H, ref, dcRefunded) {
  const cpr = H.tables.has("card_pay_refs");
  const refunded = `MAX(${dcRefunded || "0"}, ${cpr ? `COALESCE((SELECT MAX(cr.refunded_cents) FROM card_pay_refs cr WHERE cr.ref = ${ref}), 0)` : "0"})`;
  const parts = [["donation_disputes", "dd"], ["card_pay_disputes", "cd"]].filter(([t]) => H.tables.has(t))
    .map(([t, a]) => `SELECT ${a}.id AS id, ${a}.state AS state, ${a}.cents AS cents, COALESCE(${a}.updated, ${a}.opened, 0) AS at FROM ${t} ${a} WHERE ${a}.ref = ${ref}`);
  if (!parts.length) return { refunded_cents: refunded, lost_cents: "0", dispute: "NULL", open_dispute_cents: "0" };
  const D = `(${parts.join(" UNION ALL ")})`;
  return {
    refunded_cents: refunded,
    lost_cents: `COALESCE((SELECT SUM(d.cents) FROM ${D} d WHERE d.state = 'lost'), 0)`,
    dispute: `(SELECT d.state FROM ${D} d ORDER BY d.at DESC, d.id DESC LIMIT 1)`,
    // an open dispute: Stripe has taken the funds back until it's decided (an inquiry moves none)
    open_dispute_cents: `COALESCE((SELECT SUM(d.cents) FROM ${D} d WHERE d.state = 'open'), 0)`,
  };
}
/** the payment_intent of a card payment by its ref (to find it by a pi_ id) */
const piOf = (H, ref, dcPi) => `COALESCE(${dcPi || "NULL"}, ${H.tables.has("card_pay_refs") ? `(SELECT cr.pi FROM card_pay_refs cr WHERE cr.ref = ${ref} LIMIT 1)` : "NULL"})`;

function sources(H) {
  const out = [];
  const hasCredits = H.tables.has("donation_credits");
  const hasClaims = H.tables.has("reserve_claims");
  const meta = H.claims.has("meta");
  const hasLog = H.tables.has("donation_usd_log");
  // a) card donations
  if (hasLog) {
    const joins = (hasCredits ? " LEFT JOIN donation_credits dc ON dc.ref = l.ref" : "") +
                  (hasClaims ? " LEFT JOIN reserve_claims rc ON rc.claimId = l.ref AND rc.flow = 'mint:donation'" : "");
    // when Stripe told the site (the webhook's event: ref "don-<event id>"); the log's paid_at is when the checkout opened
    const at = H.tables.has("stripe_events")
      ? "COALESCE((SELECT se.received FROM stripe_events se WHERE l.ref LIKE 'don-%' AND se.id = substr(l.ref, 5)), l.paid_at)" : "l.paid_at";
    out.push(select({
      ref: "l.ref", at_ms: at, kind: "'donation'", method: "'card'", user_id: "l.user_id", cents: "l.usd_cents", currency: "'usd'",
      ext_ref: "l.session", pi: piOf(H, "l.ref", hasCredits ? "dc.payment_intent" : null),
      ...reversalCols(H, "l.ref", hasCredits ? "COALESCE(dc.refunded_cents, 0)" : null),
      pts_donor: `COALESCE(${hasCredits ? "dc.pat" : "NULL"}, ${hasClaims ? "rc.amount" : "NULL"}, 0)`,
      pts_bonus: `COALESCE(${hasCredits ? "dc.bonus" : "NULL"}, ${hasClaims && meta ? jx("rc.meta", "$.bonus") : "NULL"}, 0)`,
      over_limit: H.log.has("over_limit") ? "l.over_limit" : "0", over_global: H.log.has("over_global") ? "l.over_global" : "0", anon: "0",
    }, `FROM donation_usd_log l${joins} WHERE l.via = 'card' AND l.status = 'credited'`));
  }
  // b) card donations from before the log: "don-" claims with dollars and no log row. "don-..." is a range of the primary key
  //    (claimId >= 'don-' AND < 'don.'): an index search - a LIKE would scan every claim the site ever made
  if (hasClaims && meta) {
    const usd = `CAST(${jx("c.meta", "$.usd_cents")} AS INTEGER)`;
    const noLog = hasLog ? " AND NOT EXISTS (SELECT 1 FROM donation_usd_log l2 WHERE l2.ref = c.claimId)" : "";
    out.push(select({
      ref: "c.claimId", at_ms: "CAST(strftime('%s', c.created) AS INTEGER) * 1000", kind: "'donation'", method: "'card'", user_id: "c.userId",
      cents: usd, currency: "'usd'", pi: piOf(H, "c.claimId", hasCredits ? "dc.payment_intent" : null),
      ...reversalCols(H, "c.claimId", hasCredits ? "COALESCE(dc.refunded_cents, 0)" : null),
      pts_donor: "COALESCE(c.amount, 0)", pts_bonus: `COALESCE(${jx("c.meta", "$.bonus")}, 0)`, over_limit: "0", over_global: "0", anon: "0",
    }, `FROM reserve_claims c${hasCredits ? " LEFT JOIN donation_credits dc ON dc.ref = c.claimId" : ""}
        WHERE c.claimId >= 'don-' AND c.claimId < 'don.' AND c.flow = 'mint:donation' AND COALESCE(${usd}, 0) > 0${noLog}`));
  }
  // c) crypto: every transfer seen. A counted one's over-a-limit flags are on its donation_usd_log row (via 'crypto', ref = the
  // mint claim id "cdon-<sha256 of the transfer id>"): matched by crypto_payments.claim_id, or - a perks-only one has no claim
  // id - by the same account, seen time and amount, which settle() writes to both rows from the same transfer
  if (H.tables.has("crypto_payments")) {
    const flag = (col) => (hasLog && H.log.has(col) && H.crypto.has("claim_id")
      ? `(CASE WHEN p.status = 'credited' THEN COALESCE((SELECT MAX(lf.${col}) FROM donation_usd_log lf WHERE lf.via = 'crypto' AND lf.status = 'credited'
           AND (lf.ref = p.claim_id OR (p.claim_id IS NULL AND lf.user_id = p.user_id AND lf.paid_at = p.seen AND lf.usd_cents = p.usd_cents))), 0) ELSE 0 END)`
      : "0");
    out.push(select({
      ref: "p.id", at_ms: "p.seen", kind: "'donation'", method: "'crypto'", user_id: "p.user_id", wallet: "p.src_addr", cents: "p.usd_cents",
      currency: "'usd'", coin_raw: "p.raw_amount", coin: "p.token", chain: "p.chain", tx: "p.tx",
      refunded_cents: "CASE WHEN p.status = 'refunded' THEN p.usd_cents ELSE 0 END", lost_cents: "0", open_dispute_cents: "0",
      pts_donor: "p.pat", pts_bonus: "p.bonus", raw_status: "p.status", hold_reason: H.crypto.has("hold_reason") ? "p.hold_reason" : "NULL",
      over_limit: flag("over_limit"), over_global: flag("over_global"), anon: "0",
    }, "FROM crypto_payments p"));
  }
  // d) card subscriptions: one paid invoice each. Every paid invoice's ref is "stripe:<invoice id>" (stripebilling.js): the range
  //    searches the premium_ledger_ref index instead of scanning every PAT purchase and renewal
  if (H.tables.has("premium_ledger")) {
    const subs = H.tables.has("premium_subs");
    const pads = H.tables.has("rooms_registry");
    const users = H.tables.has("users");
    out.push(select({
      ref: "g.ref", at_ms: "g.created", kind: "'subscription'", method: "'card'", user_id: "g.payer_id", tier: "g.tier", target: "g.target",
      target_label: `(CASE WHEN g.tier = 'season_pass' THEN ${users ? "tu.username" : "NULL"} ELSE ${pads ? "COALESCE(rr.title, rr.slug)" : "NULL"} END)`,
      target_gone: users ? goneSql(H, "tu") : "0",
      cents: `CAST(COALESCE(${jx("g.routing", "$.amount_paid")}, 0) AS INTEGER)`,
      currency: `LOWER(COALESCE(${jx("g.routing", "$.currency")}, 'usd'))`,
      ext_ref: "CASE WHEN g.ref LIKE 'stripe:%' THEN substr(g.ref, 8) ELSE g.ref END", pi: piOf(H, "g.ref", null),
      ...reversalCols(H, "g.ref", null), over_limit: "0", over_global: "0",
      sub_state: subs ? "CASE WHEN ps.id IS NULL THEN NULL WHEN ps.stripe_sub IS NULL THEN 'cancelled' ELSE 'active' END" : "NULL",
      sub_through: subs ? "ps.stripe_through" : "NULL",
      anon: H.ledger.has("anon") ? "COALESCE(g.anon, 0)" : "0",     // only points rows set it today; carried in case a card one ever does
    }, `FROM premium_ledger g${subs ? " LEFT JOIN premium_subs ps ON ps.id = g.sub_id" : ""}
        ${pads ? `LEFT JOIN rooms_registry rr ON g.tier IN ('prime_time', 'prime_plus') AND rr.room_id = g.target` : ""}
        ${users ? "LEFT JOIN users tu ON g.tier = 'season_pass' AND tu.userId = g.target" : ""}
        WHERE g.ref >= 'stripe:' AND g.ref < 'stripe;' AND g.via = 'stripe' AND g.kind = 'stripe'`));
  }
  return out;
}

// the status code from a row's stored state (crypto: its status; a $0 subscription invoice: a trial; card: refunds and the latest dispute)
const STATUS_SQL = `(CASE
  WHEN s.method = 'crypto' THEN (CASE s.raw_status WHEN 'credited' THEN 'paid' WHEN 'pending' THEN 'confirming' WHEN 'verifying' THEN 'confirming'
    WHEN 'final' THEN 'confirming' WHEN 'held' THEN 'held' WHEN 'unclaimed' THEN 'unclaimed' WHEN 'suspect' THEN 'suspect'
    WHEN 'refunded' THEN 'refunded_offsite' ELSE 'not_counted' END)
  WHEN s.kind = 'subscription' AND COALESCE(s.cents, 0) <= 0 THEN 'trial'
  WHEN s.dispute = 'lost' THEN 'charged_back'
  WHEN s.cents > 0 AND s.refunded_cents >= s.cents THEN 'refunded'
  WHEN s.dispute IN ('open', 'inquiry') THEN 'disputed'
  WHEN s.refunded_cents > 0 THEN 'part_refunded'
  ELSE 'paid' END)`;

/** -> the SQL of every payment row (with the account and its status), or null when no source table exists */
function baseSql(H) {
  const parts = sources(H);
  if (!parts.length) return null;
  const union = parts.join("\nUNION ALL\n");
  const users = H.tables.has("users");
  const listed = H.tables.has("support_prefs") ? "COALESCE((SELECT sp.show_name FROM support_prefs sp WHERE sp.user_id = s.user_id), 0)" : "0";
  const acct = users
    ? `u.userId AS u_found, u.username AS username, ${H.users.has("displayname") ? "u.displayname" : "NULL"} AS displayname, ${goneSql(H, "u")} AS gone`
    : "NULL AS u_found, NULL AS username, NULL AS displayname, 0 AS gone";
  return `SELECT s.*, ${acct}, ${listed} AS listed, ${STATUS_SQL} AS status
          FROM (${union}) s ${users ? "LEFT JOIN users u ON u.userId = s.user_id" : ""}`;
}

// ── filters ──
const likeEsc = (s) => s.replace(/[\\%_]/g, (c) => "\\" + c);
/** a real calendar day from 2000 to 9998 (public/js/admin-payments.js validDay takes the same) - anything else is no date: 9999-12-31
 *  has no next day to end on, and Date.UTC reads years 0000-0099 as 1900-1999 */
function validDay(v) {
  if (typeof v !== "string" || !DAY_RE.test(v)) return false;
  const y = Number(v.slice(0, 4));
  if (y < 2000 || y > 9998) return false;
  const d = new Date(v + "T12:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
/** query params -> clean options (anything unknown: its default) */
function options(q = {}) {
  const pick = (v, list) => (typeof v === "string" && list.includes(v) ? v : "");
  const day = (v) => (validDay(v) ? v : "");
  const st = typeof q.status === "string" && Object.prototype.hasOwnProperty.call(GROUPS, q.status) ? q.status : "counted";
  const page = Math.floor(Number(q.page));
  return {
    kind: pick(q.kind, KINDS), method: pick(q.method, METHODS), status: st, from: day(q.from), to: day(q.to),
    q: (typeof q.q === "string" ? q.q : "").trim().replace(/^@+/, "").slice(0, 80),
    page: Number.isFinite(page) && page > 0 ? page : 1,
  };
}
function whereOf(o) {
  const w = [], a = [];
  if (o.kind) { w.push("x.kind = ?"); a.push(o.kind); }
  if (o.method) { w.push("x.method = ?"); a.push(o.method); }
  const g = GROUPS[o.status];
  if (g) { w.push(`x.status IN (${g.map(() => "?").join(", ")})`); a.push(...g); }
  if (o.from) { w.push("x.at_ms >= ?"); a.push(JF.nyMidnight(o.from)); }
  if (o.to) { w.push("x.at_ms < ?"); a.push(JF.nyMidnight(JF.nextDay(o.to))); }
  if (o.q) {
    const like = "%" + likeEsc(o.q) + "%", start = likeEsc(o.q) + "%";
    const or = ["(x.gone = 0 AND (x.username LIKE ? ESCAPE '\\' OR x.displayname LIKE ? ESCAPE '\\'))"];
    a.push(like, like);
    if (o.q.length >= 6) {
      // a sending address from its start - never a deleted account's (its wallet may be someone else's now); a reference from its
      // start: the Stripe one the list shows (cs_ / in_), the payment_intent (pi_), a transaction hash, the row's own ref (what an
      // admin alert links to)
      or.push("(x.gone = 0 AND x.wallet LIKE ? ESCAPE '\\')", "x.ext_ref LIKE ? ESCAPE '\\'", "x.pi LIKE ? ESCAPE '\\'", "x.tx LIKE ? ESCAPE '\\'",
              "x.ref LIKE ? ESCAPE '\\'");
      a.push(start, start, start, start, start);
    }
    w.push("(" + or.join(" OR ") + ")");
  }
  return { sql: w.length ? "WHERE " + w.join(" AND ") : "", args: a };
}

// ── presentation (the API's row) ──
/** "25000000" (6 decimals) -> "25.00"; a fraction keeps its digits (at least two) */
function coinAmount(raw, decimals = 6) {
  const s = String(raw == null ? "" : raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const p = s.padStart(decimals + 1, "0");
  const whole = p.slice(0, p.length - decimals).replace(/^0+(?=\d)/, "");
  let frac = p.slice(p.length - decimals).replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return whole + "." + frac;
}
function chainInfo(chain) {
  let C = null;
  try { C = require("./cryptopay").CHAINS[chain] || null; } catch (e) { C = null; }
  return C ? { name: C.name, explorer: C.explorer } : { name: chain || null, explorer: null };
}
function whatOf(r) {
  if (r.kind !== "subscription") return "Support PATV";
  const tier = TIER_NAMES[r.tier] || String(r.tier || "Subscription");
  let target;
  if (r.tier === "season_pass") target = Number(r.target_gone) ? "deleted account" : r.target_label ? "@" + r.target_label : "unknown account";
  else target = r.target_label || String(r.target || "");
  return target ? tier + " · " + target : tier;
}
const n0 = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? n : 0; };
/** a row's received / refunded / charged back / kept cents (refunds first, a chargeback on what's left: never below 0) */
function split(r) {
  const cents = n0(r.cents);
  const ref = Math.max(0, Math.min(cents, n0(r.refunded_cents)));
  const cb = Math.max(0, Math.min(cents - ref, n0(r.lost_cents)));
  return { cents, ref, cb, kept: cents - ref - cb };
}
function present(r) {
  const S = split(r);
  const who = r.user_id == null || r.user_id === ""
    ? (r.method === "crypto" && r.wallet ? "wallet" : "unknown")
    : !r.u_found ? "unknown" : Number(r.gone) ? "deleted" : "account";
  // points / perks only for a donation that was credited: crypto refunded off-site was held, never credited - it gave neither
  const counted = GROUPS.counted.includes(r.status) && r.status !== "refunded_offsite" && r.kind === "donation";
  const donor = r.pts_donor == null ? null : n0(r.pts_donor), bonus = r.pts_bonus == null ? null : n0(r.pts_bonus);
  const ch = r.method === "crypto" ? chainInfo(r.chain) : null;
  return {
    ref: String(r.ref), at: n0(r.at_ms), kind: r.kind, method: r.method, status: r.status, status_word: STATUS_WORDS[r.status] || String(r.status),
    raw_status: r.method === "crypto" ? r.raw_status : null, hold_reason: r.hold_reason || null,
    // the sending address only where it's the payer's only name (a wallet nobody linked): never a named or deleted account's
    who, account: who === "account" ? r.username : null, wallet: who === "wallet" ? r.wallet || null : null,
    listed: who === "account" && Number(r.listed) === 1, anon: Number(r.anon) === 1,
    what: whatOf(r), tier: r.tier || null,
    cents: S.cents, currency: String(r.currency || "usd").toLowerCase(),
    coin_amount: r.method === "crypto" ? coinAmount(r.coin_raw) : null, coin: r.coin || null, chain: r.chain || null,
    chain_name: ch ? ch.name : null, explorer: ch && ch.explorer && r.tx ? ch.explorer + r.tx : null,
    refunded_cents: S.ref, charged_back_cents: S.cb, kept_cents: IN_TOTALS.has(r.status) ? S.kept : null,   // split(): the same as the totals
    dispute: r.dispute || "none", dispute_open_cents: n0(r.open_dispute_cents),
    points: counted ? ((donor || 0) > 0 || (bonus || 0) > 0 ? "points" : "perks") : null,
    pts_donor: counted ? donor || 0 : null, pts_bonus: counted ? bonus || 0 : null,
    sub_state: r.sub_state || null, sub_through: r.sub_through ? n0(r.sub_through) : null,
    ext_ref: r.method === "card" ? r.ext_ref || null : null,
    over_limit: Number(r.over_limit) === 1, over_global: Number(r.over_global) === 1,
  };
}

// ── reads ──
async function rowsWhere(where, args, tail = "", targs = []) {
  const H = await schema();
  const base = baseSql(H);
  if (!base) return [];
  return getQuery(`SELECT * FROM (${base}) x ${where} ${tail}`, [...args, ...targs]);
}
const cell = () => ({ n: 0, received: 0, refunded: 0, charged_back: 0, kept: 0, disputes: 0, disputed: 0 });
function addTo(c, r) {
  const S = split(r);
  c.n += 1; c.received += S.cents; c.refunded += S.ref; c.charged_back += S.cb; c.kept += S.kept;
  if (r.dispute === "open" || r.dispute === "inquiry") { c.disputes += 1; c.disputed += n0(r.open_dispute_cents); }
}
const byCur = (a, b) => (a.currency === "usd" ? -1 : b.currency === "usd" ? 1 : a.currency < b.currency ? -1 : 1);
/**
 * One page of payments, newest first. -> {rows, page, pages, total, per, filters, sums}; sums = what the filtered rows that count
 * (the totals' set) add up to, per currency: [{currency, n, received, refunded, charged_back, kept, ...}]
 */
async function list(opts = {}) {
  const o = options(opts);
  const H = await schema();
  const base = baseSql(H);
  if (!base) return { rows: [], page: 1, pages: 1, total: 0, per: PER, filters: o, sums: [] };
  const W = whereOf(o);
  const total = n0(((await getQuery(`SELECT COUNT(*) AS n FROM (${base}) x ${W.sql}`, W.args))[0] || {}).n);
  const pages = Math.max(1, Math.ceil(total / PER));
  const page = Math.min(o.page, pages);
  const rows = await getQuery(`SELECT * FROM (${base}) x ${W.sql} ORDER BY x.at_ms DESC, x.ref DESC LIMIT ? OFFSET ?`, [...W.args, PER, (page - 1) * PER]);
  const inT = [...IN_TOTALS];
  const counted = await getQuery(`SELECT x.currency, x.cents, x.refunded_cents, x.lost_cents, x.dispute, x.open_dispute_cents FROM (${base}) x
                                  ${W.sql ? W.sql + " AND" : "WHERE"} x.status IN (${inT.map(() => "?").join(", ")})`, [...W.args, ...inT]);
  const cur = new Map();
  for (const r of counted) {
    const k = String(r.currency || "usd").toLowerCase();
    if (!cur.has(k)) cur.set(k, { currency: k, ...cell() });
    addTo(cur.get(k), r);
  }
  return { rows: rows.map(present), page, pages, total, per: PER, filters: { ...o, page }, sums: [...cur.values()].sort(byCur) };
}

const daysBack = (day, n) => { const [y, m, d] = day.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10); };
/**
 * Totals for Today / 7 days / 30 days / All time (New York days, like the econ flows page), each per currency, then by method and
 * by kind; crypto that arrived but isn't counted yet; how many card refunds / disputes matched no payment (not subtracted); and a
 * by-month table (New York months).
 */
async function totals(now = clock()) {
  const H = await schema();
  const today = JF.nyDay(now);
  const RANGES = [["today", "Today", today], ["d7", "7 days", daysBack(today, 6)], ["d30", "30 days", daysBack(today, 29)], ["all", "All time", null]];
  const rows = await rowsWhere("", [], "", []);
  const end = JF.nyMidnight(JF.nextDay(today));          // the bounded ranges end with today (New York)
  const ranges = RANGES.map(([key, label, from]) => ({ key, label, from_day: from, start: from ? JF.nyMidnight(from) : null, end: from ? end : null, cur: new Map() }));
  const months = new Map();
  const pending = { n: 0, cents: 0 };
  for (const r of rows) {
    if (NOT_YET.has(r.status)) { pending.n += 1; pending.cents += n0(r.cents); continue; }
    if (!IN_TOTALS.has(r.status)) continue;
    const cur = String(r.currency || "usd").toLowerCase();
    const at = n0(r.at_ms);
    for (const R of ranges) {
      if (R.start != null && (at < R.start || at >= R.end)) continue;
      if (!R.cur.has(cur)) R.cur.set(cur, { currency: cur, total: cell(), card: cell(), crypto: cell(), donation: cell(), subscription: cell() });
      const C = R.cur.get(cur);
      addTo(C.total, r); addTo(C[r.method], r); addTo(C[r.kind], r);
    }
    const month = JF.nyDay(at).slice(0, 7), mk = month + "|" + cur;
    if (!months.has(mk)) months.set(mk, { month, currency: cur, ...cell() });
    addTo(months.get(mk), r);
  }
  let unmatched = 0;
  if (H.tables.has("stripe_events")) {
    unmatched = n0(((await getQuery(`SELECT COUNT(*) AS n FROM stripe_events WHERE outcome = 'ignored' AND type IN (${REVERSAL_TYPES.map(() => "?").join(", ")})`,
                                    [...REVERSAL_TYPES]))[0] || {}).n);
  }
  return {
    today,
    ranges: ranges.map((R) => ({ key: R.key, label: R.label, from_day: R.from_day, currencies: [...R.cur.values()].sort(byCur) })),
    pending,
    unmatched,
    months: [...months.values()].sort((a, b) => (a.month === b.month ? byCur(a, b) : a.month < b.month ? 1 : -1)),
  };
}

/** A Stripe event outcome -> a plain-English line for the admin. */
function eventLine(type, outcome) {
  const t = String(type || ""), o = String(outcome || "");
  const noMatch = "it matches no payment the site recorded (a donation that gave no points or a subscription, paid before refund tracking began, " +
                  "or a payment made outside the site), so it isn't subtracted from Kept: look it up in Stripe. If its payment's own event reaches " +
                  "the site later, it's applied then and leaves this list.";
  if (o === "unknown-subscription") return "A card subscription at Stripe that the site can't match: look it up in Stripe.";
  if (o === "failed-noted") return "A card subscription payment failed. Stripe tries again over the next days; the member was told if the site knows who it is.";
  if (o === "unlinked") return "A card subscription ended at Stripe (cancelled or unpaid). Its paid time runs out; nothing else changes.";
  if (o === "no-period" || o === "no-metadata") return "A card subscription event the site couldn't apply (no period or no tier on it): look it up in Stripe.";
  if (o === "upgraded-over-cap") return "A Prime Time Plus upgrade went over the Plus limit. It was honoured; every admin got an alert.";
  if (o === "donation-unpaid") return "A card donation checkout finished without a payment: nothing was counted.";
  if (o === "donation-no-user") return "A card donation for an account the site can't find: it wasn't counted. Look it up in Stripe.";
  if (o === "donation-zero") return "A $0 card donation: nothing was counted.";
  if (o === "donation-refund") return "A card donation that gave points was refunded: the list shows it as refunded.";
  if (/^donation-(dispute|inquiry)/.test(o)) return "A card donation that gave points was disputed (or a dispute closed): the list shows its state.";
  if (o === "ignored" && /^charge\.refunded$/.test(t)) return "A card refund: " + noMatch;
  if (o === "ignored" && /^charge\.dispute\./.test(t)) return "A card dispute: " + noMatch;
  if (o === "ignored" && /^customer\.subscription\./.test(t)) return "A card subscription change at Stripe that the site didn't act on: look it up in Stripe.";
  if (o === "ignored") return "A Stripe event the site didn't act on.";
  if (!o) return "A Stripe event the site hasn't finished handling (it may have failed): look it up in Stripe.";
  return "A Stripe event with an unusual outcome: look it up in Stripe.";
}
/** What needs a look: crypto held / unclaimed / suspect, flagged donations, and Stripe events that weren't the normal path. */
async function attention(now = clock()) {
  const H = await schema();
  const since = now - ATTN_DAYS * 86400e3;
  const crypto = (await rowsWhere("WHERE x.method = 'crypto' AND x.status IN ('held', 'unclaimed', 'suspect')", [], "ORDER BY x.at_ms DESC LIMIT 100"))
    .map((r) => ({ ...present(r), link: "/admin/crypto#" + (r.status === "held" ? "held" : r.status === "suspect" ? "suspect" : "unclaimed") }));
  const flagged = (await rowsWhere("WHERE x.kind = 'donation' AND (x.over_limit = 1 OR x.over_global = 1) AND x.at_ms >= ?", [since], "ORDER BY x.at_ms DESC LIMIT 100"))
    .map(present);
  let stripe = [];
  if (H.tables.has("stripe_events")) {
    const ok = [...OK_OUTCOMES];
    const q = (list) => list.map(() => "?").join(", ");
    stripe = (await getQuery(`SELECT id, type, outcome, received FROM stripe_events WHERE received >= ?
                                AND (outcome IS NULL OR (outcome NOT IN (${q(ok)}) AND NOT (outcome = 'ignored' AND type IN (${q(ROUTINE_IGNORED)}))))
                              ORDER BY received DESC LIMIT 100`, [since, ...ok, ...ROUTINE_IGNORED]))
      .map((e) => ({ id: e.id, type: e.type, outcome: e.outcome || null, at: n0(e.received), line: eventLine(e.type, e.outcome) }));
  }
  return { crypto, flagged, stripe, days: ATTN_DAYS };
}

// ── times ──
const TZ = "America/New_York";
const etFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const nyParts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
                                                    second: "2-digit", hourCycle: "h23" });
/** ms -> "Dec 9, 2026, 10:00 AM ET" (the page's own format: public/js/admin-payments.js when()) */
function etText(ms) {
  const d = new Date(n0(ms));
  if (!n0(ms) || Number.isNaN(d.getTime())) return "";
  return etFmt.format(d).replace(/[\u202f\u00a0]/g, " ") + " ET";
}
/** ms -> "2026-12-09 10:00:00" in New York (the CSV's when_ny) */
function nyStamp(ms) {
  const p = {};
  for (const x of nyParts.formatToParts(new Date(n0(ms)))) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

// ── CSV ──
const CSV_COLS = ["when_utc", "when_ny", "kind", "method", "account", "what", "amount", "currency", "coin_amount", "coin", "chain", "status", "refunded",
                  "charged_back", "kept", "dispute", "points_to_donor", "bonus_points", "stripe_ref", "ref"];
/** one cell: a spreadsheet never runs it as a formula (a leading = + - @ tab or CR gets a '), then quoted if it needs to be */
function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const dollars = (c) => (n0(c) / 100).toFixed(2);
function accountLabel(p) {
  if (p.who === "account") return p.account;
  if (p.who === "deleted") return "deleted account";
  if (p.who === "wallet") return "unlinked wallet " + p.wallet;
  return "unknown account";
}
/** The rows the filters pick (not paged; at most 10,000, newest first) as CSV text. -> {text, rows, capped} */
async function csv(opts = {}) {
  const o = options(opts);
  const W = whereOf(o);
  const rows = (await rowsWhere(W.sql, W.args, "ORDER BY x.at_ms DESC, x.ref DESC LIMIT ?", [CSV_MAX + 1])).map(present);
  const capped = rows.length > CSV_MAX;
  if (capped) rows.length = CSV_MAX;
  const lines = [CSV_COLS.join(",")];
  for (const p of rows) {
    const status = p.status_word + (p.status === "not_counted" && p.raw_status ? " (" + p.raw_status + ")" : "");
    lines.push([
      new Date(p.at).toISOString().replace(/\.\d{3}Z$/, "Z"), nyStamp(p.at), p.kind, p.method, accountLabel(p), p.what, dollars(p.cents), p.currency,
      p.coin_amount || "", p.coin || "", p.chain_name || "", status, dollars(p.refunded_cents), dollars(p.charged_back_cents), p.kept_cents == null ? "" : dollars(p.kept_cents),
      p.dispute, p.pts_donor == null ? "" : p.pts_donor, p.pts_bonus == null ? "" : p.pts_bonus, p.ext_ref || "", p.ref,
    ].map(csvCell).join(","));
  }
  return { text: "\ufeff" + lines.join("\r\n") + "\r\n", rows: rows.length, capped };
}

// ── the alert switch (payments_settings) ──
let ready = null;
function init() {
  if (!ready) {
    ready = runQuery("CREATE TABLE IF NOT EXISTS payments_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER, actor TEXT)")
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}
function readSettings(r) {
  let v = "off";
  try { v = r ? JSON.parse(r.value) : "off"; } catch (e) { v = "off"; }
  const updated = r ? n0(r.updated) || null : null;
  return { alerts: ALERT_MODES.includes(v) ? v : "off", updated, actor: r ? r.actor || null : null, when: updated ? etText(updated) : null };
}
/** -> {alerts: "off" | "inbox" | "inbox_telegram", updated, actor, when (New York time)}; off unless an admin turned it on */
async function getSettings() {
  await init();
  return readSettings((await getQuery("SELECT value, updated, actor FROM payments_settings WHERE key = 'alerts'"))[0]);
}
/** Admin: set the alert switch (audited). admin = {userId, username}. Throws {refuse} on a bad value. */
async function setSettings(admin, b = {}) {
  const v = b.alerts;
  if (!ALERT_MODES.includes(v)) throw Object.assign(new Error("Pick off, inbox or inbox + Telegram."), { refuse: true, status: 400 });
  await init();
  const AA = require("./adminaudit");
  await AA.init();                             // before the transaction (never a memoized init inside one)
  await require("./dbUtils").tx(async () => {
    // "before" read inside the transaction: two flips at once audit what each really replaced
    const before = readSettings((await getQuery("SELECT value, updated, actor FROM payments_settings WHERE key = 'alerts'"))[0]).alerts;
    await runQuery(`INSERT INTO payments_settings (key, value, updated, actor) VALUES ('alerts', ?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated, actor = excluded.actor`,
                   [JSON.stringify(v), clock(), admin.username || admin.userId || null]);
    await AA.record({ userId: admin.userId, username: admin.username }, "payments_alerts", null, { before, after: v });
  });
  return getSettings();
}

// ── optional new-payment alerts (off by default) ──
const sent = [];                               // inbox mode's hourly limit
const money = (cents, cur) => (String(cur || "usd").toLowerCase() === "usd" ? "$" : String(cur).toUpperCase() + " ") +
  (n0(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const shortAddr = (a) => (a && a.length > 12 ? a.slice(0, 4) + "…" + a.slice(-3) : a || "");
/** the payments page, searched for one payment by its own ref (whereOf: a reference from its start); ":" stays as it is */
const findLink = (find) => "/admin/payments?ps=all&pq=" + encodeURIComponent(String(find)).replace(/%3A/gi, ":");
/**
 * A payment just landed: tell the admins, if the switch says so. Fire and forget from the rails AFTER their transaction committed
 * (never awaited by a webhook). p = {ref, find? (the payment's row ref on this page when it isn't ref: a crypto transfer's id),
 * kind: donation|subscription, method: card|crypto, cents, currency, userId | wallet, held?, unclaimed? (crypto from a wallet nobody
 * linked), coin_amount?, coin?, chain?, tier?}. -> {sent, mode}
 * The notice NEVER names the account: it's kept in every Admin's inbox (and Telegram can't be recalled), so a name there would outlive
 * the account's deletion. It links to the payment instead, where this page's rules (a deleted account's name never shows) apply. A
 * wallet nobody linked is no account: its short address is the payer's only name.
 */
async function alertNew(p = {}) {
  const mode = (await getSettings()).alerts;
  if (mode === "off") return { sent: false, mode };
  const ref = String(p.ref || "").slice(0, 80);
  if (!ref) return { sent: false, mode };
  const link = findLink(String(p.find || ref).slice(0, 80));
  const amt = p.method === "crypto" && p.coin_amount && p.coin
    ? `${p.coin_amount} ${p.coin}${p.chain ? " (" + (chainInfo(p.chain).name || p.chain) + ")" : ""}` : money(p.cents, p.currency);
  const what = p.kind === "subscription" ? "subscription" + (TIER_NAMES[p.tier] ? " (" + TIER_NAMES[p.tier] + ")" : "") : "donation";
  const title = p.unclaimed ? `💵 Crypto received from an unlinked wallet: ${amt}`
    : p.held ? `💵 Crypto donation held for review: ${amt}` : `💵 New ${what}: ${amt}${p.method === "card" ? " by card" : ""}`;
  const body = !p.userId && p.wallet ? `unlinked wallet ${shortAddr(String(p.wallet))} · ${link}` : "Who paid: " + link;
  if (mode === "inbox_telegram") {
    const r = await require("./opsalerts").alert({ source: "payments", ref, title, body });
    return { sent: !r.limited, mode };
  }
  const t = clock();
  while (sent.length && t - sent[0] >= 3600e3) sent.shift();
  if (sent.length >= ALERT_MAX) return { sent: false, mode, limited: true };
  sent.push(t);
  const inbox = require("./inbox");
  let n = 0;
  for (const u of await require("./opsalerts").admins()) {
    if (await inbox.addSafe(u.userId, { kind: "admin", title, body, link, ref: "ops:payments:" + ref, telegram: false })) n++;
  }
  return { sent: n > 0, mode, inbox: n };
}

// ── routes ──
function stripeOn() { try { return require("./stripebilling").enabled() === true; } catch (e) { return false; } }
function register(app, { addUser }) {
  init().catch((e) => console.error("[payments] init:", e.message));
  const SP = require("./siteperms");
  const guard = require("./middleware/authGuard");
  const head = (res) => { res.set("Cache-Control", "no-store"); res.set("X-Robots-Tag", "noindex"); };
  /** the viewer by their class in the database -> {userId, username} | null (the response was sent) */
  async function viewer(req, res) {
    if (!req.user || !req.user.userId) { res.status(401).json({ ok: false, error: "Sign in first." }); return null; }
    const me = (await getQuery("SELECT userId, username, class FROM users WHERE userId = ?", [req.user.userId]))[0] || null;
    if (!SP.can(me, "payments.view")) { res.status(403).json({ ok: false, error: "Admins only." }); return null; }
    return { userId: me.userId, username: me.username };
  }
  // the totals come with page 1, and whenever the page asks (totals=1: it opened on a later page and has none yet)
  app.get("/api/admin/payments", addUser, async (req, res) => {
    head(res);
    try {
      if (!(await viewer(req, res))) return;
      const q = req.query || {};
      const o = options(q);
      const out = { ok: true, list: await list(o), attention: await attention(), stripe: stripeOn() };
      if (out.list.page === 1 || q.totals === "1") out.totals = await totals();
      res.json(out);
    } catch (e) {
      console.error("[payments]", e.message);
      res.status(500).json({ ok: false, error: "Couldn't load the payments - try again." });
    }
  });
  app.get("/api/admin/payments.csv", addUser, async (req, res) => {
    head(res);
    try {
      const me = await viewer(req, res);
      if (!me) return;
      const o = options(req.query || {});
      const c = await csv(o);
      const { page, ...filters } = o;
      await require("./adminaudit").record(me, "payments_export", null, { rows: c.rows, capped: c.capped, filters });
      res.set("Content-Type", "text/csv; charset=utf-8");
      res.set("Content-Disposition", `attachment; filename=payments-${JF.nyDay(clock())}.csv`);
      res.send(c.text);
    } catch (e) {
      console.error("[payments] csv:", e.message);
      res.status(500).json({ ok: false, error: "Couldn't make the CSV - try again." });
    }
  });
  app.post("/api/admin/payments/settings", addUser, async (req, res) => {
    head(res);
    try {
      const me = await viewer(req, res);
      if (!me) return;
      if (!guard.sameSite(req) || !req.is("application/json")) return res.status(403).json({ ok: false, error: "Security check failed - reload the page." });
      res.json({ ok: true, settings: await setSettings(me, req.body || {}) });
    } catch (e) {
      if (e && e.refuse) return res.status(e.status || 400).json({ ok: false, error: e.message });
      console.error("[payments] settings:", e.message);
      res.status(500).json({ ok: false, error: "Something went wrong - nothing changed." });
    }
  });
  // the page: the admin area's gate first (Admins and Staff; anyone else -> /login), then payments.view by the account's class in the
  // database: Staff see "Admins only." and the page never asks for the data. public/js/admin-payments.js draws it.
  app.get("/admin/payments", addUser, SP.gate(), async (req, res) => {
    head(res);
    try {
      const me = (await getQuery("SELECT userId, username, class FROM users WHERE userId = ?", [req.user.userId]))[0] || null;
      const allowed = SP.can(me, "payments.view");
      res.render("admin/payments", {
        user: req.user.username, title: "Admin · Donations & purchases", me, allowed, isAdmin: SP.can(me, "admin.sensitive_overview"),
        section: allowed ? "payments" : "economy", navPage: allowed ? null : "/admin/payments",
        today: JF.nyDay(clock()), stripe: allowed ? stripeOn() : null, settings: allowed ? await getSettings() : null,
      });
    } catch (e) {
      console.error("[payments] page:", e.message);
      res.status(500).send("Couldn't load the admin page.");
    }
  });
}

module.exports = {
  init, register, list, totals, attention, csv, csvCell, options, present, coinAmount, eventLine, etText, nyStamp, getSettings, setSettings, alertNew,
  STATUS_WORDS, GROUPS, HOLD_WORDS, TIER_NAMES, OK_OUTCOMES, ROUTINE_IGNORED, REVERSAL_TYPES, ALERT_MODES, CSV_COLS, PER, CSV_MAX,
  _setClock: (fn) => { clock = fn || (() => Date.now()); }, _resetAlerts: () => { sent.length = 0; },
  /** tests: the list's SQL with no filter (EXPLAIN QUERY PLAN) */
  _sql: async () => { const b = baseSql(await schema()); return b ? `SELECT * FROM (${b}) x` : "SELECT 1"; },
};
