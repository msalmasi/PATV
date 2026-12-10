// Tests for payments.js, the /admin/payments query module: every source mapped onto the one row shape, nothing counted twice, the
// status words, points, accounts (deleted / unknown / an unlinked wallet), totals on New York day edges and per currency, the
// filters (paging, a search with literal % and _, a wallet prefix), "Needs a look", the CSV (quoting, the formula guard), an empty
// database, and that the module never calls Stripe or the network. Made-up people and ids; a temp database.
//   node --test test/payments.test.js     (temp DB; NODE_PATH = the site's node_modules)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "payments-test-"));
process.chdir(tmp);
delete process.env.STAGING;
for (const k of ["STRIPE_ENABLED", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]) delete process.env[k];
process.env.SECRET_KEY = "test-secret";
process.env.PAD_DIR = path.join(tmp, "pad");
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const PAY = require(path.join(repo, "payments"));

const D = (iso) => Date.parse(iso);
const NOW = D("2026-12-09T15:00:00Z");          // 10:00 in New York; New York's Dec 9 began at 05:00 UTC
PAY._setClock(() => NOW);
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WALLET = "7xKpUnL1nkedWa11etAddre55ForTests1111113fQ";

// no network, ever: any fetch is a failure
const realFetch = global.fetch;
let fetched = 0;
global.fetch = () => { fetched++; throw new Error("no network in tests"); };

async function user(id, name, extra = {}) {
  await runQuery("INSERT INTO users (userId, username, displayname, password, archived_at) VALUES (?, ?, ?, 'x', ?)",
                 [id, name, extra.displayname || name, extra.archived_at || null]);
}
async function cardLog(ref, userId, cents, at, o = {}) {
  await runQuery(`INSERT INTO donation_usd_log (ref, user_id, via, paid_at, usd_cents, status, session, over_limit, over_global, pat, created)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                 [ref, userId, o.via || "card", at, cents, o.status || "credited", o.session || null, o.over_limit || 0, o.over_global || 0, o.pat || 0, at]);
}
async function credit(ref, userId, cents, pat, bonus, o = {}) {
  await runQuery(`INSERT INTO donation_credits (ref, user_id, via, payment_intent, usd_cents, pat, bonus, created, refunded_cents, disputed_cents)
                  VALUES (?, ?, 'card', ?, ?, ?, ?, ?, ?, ?)`, [ref, userId, "pi_" + ref, cents, pat, bonus, NOW, o.refunded || 0, o.disputed || 0]);
}
async function claim(id, userId, amount, meta, created) {
  await runQuery("INSERT INTO reserve_claims (claimId, flow, userId, type, amount, created, meta) VALUES (?, 'mint:donation', ?, 'donation', ?, ?, ?)",
                 [id, userId, amount, created, meta == null ? null : JSON.stringify(meta)]);
}
let cpN = 0;
async function cryptoRow(status, cents, at, o = {}) {
  const n = ++cpN;
  const tx = o.tx || "TX" + n;
  const id = o.id || `${o.chain || "sol"}:${tx}:0`;
  await runQuery(`INSERT INTO crypto_payments (id, chain, token, token_addr, tx, idx, block, src_addr, dst_addr, raw_amount, usd_cents, status, user_id, pat, bonus,
                  seen, hold_reason, claim_id) VALUES (?, ?, ?, ?, ?, '0', 1, ?, 'RECEIVER', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                 [id, o.chain || "sol", o.token || "USDC", USDC_SOL, tx, o.wallet || "SRC" + n, o.raw || String(cents * 10000), cents, status,
                  o.user || null, o.pat == null ? null : o.pat, o.bonus == null ? null : o.bonus, at, o.hold || null, o.claim || null]);
  return id;
}
async function sub(id, tier, target, stripeSub, through) {
  await runQuery(`INSERT INTO premium_subs (id, tier, target, stripe_sub, stripe_through, started, updated) VALUES (?, ?, ?, ?, ?, 1, 1)`,
                 [id, tier, target, stripeSub, through || 0]);
}
async function invoice(ref, subId, tier, target, payer, cents, currency, at, o = {}) {
  await runQuery(`INSERT INTO premium_ledger (ref, sub_id, tier, target, kind, payer_id, amount, days, routing, via, created) VALUES (?, ?, ?, ?, ?, ?, 0, 30, ?, ?, ?)`,
                 [ref, subId, tier, target, o.kind || "stripe", payer, JSON.stringify({ currency, amount_paid: cents }), o.via || "stripe", at]);
}
async function stripeEvent(id, type, outcome, received) {
  await runQuery("INSERT INTO stripe_events (id, type, created, received, outcome) VALUES (?, ?, 1, ?, ?)", [id, type, received, outcome]);
}

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, level INTEGER DEFAULT 0, avatar TEXT, archived_at INTEGER)`);
  await runQuery("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT, type TEXT, points INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, note TEXT)");
});

test("an empty database: no rows, zero totals, nothing needs a look - never NaN or undefined", async () => {
  const l = await PAY.list({});
  assert.deepEqual(l.rows, []);
  assert.equal(l.total, 0);
  assert.equal(l.pages, 1);
  const t = await PAY.totals(NOW);
  assert.equal(t.today, "2026-12-09");
  assert.deepEqual(t.ranges.map((r) => [r.key, r.label, r.currencies.length]), [["today", "Today", 0], ["d7", "7 days", 0], ["d30", "30 days", 0], ["all", "All time", 0]]);
  assert.deepEqual(t.pending, { n: 0, cents: 0 });
  assert.deepEqual(t.months, []);
  const a = await PAY.attention(NOW);
  assert.deepEqual([a.crypto, a.flagged, a.stripe], [[], [], []]);
  const c = await PAY.csv({});
  assert.equal(c.rows, 0);
  assert.equal(c.text, "\ufeff" + PAY.CSV_COLS.join(",") + "\r\n");
  assert.ok(!/NaN|undefined/.test(JSON.stringify([l, t, a])));
});

// ── the fixture ──
const U = { alice: "u-alice", bob: "u-bob", carol: "u-carol", dave: "u-dave", erin: "u-erin", frank: "u-frank", gone: "u-gone", tomb: "u-tomb" };
let filled = false;
async function fill() {
  if (filled) return;
  filled = true;
  // the rails' own tables, as they create them
  await require(path.join(repo, "funding")).init();
  await require(path.join(repo, "donationpromo")).init();
  await require(path.join(repo, "cryptopay")).init();
  await require(path.join(repo, "premium")).init();
  await require(path.join(repo, "rooms")).init();
  await require(path.join(repo, "stripebilling")).init();
  await require(path.join(repo, "supportpage")).init();
  await runQuery("CREATE TABLE IF NOT EXISTS account_deletions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, state TEXT NOT NULL, requested_at INTEGER, execute_at INTEGER)");
  for (const n of ["alice", "bob", "carol", "dave", "erin", "frank"]) await user(U[n], n);
  await user(U.gone, "gone-person");
  await runQuery("INSERT INTO account_deletions (user_id, state, requested_at, execute_at) VALUES (?, 'done', 1, 1)", [U.gone]);
  await user(U.tomb, "deleted-7f3a", { displayname: "Deleted user", archived_at: 1 });
  await runQuery("INSERT INTO support_prefs (user_id, show_name, updated) VALUES (?, 1, 1)", [U.bob]);
  // a) card donations
  await cardLog("don-evt_a1", U.alice, 500, D("2026-12-09T05:00:00Z"), { session: "cs_test_a1" });                 // 00:00 New York: today
  await cardLog("don-evt_b1", U.bob, 2500, D("2026-12-09T04:59:59Z"), { session: "cs_test_b1", pat: 14000 });       // 23:59:59 the day before
  await credit("don-evt_b1", U.bob, 2500, 12000, 2000);
  await claim("don-evt_b1", U.bob, 12000, { usd_cents: 2500, bonus: 2000 }, "2026-12-09 04:59:59");                // has its log row: counted once
  await cardLog("don-evt_c1", U.carol, 5000, D("2026-12-05T12:00:00Z"));
  await credit("don-evt_c1", U.carol, 5000, 24000, 0, { refunded: 2000 });                                         // part refunded
  await cardLog("don-evt_d1", U.dave, 1000, D("2026-12-01T12:00:00Z"));
  await credit("don-evt_d1", U.dave, 1000, 5000, 0, { refunded: 1000 });                                           // refunded
  await cardLog("don-evt_e1", U.erin, 3000, D("2026-11-20T12:00:00Z"));
  await credit("don-evt_e1", U.erin, 3000, 15000, 0, { disputed: 3000 });
  await runQuery("INSERT INTO donation_disputes (id, ref, state, cents, opened, updated) VALUES ('dp_e1', 'don-evt_e1', 'open', 3000, 1, 1)");
  await cardLog("don-evt_f1", U.frank, 4000, D("2026-11-15T12:00:00Z"));
  await credit("don-evt_f1", U.frank, 4000, 20000, 0, { disputed: 4000 });
  await runQuery("INSERT INTO donation_disputes (id, ref, state, cents, opened, updated) VALUES ('dp_f1', 'don-evt_f1', 'lost', 4000, 1, 2)");
  await cardLog("don-evt_a2", U.alice, 1500, D("2026-11-01T12:00:00Z"));
  await credit("don-evt_a2", U.alice, 1500, 7500, 0);
  await runQuery("INSERT INTO donation_disputes (id, ref, state, cents, opened, updated) VALUES ('dp_a2', 'don-evt_a2', 'won', 1500, 1, 2)");
  await cardLog("don-evt_g1", U.gone, 700, D("2026-10-20T12:00:00Z"));
  await cardLog("don-evt_t1", U.tomb, 300, D("2026-10-21T12:00:00Z"));
  await cardLog("don-evt_u1", "u-nobody", 200, D("2026-10-22T12:00:00Z"));
  await cardLog("don-evt_o1", U.bob, 10000, D("2026-12-08T15:00:00Z"), { over_limit: 1 });
  await cardLog("don-evt_open", U.carol, 9900, D("2026-12-08T16:00:00Z"), { status: "open" });                    // a checkout never paid
  // b) a card donation from before the log; a promo correction and a $0 claim never are
  await claim("don-evt_early1", U.bob, 5000, { usd_cents: 1000, bonus: 500 }, "2026-10-05 12:00:00");
  await claim("promofix-1", U.carol, 300, { usd_cents: 0 }, "2026-10-06 12:00:00");
  await claim("don-evt_zero", U.carol, 300, { usd_cents: 0 }, "2026-10-06 12:00:00");
  // c) crypto
  const cr1 = await cryptoRow("credited", 2500, D("2026-12-07T12:00:00Z"), { user: U.carol, pat: 0, bonus: 0, raw: "25000000" });
  await cardLog("cdon-0123456789abcdef", U.carol, 2500, D("2026-12-07T12:00:00Z"), { via: "crypto" });              // its log row: not a second payment
  await claim("cdon-0123456789abcdef", U.carol, 1, { usd_cents: 2500 }, "2026-12-07 12:00:00");                     // nor its claim
  await cryptoRow("unclaimed", 1000, D("2026-12-06T10:00:00Z"), { wallet: WALLET });
  await cryptoRow("held", 150000, D("2026-12-06T09:00:00Z"), { user: U.dave, hold: "daily_limit" });
  await cryptoRow("suspect", 500, D("2026-12-05T12:00:00Z"), { user: U.erin });
  await cryptoRow("pending", 100, D("2026-12-08T10:00:00Z"), { chain: "eth", token: "USDT", raw: "1000000" });
  await cryptoRow("verifying", 200, D("2026-12-08T09:00:00Z"), { chain: "base" });
  await cryptoRow("final", 300, D("2026-12-08T08:00:00Z"));
  for (const [s, i] of [["dust", 1], ["ignored", 2], ["rejected", 3], ["dropped", 4]]) await cryptoRow(s, i === 1 ? 50 : 400, D(`2026-11-0${i}T10:00:00Z`));
  await cryptoRow("refunded", 2000, D("2026-11-25T12:00:00Z"), { user: U.erin });
  // d) card subscriptions
  await runQuery("INSERT INTO rooms_registry (room_id, slug, title) VALUES ('patv:testpad', 'testpad', 'Test Pad')");
  await sub(1, "prime_time", "patv:testpad", "sub_active", D("2027-01-08T12:00:00Z"));
  await sub(2, "season_pass", U.alice, null, D("2026-12-28T12:00:00Z"));
  await sub(3, "prime_plus", "patv:otherpad", "sub_trial", 0);
  await sub(4, "season_pass", U.dave, "sub_eur", 0);
  await invoice("stripe:in_s1", 1, "prime_time", "patv:testpad", U.erin, 999, "usd", D("2026-12-08T12:00:00Z"));
  await invoice("stripe:in_s2", 2, "season_pass", U.alice, U.frank, 499, "usd", D("2026-11-28T12:00:00Z"));
  await invoice("stripe:in_s3", 3, "prime_plus", "patv:otherpad", U.erin, 0, "usd", D("2026-12-02T12:00:00Z"));
  await invoice("stripe:in_s4", 4, "season_pass", U.dave, U.dave, 500, "EUR", D("2026-12-09T06:00:00Z"));
  await invoice("stripe:cs_s1", 1, "prime_time", "patv:testpad", U.erin, 0, "usd", D("2026-12-08T11:00:00Z"), { kind: "stripe_checkout" });   // not a payment
  await invoice("web-buy-1", 1, "prime_time", "patv:testpad", U.erin, 0, "usd", D("2026-12-08T11:00:00Z"), { kind: "buy", via: "web" });          // points
  // Stripe events
  const day = 86400e3;
  await stripeEvent("evt_ok1", "checkout.session.completed", "donation-perks", NOW - 1 * day);
  await stripeEvent("evt_ok2", "invoice.paid", "extended", NOW - 2 * day);
  await stripeEvent("evt_link", "checkout.session.completed", "linked", NOW - 2 * day);
  await stripeEvent("evt_sub1", "customer.subscription.created", "ignored", NOW - 20 * day);
  await stripeEvent("evt_sub2", "customer.subscription.updated", "unknown-subscription", NOW - 19 * day);
  await stripeEvent("evt_fail", "invoice.payment_failed", "failed-noted", NOW - 18 * day);
  await stripeEvent("evt_ref", "charge.refunded", "ignored", NOW - 3 * day);
  await stripeEvent("evt_null", "invoice.paid", null, NOW - 4 * day);
  await stripeEvent("evt_old", "invoice.payment_failed", "failed-noted", NOW - 100 * day);
  // routine: nothing to do, never listed
  await stripeEvent("evt_exp", "checkout.session.expired", "ignored", NOW - 5 * day);
  await stripeEvent("evt_renew", "customer.subscription.updated", "ignored", NOW - 5 * day);
  await stripeEvent("evt_fw", "charge.dispute.funds_withdrawn", "ignored", NOW - 6 * day);
  await stripeEvent("evt_unl2", "customer.subscription.deleted", "already-unlinked", NOW - 6 * day);
  await stripeEvent("evt_cref", "charge.refunded", "card-refund", NOW - 6 * day);
  // a dispute that matched no payment: listed, and counted under the tiles (with evt_ref)
  await stripeEvent("evt_dsp", "charge.dispute.created", "ignored", NOW - 7 * day);
  return cr1;
}
const all = async (o = {}) => (await PAY.list({ status: "all", ...o })).rows;
const byRef = async (ref) => (await all()).find((r) => r.ref === ref);

test("every source maps onto one row shape; credited crypto, its log row and its claim are one payment", async () => {
  await fill();
  const rows = await all();
  assert.equal(rows.length, 28, "11 card donations + 1 from before the log + 12 crypto transfers + 4 paid invoices");
  const keys = Object.keys(rows[0]).sort();
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), keys, r.ref);
  assert.ok(!rows.some((r) => r.ref.startsWith("cdon-")), "the crypto rail's log row / claim never shows as a card donation");
  assert.equal(rows.filter((r) => r.method === "crypto").length, 12);
  assert.ok(!rows.some((r) => r.ref === "don-evt_open"), "an open checkout isn't a payment");
  assert.ok(!rows.some((r) => ["promofix-1", "don-evt_zero", "stripe:cs_s1", "web-buy-1"].includes(r.ref)));
  assert.equal(rows.filter((r) => r.ref === "don-evt_b1").length, 1, "a log row with a claim: once");
  const early = rows.find((r) => r.ref === "don-evt_early1");
  assert.deepEqual([early.kind, early.method, early.cents, early.at, early.account, early.status, early.pts_donor, early.pts_bonus],
                   ["donation", "card", 1000, D("2026-10-05T12:00:00Z"), "bob", "paid", 5000, 500]);
  // newest first
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].at >= rows[i].at);
  // a card donation
  const b1 = await byRef("don-evt_b1");
  assert.deepEqual([b1.who, b1.account, b1.listed, b1.what, b1.cents, b1.currency, b1.method, b1.ext_ref, b1.status_word],
                   ["account", "bob", true, "Support PATV", 2500, "usd", "card", "cs_test_b1", "paid"]);
  // crypto
  const cr = rows.find((r) => r.method === "crypto" && r.status === "paid");
  assert.deepEqual([cr.account, cr.coin_amount, cr.coin, cr.chain, cr.chain_name, cr.cents, cr.points],
                   ["carol", "25.00", "USDC", "sol", "Solana", 2500, "perks"]);
  assert.match(cr.explorer, /^https:\/\/solscan\.io\/tx\/TX\d+$/);
  assert.equal(cr.ext_ref, null);
  assert.equal(cr.wallet, null, "a named account's sending address isn't sent (only an unlinked wallet's is)");
  // subscriptions
  const s1 = await byRef("stripe:in_s1");
  assert.deepEqual([s1.kind, s1.method, s1.what, s1.account, s1.cents, s1.currency, s1.status, s1.sub_state, s1.ext_ref, s1.points],
                   ["subscription", "card", "Prime Time · Test Pad", "erin", 999, "usd", "paid", "active", "in_s1", null]);
  const s2 = await byRef("stripe:in_s2");
  assert.deepEqual([s2.what, s2.account, s2.sub_state], ["Season Pass · @alice", "frank", "cancelled"]);
  const s3 = await byRef("stripe:in_s3");
  assert.deepEqual([s3.what, s3.status, s3.status_word, s3.cents], ["Prime Time Plus · patv:otherpad", "trial", "trial", 0], "a $0 trial invoice; a pad with no registry row: its id");
  const s4 = await byRef("stripe:in_s4");
  assert.deepEqual([s4.currency, s4.cents], ["eur", 500]);
});

test("status words for every state: part refunded, refunded, disputed, charged back, a dispute won, crypto states", async () => {
  await fill();
  const st = async (ref) => { const r = await byRef(ref); return [r.status, r.status_word, r.refunded_cents, r.charged_back_cents, r.dispute]; };
  assert.deepEqual(await st("don-evt_a1"), ["paid", "paid", 0, 0, "none"]);
  assert.deepEqual(await st("don-evt_c1"), ["part_refunded", "part refunded", 2000, 0, "none"]);
  assert.deepEqual(await st("don-evt_d1"), ["refunded", "refunded", 1000, 0, "none"]);
  assert.deepEqual(await st("don-evt_e1"), ["disputed", "disputed", 0, 0, "open"]);
  assert.deepEqual(await st("don-evt_f1"), ["charged_back", "charged back", 0, 4000, "lost"]);
  assert.deepEqual(await st("don-evt_a2"), ["paid", "paid", 0, 0, "won"]);
  const crypto = Object.fromEntries((await all({ method: "crypto" })).map((r) => [r.raw_status, [r.status, r.status_word]]));
  assert.deepEqual(crypto, {
    credited: ["paid", "paid"], unclaimed: ["unclaimed", "received, no account"], held: ["held", "held for review"], suspect: ["suspect", "needs a look"],
    pending: ["confirming", "confirming"], verifying: ["confirming", "confirming"], final: ["confirming", "confirming"],
    dust: ["not_counted", "not counted"], ignored: ["not_counted", "not counted"], rejected: ["not_counted", "not counted"], dropped: ["not_counted", "not counted"],
    refunded: ["refunded_offsite", "refunded (off-site)"],
  });
  const held = (await all({ method: "crypto" })).find((r) => r.raw_status === "held");
  assert.equal(held.hold_reason, "daily_limit");
  assert.equal(PAY.HOLD_WORDS[held.hold_reason], "over the member's daily limit");
  const refunded = (await all({ method: "crypto" })).find((r) => r.raw_status === "refunded");
  assert.equal(refunded.refunded_cents, 2000, "refunded off-site: all of it");
});

test("points: to the donor and the incentive bonus, perks only, none for subscriptions or crypto not counted", async () => {
  await fill();
  const p = async (ref) => { const r = await byRef(ref); return [r.points, r.pts_donor, r.pts_bonus]; };
  assert.deepEqual(await p("don-evt_b1"), ["points", 12000, 2000]);
  assert.deepEqual(await p("don-evt_c1"), ["points", 24000, 0]);
  assert.deepEqual(await p("don-evt_a1"), ["perks", 0, 0]);
  assert.deepEqual(await p("stripe:in_s1"), [null, null, null]);
  const pending = (await all({ method: "crypto", status: "pending" }))[0];
  assert.deepEqual([pending.points, pending.pts_donor], [null, null]);
  // crypto held, then refunded off-site: it was never credited - no points and no perks ("perks only" would say the donor got them)
  const off = (await all({ method: "crypto" })).find((r) => r.raw_status === "refunded");
  assert.deepEqual([off.status, off.points, off.pts_donor, off.pts_bonus], ["refunded_offsite", null, null, null]);
  const V = require(path.join(repo, "public", "js", "admin-payments.js"));
  assert.equal(V.rowView(off)[6].text, "", "the Points cell is empty");
});

test("accounts: a deleted one, the deleted-account tombstone, an unknown one, an unlinked wallet - never linked", async () => {
  await fill();
  const g = await byRef("don-evt_g1"), t = await byRef("don-evt_t1"), u = await byRef("don-evt_u1");
  assert.deepEqual([g.who, g.account], ["deleted", null]);
  assert.deepEqual([t.who, t.account], ["deleted", null], "archived + 'Deleted user'");
  assert.deepEqual([u.who, u.account], ["unknown", null]);
  const w = (await all({ method: "crypto" })).find((r) => r.raw_status === "unclaimed");
  assert.deepEqual([w.who, w.account, w.wallet], ["wallet", null, WALLET]);
  const c = await PAY.csv({ status: "all" });
  assert.match(c.text, /,deleted account,/);
  assert.match(c.text, /,unknown account,/);
  assert.ok(c.text.includes(",unlinked wallet " + WALLET + ","));
  assert.ok(!c.text.includes("gone-person") && !c.text.includes("deleted-7f3a"), "a deleted account's old or tombstone name is never shown");
});

test("a deleted account's crypto: no sending address in the row, and a search by that address never finds it", async () => {
  await fill();
  const GONE_WALLET = "GoneWa11etAddre55ReusedByAnother1111111xyz";
  const id = await cryptoRow("credited", 900, D("2026-09-10T12:00:00Z"), { user: U.gone, wallet: GONE_WALLET, pat: 0, bonus: 0 });
  const mine = await cryptoRow("credited", 800, D("2026-09-11T12:00:00Z"), { user: U.dave, wallet: GONE_WALLET, pat: 0, bonus: 0 });   // the wallet's new owner
  try {
    const g = await byRef(id);
    assert.deepEqual([g.who, g.account, g.wallet], ["deleted", null, null]);
    const found = (await PAY.list({ q: GONE_WALLET.slice(0, 10), status: "all" })).rows.map((r) => r.ref);
    assert.deepEqual(found, [mine], "the live account's transfer only: the deleted one isn't linked to it");
    assert.ok(!(await PAY.csv({ status: "all" })).text.includes(GONE_WALLET), "nor in the CSV");
  } finally {
    await runQuery("DELETE FROM crypto_payments WHERE id IN (?, ?)", [id, mine]);
  }
});

test("totals: Today / 7 / 30 days / all time on New York days, per currency, by method and kind; crypto not counted yet; by month", async () => {
  await fill();
  const t = await PAY.totals(NOW);
  const R = Object.fromEntries(t.ranges.map((r) => [r.key, r]));
  const usd = (k) => R[k].currencies.find((c) => c.currency === "usd");
  // today: alice's 00:00 New York donation; bob's at 23:59:59 the day before is not today
  assert.deepEqual(usd("today").total, { n: 1, received: 500, refunded: 0, charged_back: 0, kept: 500, disputes: 0, disputed: 0 });
  assert.deepEqual(R.today.currencies.map((c) => c.currency), ["usd", "eur"], "dollars first; another currency is kept apart");
  assert.deepEqual(R.today.currencies[1].total, { n: 1, received: 500, refunded: 0, charged_back: 0, kept: 500, disputes: 0, disputed: 0 });
  assert.equal(R.d7.from_day, "2026-12-03");
  assert.deepEqual(usd("d7").total, { n: 6, received: 21499, refunded: 2000, charged_back: 0, kept: 19499, disputes: 0, disputed: 0 });
  assert.deepEqual(usd("d7").card, { n: 5, received: 18999, refunded: 2000, charged_back: 0, kept: 16999, disputes: 0, disputed: 0 });
  assert.deepEqual(usd("d7").crypto, { n: 1, received: 2500, refunded: 0, charged_back: 0, kept: 2500, disputes: 0, disputed: 0 });
  assert.deepEqual(usd("d7").subscription, { n: 1, received: 999, refunded: 0, charged_back: 0, kept: 999, disputes: 0, disputed: 0 });
  assert.equal(R.d30.from_day, "2026-11-10");
  assert.deepEqual(usd("d30").total, { n: 11, received: 31998, refunded: 5000, charged_back: 4000, kept: 22998, disputes: 1, disputed: 3000 });
  assert.deepEqual(usd("all").total, { n: 16, received: 35698, refunded: 5000, charged_back: 4000, kept: 26698, disputes: 1, disputed: 3000 });
  assert.equal(usd("all").donation.n + usd("all").subscription.n, 16);
  assert.deepEqual(t.pending, { n: 5, cents: 151600 }, "confirming, held, unclaimed - not suspect, not the trial");
  assert.deepEqual(t.months.map((m) => [m.month, m.currency, m.n, m.received, m.refunded, m.charged_back, m.kept]), [
    ["2026-12", "usd", 7, 22499, 3000, 0, 19499],
    ["2026-12", "eur", 1, 500, 0, 0, 500],
    ["2026-11", "usd", 5, 10999, 2000, 4000, 4999],
    ["2026-10", "usd", 4, 2200, 0, 0, 2200],
  ]);
  // one millisecond before New York's midnight is the day before
  const t2 = await PAY.totals(D("2026-12-09T04:59:59.999Z"));
  assert.equal(t2.today, "2026-12-08");
  assert.deepEqual(t2.ranges[0].currencies.find((c) => c.currency === "usd").total.n, 3, "bob's 23:59:59, his over-limit one and erin's invoice - not alice's at 00:00");
  assert.equal(t2.ranges[0].currencies.find((c) => c.currency === "eur"), undefined, "nor a payment after today");
  assert.ok(!/NaN|undefined/.test(JSON.stringify(t)));
  assert.equal(t.unmatched, 2, "card refunds / disputes that matched no payment (all time): evt_ref + evt_dsp; not a routine follow-up, not a matched one");
});

test("the default list and the tiles count the same payments (a $0 trial is under Everything only)", async () => {
  await fill();
  const t = await PAY.totals(NOW);
  const tiles = t.ranges.find((r) => r.key === "all").currencies.reduce((s, c) => s + c.total.n, 0);
  const l = await PAY.list({});
  assert.equal(l.total, tiles);
  assert.ok(!l.rows.some((r) => r.status === "trial"));
  assert.ok((await PAY.list({ status: "all" })).rows.some((r) => r.ref === "stripe:in_s3" && r.status === "trial"));
});

test("filters: kind, method, status groups, New York dates, paging (50 a page, clamped)", async () => {
  await fill();
  assert.equal((await PAY.list({})).total, 17, "Counted (the default): every payment received - not the $0 trial");
  assert.equal((await PAY.list({ status: "refunds" })).total, 5);
  assert.equal((await PAY.list({ status: "pending" })).total, 6);
  assert.equal((await PAY.list({ status: "not_counted" })).total, 4);
  assert.equal((await PAY.list({ status: "all" })).total, 28);
  assert.equal((await PAY.list({ status: "bogus" })).filters.status, "counted");
  assert.equal((await PAY.list({ kind: "subscription" })).total, 3, "the paid invoices; the trial is under Everything");
  assert.equal((await PAY.list({ kind: "subscription", status: "all" })).total, 4);
  assert.equal((await PAY.list({ method: "crypto" })).total, 2, "counted crypto: credited + refunded off-site");
  // what the filtered rows add up to (the counted ones), per currency
  assert.deepEqual((await PAY.list({ q: "bob" })).sums, [{ currency: "usd", n: 3, received: 13500, refunded: 0, charged_back: 0, kept: 13500, disputes: 0, disputed: 0 }]);
  assert.deepEqual((await PAY.list({ q: "carol", status: "all" })).sums.map((c) => [c.currency, c.n, c.received, c.refunded, c.kept]), [["usd", 2, 7500, 2000, 5500]],
                   "carol's part-refunded card donation and her crypto one; not her open checkout");
  assert.deepEqual((await PAY.list({ status: "pending" })).sums, [], "nothing pending counts");
  assert.equal((await PAY.list({ kind: "donation", method: "card" })).total, 12);
  // from / to are New York days
  const today = await PAY.list({ from: "2026-12-09", to: "2026-12-09" });
  assert.deepEqual(today.rows.map((r) => r.ref).sort(), ["don-evt_a1", "stripe:in_s4"]);
  const dec8 = await PAY.list({ from: "2026-12-08", to: "2026-12-08" });
  assert.deepEqual(dec8.rows.map((r) => r.ref).sort(), ["don-evt_b1", "don-evt_o1", "stripe:in_s1"]);
  assert.equal((await PAY.list({ from: "not-a-day" })).filters.from, "");
  // only a real calendar day from 2000 to 9998: anything else is no date (9999-12-31 once made the list and the CSV fail; 0050 meant 1950)
  for (const bad of ["9999-12-31", "0050-01-01", "1999-12-31", "2026-02-30", "2026-13-01", "2026-00-10"]) {
    assert.deepEqual([PAY.options({ from: bad }).from, PAY.options({ to: bad }).to], ["", ""], bad);
  }
  assert.deepEqual([PAY.options({ from: "2024-02-29" }).from, PAY.options({ to: "9998-12-31" }).to], ["2024-02-29", "9998-12-31"], "a leap day; the last year");
  assert.equal((await PAY.list({ to: "9999-12-31", status: "all" })).total, 28, "ignored, never a 500");
  assert.equal((await PAY.csv({ from: "0050-01-01", to: "9999-12-31", status: "all" })).rows, 28);
  // paging: 45 more old payments -> 73 in all, two pages
  for (let i = 0; i < 45; i++) await cardLog("don-evt_page" + String(i).padStart(2, "0"), U.alice, 100, D("2026-09-01T12:00:00Z") + i * 1000);
  try {
    const p1 = await PAY.list({ status: "all" });
    assert.deepEqual([p1.total, p1.pages, p1.page, p1.rows.length, p1.per], [73, 2, 1, 50, 50]);
    const p2 = await PAY.list({ status: "all", page: 2 });
    assert.equal(p2.rows.length, 23);
    assert.equal(new Set([...p1.rows, ...p2.rows].map((r) => r.ref)).size, 73, "no row twice, none missing");
    assert.equal((await PAY.list({ status: "all", page: 9 })).page, 2, "a page past the end: the last page");
    assert.equal((await PAY.list({ page: "x" })).page, 1);
  } finally {
    await runQuery("DELETE FROM donation_usd_log WHERE ref LIKE 'don-evt_page%'");
  }
});

test("search an account: name or display name (a leading @ dropped, % and _ literal), a sending address from 6 characters", async () => {
  await fill();
  await user("u-ab1", "a_b1");
  await user("u-ab2", "axb1");
  await user("u-pct", "50%off");
  await user("u-pcx", "50xoff");
  for (const id of ["u-ab1", "u-ab2", "u-pct", "u-pcx"]) await cardLog("don-evt_q" + id, id, 100, D("2026-09-15T12:00:00Z"));
  try {
    const names = async (q) => (await PAY.list({ q, status: "all" })).rows.map((r) => r.account).sort();
    assert.deepEqual(await names("a_b"), ["a_b1"], "_ is a literal");
    assert.deepEqual(await names("50%"), ["50%off"], "% is a literal");
    assert.deepEqual(await names("@bob"), ["bob", "bob", "bob"], "a leading @ is dropped");
    assert.deepEqual(await names("BOB"), ["bob", "bob", "bob"], "any case");
    assert.deepEqual(await names("gone-person"), [], "a deleted account isn't found by its old name");
    const w = (await PAY.list({ q: WALLET.slice(0, 6), status: "all" })).rows;
    assert.deepEqual(w.map((r) => r.wallet), [WALLET], "a wallet by its first 6 characters");
    assert.deepEqual((await PAY.list({ q: WALLET.slice(0, 5), status: "all" })).rows, [], "5 characters: names only");
    assert.deepEqual((await PAY.list({ q: WALLET.slice(3, 12), status: "all" })).rows, [], "an address matches from its start");
  } finally {
    await runQuery("DELETE FROM donation_usd_log WHERE ref LIKE 'don-evt_qu-%'");
  }
});

test("search a reference: the Stripe one the list shows (cs_ / in_), a payment_intent (pi_), a transaction hash - from 6 characters", async () => {
  await fill();
  const TXH = "5vGkTxHashForSearchTest9a8b7c6d5e4f3g2h1";
  const id = await cryptoRow("credited", 600, D("2026-09-12T12:00:00Z"), { user: U.erin, pat: 0, bonus: 0, tx: TXH });
  try {
    const refs = async (q) => (await PAY.list({ q, status: "all" })).rows.map((r) => r.ref).sort();
    assert.deepEqual(await refs("cs_test_b1"), ["don-evt_b1"]);
    assert.deepEqual(await refs("in_s4x"), [], "an in_ id from its start, whole");
    assert.deepEqual(await refs("pi_don-evt_c1"), ["don-evt_c1"], "a points donation's payment_intent (donation_credits)");
    assert.deepEqual(await refs(TXH.slice(0, 12)), [id], "a transaction hash");
    assert.deepEqual(await refs("cs_te"), [], "5 characters: names only");
    // the row's own reference (what an admin alert links to: /admin/payments?ps=all&pq=<ref>)
    assert.deepEqual(await refs("don-evt_b1"), ["don-evt_b1"]);
    assert.deepEqual(await refs("stripe:in_s2"), ["stripe:in_s2"]);
    assert.deepEqual(await refs(id), [id], "a crypto transfer by its id");
  } finally {
    await runQuery("DELETE FROM crypto_payments WHERE id = ?", [id]);
  }
});

test("needs a look: crypto held / unclaimed / suspect with their /admin/crypto anchors, flagged donations, Stripe events off the normal path", async () => {
  await fill();
  const a = await PAY.attention(NOW);
  assert.deepEqual(a.crypto.map((r) => [r.status, r.link]), [["unclaimed", "/admin/crypto#unclaimed"], ["held", "/admin/crypto#held"], ["suspect", "/admin/crypto#suspect"]]);
  assert.deepEqual(a.flagged.map((r) => [r.ref, r.over_limit, r.over_global]), [["don-evt_o1", true, false]]);
  assert.deepEqual(a.stripe.map((e) => [e.id, e.outcome]), [
    ["evt_ref", "ignored"], ["evt_null", null], ["evt_dsp", "ignored"], ["evt_fail", "failed-noted"], ["evt_sub2", "unknown-subscription"],
  ], "newest first; the normal outcomes (donation-perks, extended, linked, card-refund, already-unlinked), routine events the site ignores " +
     "(a new subscription, a renewal, an expired checkout, a dispute's follow-up) and anything over 90 days old are left out");
  assert.equal(a.stripe.find((e) => e.id === "evt_sub2").line, "A card subscription at Stripe that the site can't match: look it up in Stripe.");
  assert.match(a.stripe.find((e) => e.id === "evt_ref").line, /^A card refund: it matches no payment the site recorded \(a donation that gave no points or a subscription, paid before refund tracking began/);
  assert.match(a.stripe.find((e) => e.id === "evt_ref").line, /isn't subtracted from Kept/);
  assert.match(a.stripe.find((e) => e.id === "evt_dsp").line, /^A card dispute: it matches no payment/);
  assert.match(a.stripe.find((e) => e.id === "evt_fail").line, /payment failed/);
  assert.equal(a.days, 90);
  for (const o of ["donation-credited", "donation-perks", "donation-dup", "extended", "extended-over-cap", "already", "upgraded", "dup", "already-unlinked",
                   "card-refund", "card-dispute", "card-inquiry", "card-dispute-won", "card-dispute-lost"]) assert.ok(PAY.OK_OUTCOMES.has(o), o);
  for (const t of ["customer.subscription.created", "customer.subscription.updated", "checkout.session.expired"]) assert.ok(PAY.ROUTINE_IGNORED.includes(t), t);
  for (const t of PAY.REVERSAL_TYPES) assert.ok(!PAY.ROUTINE_IGNORED.includes(t), "an ignored refund / dispute is always listed: " + t);
});

test("needs a look: a crypto donation over a limit is flagged too - matched by its mint claim, or (perks only) by account, time and amount", async () => {
  await fill();
  const at1 = D("2026-12-04T12:00:00Z"), at2 = D("2026-12-03T12:00:00Z"), at3 = D("2026-12-02T12:00:00Z");
  const a = await cryptoRow("credited", 30000, at1, { user: U.dave, pat: 100, bonus: 10, claim: "cdon-flagA" });
  await cardLog("cdon-flagA", U.dave, 30000, at1, { via: "crypto", over_limit: 1 });
  const b = await cryptoRow("credited", 40000, at2, { user: U.erin, pat: 0, bonus: 0 });
  await cardLog("cdon-flagB", U.erin, 40000, at2, { via: "crypto", over_global: 1 });
  const c = await cryptoRow("credited", 50000, at3, { user: U.frank, pat: 0, bonus: 0 });
  await cardLog("cdon-flagC", U.frank, 50001, at3, { via: "crypto", over_limit: 1 });   // another amount: not this transfer's row
  try {
    const f = (await PAY.attention(NOW)).flagged.map((r) => [r.ref, r.method, r.over_limit, r.over_global]);
    assert.deepEqual(f, [["don-evt_o1", "card", true, false], [a, "crypto", true, false], [b, "crypto", false, true]]);
    assert.equal((await byRef(c)).over_limit, false);
    const V = require(path.join(repo, "public", "js", "admin-payments.js"));
    const g = V.attention(await PAY.attention(NOW)).find((x) => /over a limit/.test(x.title));
    assert.match(g.items[1].text, /^300\.00 USDC · Solana \(~\$300\.00\) by crypto from @dave: counted, but over the member's daily limit$/);
  } finally {
    await runQuery("DELETE FROM crypto_payments WHERE id IN (?, ?, ?)", [a, b, c]);
    await runQuery("DELETE FROM donation_usd_log WHERE ref IN ('cdon-flagA', 'cdon-flagB', 'cdon-flagC')");
  }
});

test("card refunds and disputes of payments that gave no points (card_pay_refs / card_pay_disputes) are subtracted like the others", async () => {
  await fill();
  const T = await PAY.totals(NOW);
  const all0 = T.ranges.find((r) => r.key === "all").currencies.find((c) => c.currency === "usd").total;
  // alice's perks-only $5 (today): $2 refunded; erin's $9.99 invoice: a dispute lost; frank's $4.99 invoice: a dispute open
  await runQuery("INSERT INTO card_pay_refs (pi, ref, refunded_cents, created) VALUES ('pi_test_a1', 'don-evt_a1', 200, 1), ('pi_test_s1', 'stripe:in_s1', 0, 1), ('pi_test_s2', 'stripe:in_s2', 0, 1)");
  await runQuery("INSERT INTO card_pay_disputes (id, ref, state, cents, opened, updated) VALUES ('dp_s1', 'stripe:in_s1', 'lost', 999, 1, 2), ('dp_s2', 'stripe:in_s2', 'open', 499, 1, 1)");
  try {
    const st = async (ref) => { const r = await byRef(ref); return [r.status, r.refunded_cents, r.charged_back_cents, r.kept_cents, r.dispute]; };
    assert.deepEqual(await st("don-evt_a1"), ["part_refunded", 200, 0, 300, "none"]);
    assert.deepEqual(await st("stripe:in_s1"), ["charged_back", 0, 999, 0, "lost"]);
    assert.deepEqual(await st("stripe:in_s2"), ["disputed", 0, 0, 499, "open"]);
    const all1 = (await PAY.totals(NOW)).ranges.find((r) => r.key === "all").currencies.find((c) => c.currency === "usd").total;
    assert.deepEqual([all1.n, all1.received, all1.kept, all1.disputes, all1.disputed], [all0.n, all0.received, all0.kept - 200 - 999, all0.disputes + 1, all0.disputed + 499]);
    assert.deepEqual((await PAY.list({ q: "pi_test_s2" })).rows.map((r) => r.ref), ["stripe:in_s2"], "found by its payment_intent (card_pay_refs)");
    assert.deepEqual((await PAY.list({ status: "refunds", kind: "subscription" })).rows.map((r) => r.ref).sort(), ["stripe:in_s1", "stripe:in_s2"]);
  } finally {
    await runQuery("DELETE FROM card_pay_refs");
    await runQuery("DELETE FROM card_pay_disputes");
  }
});

test("a refund and a chargeback on one payment: the chargeback is what the refund left - in the row, the CSV and the totals alike", async () => {
  await fill();
  // erin's $9.99 invoice: $6.00 refunded, then a dispute for the whole $9.99 lost
  await runQuery("INSERT INTO card_pay_refs (pi, ref, refunded_cents, created) VALUES ('pi_test_rc', 'stripe:in_s1', 600, 1)");
  await runQuery("INSERT INTO card_pay_disputes (id, ref, state, cents, opened, updated) VALUES ('dp_rc', 'stripe:in_s1', 'lost', 999, 1, 2)");
  try {
    const r = await byRef("stripe:in_s1");
    assert.deepEqual([r.status, r.cents, r.refunded_cents, r.charged_back_cents, r.kept_cents], ["charged_back", 999, 600, 399, 0], "never more back than was paid");
    const line = (await PAY.csv({ status: "all" })).text.split("\r\n").find((l) => l.endsWith(",stripe:in_s1"));
    assert.match(line, /,charged back,6\.00,3\.99,0\.00,lost,/);
    const all = (await PAY.totals(NOW)).ranges.find((x) => x.key === "all").currencies.find((c) => c.currency === "usd").total;
    assert.deepEqual([all.refunded, all.charged_back], [5000 + 600, 4000 + 399], "the totals test's all-time figures plus this payment's");
  } finally {
    await runQuery("DELETE FROM card_pay_refs");
    await runQuery("DELETE FROM card_pay_disputes");
  }
});

test("the page's query finds the old donation claims and the card invoices by their key's range (an index search), never a full scan", async () => {
  await fill();
  const plan = (await getQuery("EXPLAIN QUERY PLAN " + (await PAY._sql()))).map((r) => r.detail);
  const txt = plan.join("\n");
  assert.ok(plan.some((d) => /^SEARCH c USING (INDEX sqlite_autoindex_reserve_claims_1|PRIMARY KEY) \(claimId>\? AND claimId<\?\)/.test(d)), txt);
  assert.ok(!plan.some((d) => /^SCAN c\b/.test(d)), "reserve_claims (every claim the site ever made) is never scanned whole:\n" + txt);
  assert.ok(plan.some((d) => /^SEARCH g USING INDEX premium_ledger_ref \(ref>\? AND ref<\?\)/.test(d)), txt);
  assert.ok(!plan.some((d) => /^SCAN g\b/.test(d)), "nor premium_ledger (every PAT renewal too):\n" + txt);
  // the same rows as before: the ranges only narrow what the old conditions already picked
  assert.equal((await all()).length, 28);
});

test("card time: when Stripe told the site (its stripe_events row), else when the checkout opened", async () => {
  await fill();
  const before = await byRef("don-evt_c1");
  assert.equal(before.at, D("2026-12-05T12:00:00Z"), "no event row: the log's paid_at");
  await stripeEvent("evt_c1", "checkout.session.completed", "donation-credited", D("2026-12-05T12:03:10Z"));
  try {
    assert.equal((await byRef("don-evt_c1")).at, D("2026-12-05T12:03:10Z"));
  } finally {
    await runQuery("DELETE FROM stripe_events WHERE id = 'evt_c1'");
  }
});

test("CSV: the columns, quoting, the formula guard on every cell, the filters, newest first", async () => {
  await fill();
  for (const [v, out] of [["=cmd|' /C calc'!A0", "'=cmd|' /C calc'!A0"], ["+1", "'+1"], ["-1", "'-1"], ["@x", "'@x"], ["\tx", "'\tx"], ["\rx", "\"'\rx\""],
                          ["a,b", "\"a,b\""], ['say "hi"', '"say ""hi"""'], ["two\nlines", "\"two\nlines\""], ["plain", "plain"], [null, ""], [25, "25"]]) {
    assert.equal(PAY.csvCell(v), out, JSON.stringify(v));
  }
  // a name that looks like a formula, from a real row
  await user("u-evil", "=HYPERLINK(\"x\",\"y\")");
  await cardLog("don-evt_evil", "u-evil", 100, D("2026-09-20T12:00:00Z"));
  try {
    const c = await PAY.csv({ status: "all" });
    const lines = c.text.replace(/^\ufeff/, "").split("\r\n");
    assert.equal(lines[0], "when_utc,when_ny,kind,method,account,what,amount,currency,coin_amount,coin,chain,status,refunded,charged_back,kept,dispute," +
                           "points_to_donor,bonus_points,stripe_ref,ref");
    assert.equal(c.rows, 29);
    assert.equal(lines.length, 31, "a header, 29 rows, the final line break");
    // New York time too (the From / To filters are New York days): alice's is 00:00 on Dec 9 there, bob's 23:59:59 on Dec 8
    assert.ok(lines.includes("2026-12-09T05:00:00Z,2026-12-09 00:00:00,donation,card,alice,Support PATV,5.00,usd,,,,paid,0.00,0.00,5.00,none,0,0,cs_test_a1,don-evt_a1"));
    assert.ok(lines.includes("2026-12-09T04:59:59Z,2026-12-08 23:59:59,donation,card,bob,Support PATV,25.00,usd,,,,paid,0.00,0.00,25.00,none,12000,2000,cs_test_b1,don-evt_b1"));
    // a chargeback is its own column, not "refunded"
    assert.ok(lines.includes("2026-11-15T12:00:00Z,2026-11-15 07:00:00,donation,card,frank,Support PATV,40.00,usd,,,,charged back,0.00,40.00,0.00,lost,20000,0,,don-evt_f1"));
    assert.ok(lines.includes("2026-12-05T12:00:00Z,2026-12-05 07:00:00,donation,card,carol,Support PATV,50.00,usd,,,,part refunded,20.00,0.00,30.00,none,24000,0,,don-evt_c1"));
    assert.ok(lines.includes("2026-12-08T12:00:00Z,2026-12-08 07:00:00,subscription,card,erin,Prime Time · Test Pad,9.99,usd,,,,paid,0.00,0.00,9.99,none,,,in_s1,stripe:in_s1"));
    assert.ok(lines.some((l) => /^2026-12-07T12:00:00Z,2026-12-07 07:00:00,donation,crypto,carol,Support PATV,25\.00,usd,25\.00,USDC,Solana,paid,0\.00,0\.00,25\.00,none,0,0,,sol:TX\d+:0$/.test(l)));
    assert.ok(lines.some((l) => /,not counted \(dust\),0\.00,0\.00,,none,/.test(l)), "kept is empty for a row that doesn't count");
    assert.ok(lines.includes("2026-09-20T12:00:00Z,2026-09-20 08:00:00,donation,card,\"'=HYPERLINK(\"\"x\"\",\"\"y\"\")\",Support PATV,1.00,usd,,,,paid,0.00,0.00,1.00,none,0,0,,don-evt_evil"));
    for (const l of lines.slice(1)) for (const cellText of l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []) assert.ok(!/^"?[=+\-@]/.test(cellText), l);
    const dates = lines.slice(1, -1).map((l) => l.slice(0, 20));
    assert.deepEqual(dates, [...dates].sort().reverse(), "newest first");
    assert.equal((await PAY.csv({ method: "card", kind: "subscription" })).rows, 3, "the paid invoices (Counted)");
    assert.equal((await PAY.csv({ method: "card", kind: "subscription", status: "all" })).rows, 4, "and the $0 trial under Everything");
  } finally {
    await runQuery("DELETE FROM donation_usd_log WHERE ref = 'don-evt_evil'");
  }
});

test("the alert switch: off by default, only off / inbox / inbox_telegram, every change audited", async () => {
  await fill();
  assert.deepEqual(await PAY.getSettings(), { alerts: "off", updated: null, actor: null, when: null });
  await assert.rejects(PAY.setSettings({ userId: U.alice, username: "alice" }, { alerts: "everyone" }), /Pick off, inbox or inbox \+ Telegram/);
  await assert.rejects(PAY.setSettings({ userId: U.alice, username: "alice" }, {}), (e) => e.refuse === true);
  assert.equal((await PAY.getSettings()).alerts, "off");
  const s = await PAY.setSettings({ userId: U.alice, username: "alice" }, { alerts: "inbox" });
  assert.deepEqual(s, { alerts: "inbox", updated: NOW, actor: "alice", when: "Dec 9, 2026, 10:00 AM ET" }, "the time in New York, like the rest of the page");
  const aud = await getQuery("SELECT admin_id, action, detail FROM admin_audit WHERE action = 'payments_alerts'");
  assert.deepEqual(aud.map((r) => [r.admin_id, r.action, JSON.parse(r.detail)]), [[U.alice, "payments_alerts", { before: "off", after: "inbox" }]]);
  await PAY.setSettings({ userId: U.alice, username: "alice" }, { alerts: "off" });
  // a stored value that isn't a mode reads as off
  await runQuery("UPDATE payments_settings SET value = '\"loud\"' WHERE key = 'alerts'");
  assert.equal((await PAY.getSettings()).alerts, "off");
  await runQuery("UPDATE payments_settings SET value = 'not json' WHERE key = 'alerts'");
  assert.equal((await PAY.getSettings()).alerts, "off");
  await runQuery("DELETE FROM payments_settings");
  // "before" is read inside the transaction: two flips at once each audit what they really replaced
  await Promise.all([PAY.setSettings({ userId: U.alice, username: "alice" }, { alerts: "inbox" }), PAY.setSettings({ userId: U.bob, username: "bob" }, { alerts: "inbox_telegram" })]);
  const two = (await getQuery("SELECT detail FROM admin_audit WHERE action = 'payments_alerts' ORDER BY rowid DESC LIMIT 2")).map((r) => JSON.parse(r.detail)).reverse();
  assert.equal(two[0].before, "off");
  assert.equal(two[1].before, two[0].after, "the second saw the first's value, not a stale one");
  await runQuery("DELETE FROM payments_settings");
  // the admin's name goes with their account when it's deleted (pseudonymised like every other kept name)
  assert.ok(require(path.join(repo, "accountdelete")).NAME_COLUMNS.includes("payments_settings.actor"));
});

test("helpers: the coin amount from 6 decimals, the tier names match premium.js, the chains match cryptopay.js", () => {
  assert.equal(PAY.coinAmount("25000000"), "25.00");
  assert.equal(PAY.coinAmount("25123456"), "25.123456");
  assert.equal(PAY.coinAmount("1"), "0.000001");
  assert.equal(PAY.coinAmount("1500000000"), "1500.00");
  assert.equal(PAY.coinAmount("abc"), null);
  const PR = require(path.join(repo, "premium"));
  for (const [k, n] of Object.entries(PAY.TIER_NAMES)) assert.equal(PR.TIERS[k].name, n, k);
  assert.deepEqual(Object.keys(PAY.TIER_NAMES).sort(), Object.keys(PR.TIERS).sort());
  const CP = require(path.join(repo, "cryptopay"));
  for (const T of Object.values(CP.TOKENS)) for (const t of Object.values(T)) assert.equal(t.decimals, 6, "every accepted token has 6 decimals");
});

test("reads only: no Stripe call, no network, no write to any payment table", async () => {
  await fill();
  const SB = require(path.join(repo, "stripebilling"));
  let stripeCalls = 0;
  SB._setFetch(() => { stripeCalls++; throw new Error("no Stripe in tests"); });
  const snap = async () => {
    const out = {};
    for (const t of ["donation_usd_log", "donation_credits", "donation_disputes", "reserve_claims", "crypto_payments", "premium_ledger", "premium_subs", "stripe_events",
                     "card_pay_refs", "card_pay_disputes"]) {
      out[t] = JSON.stringify(await getQuery(`SELECT * FROM ${t} ORDER BY rowid`));
    }
    return out;
  };
  const before = await snap();
  fetched = 0;
  await PAY.list({ status: "all" });
  await PAY.totals(NOW);
  await PAY.attention(NOW);
  await PAY.csv({ status: "all" });
  assert.equal(fetched, 0);
  assert.equal(stripeCalls, 0);
  assert.deepEqual(await snap(), before);
  const src = fs.readFileSync(path.join(repo, "payments.js"), "utf8");
  assert.ok(!/\bfetch\s*\(/.test(src), "payments.js never calls fetch");
  assert.ok(!/api\.stripe\.com|INSERT INTO (donation|crypto|premium|stripe|reserve)|UPDATE (donation|crypto|premium|stripe|reserve)|DELETE FROM/.test(src), "and never writes a payment");
  assert.ok(!/transactions/.test(src.replace(/\/\/.*$/gm, "")), "Pepe's !donate rows (points) are never read");
  SB._setFetch(null);
});

test.after(() => { global.fetch = realFetch; });
