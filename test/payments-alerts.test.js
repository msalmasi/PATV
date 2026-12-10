// Tests for the optional new-payment alerts (payments.js alertNew, the hooks in stripebilling.js and cryptopay.js): off by default,
// "inbox" reaches Admins only (no Telegram), "inbox + Telegram" goes through opsalerts once per payment, a replayed webhook sends
// nothing, an alert that throws never touches the webhook's answer or the payment, crypto counted / held / from an unlinked wallet
// each alert once, and the hourly limit; an alert never names the account (it links to the payment). Also the webhook's records the
// payments page reads: who paid an invoice (the subscription's own subscriber, followed through an account merge), refunds / disputes
// of card payments that gave no points (card_pay_refs / card_pay_disputes) - also when they arrive before the payment, and on Stripe
// API 2025-03-31+ invoices (invoice_payment.paid) - an end Stripe sends twice vs a subscription the site never linked, and that those
// records can't fail a payment. Made-up people and ids; a temp database; Stripe and the chains are never called.
//   node --test test/payments-alerts.test.js     (temp DB; NODE_PATH = the site's node_modules)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const nodeCrypto = require("crypto");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "payments-alerts-test-"));
process.chdir(tmp);
delete process.env.STAGING;
for (const k of ["CRYPTO_RPC_ETH", "CRYPTO_RPC_BASE", "CRYPTO_RPC_SOL"]) delete process.env[k];
process.env.SECRET_KEY = "test-secret";
process.env.PAD_DIR = path.join(tmp, "pad");
process.env.STRIPE_ENABLED = "1";
process.env.STRIPE_SECRET_KEY = "sk_test_fake";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_fake_secret_for_alerts";
const express = require("express");
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const PAY = require(path.join(repo, "payments"));
const SB = require(path.join(repo, "stripebilling"));
const CP = require(path.join(repo, "cryptopay"));
const SIG = require(path.join(repo, "cryptosig"));
const OPS = require(path.join(repo, "opsalerts"));
const TG = require(path.join(repo, "telegram"));

let t = Date.UTC(2026, 11, 9, 15);
SB._setClock(() => t);
CP._setClock(() => t);
PAY._setClock(() => t);
OPS._setClock(() => t);
SB._setFetch(() => { throw new Error("no Stripe in tests"); });
CP._setFetch(() => { throw new Error("no chain in tests"); });
const ADMIN = { userId: "u-alice", username: "alice" };
let server, base;

// every alertNew call the rails make, with its promise (fire and forget: the test waits for them, never a fixed sleep)
const calls = [];
const realAlert = PAY.alertNew;
PAY.alertNew = (a) => { const p = realAlert(a); calls.push({ a, p }); return p; };
const drain = async () => { for (const c of calls) await c.p.catch(() => {}); };
const alerts = () => getQuery("SELECT user_id, kind, title, body, link, ref FROM inbox WHERE ref LIKE 'ops:payments:%' ORDER BY ref, user_id");

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, level INTEGER DEFAULT 5, avatar TEXT, archived_at INTEGER)`);
  await runQuery("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT, type TEXT, points INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, note TEXT)");
  const add = (id, name, cls, archived) => runQuery("INSERT INTO users (userId, username, displayname, password, class, archived_at) VALUES (?, ?, ?, 'x', ?, ?)",
                                                    [id, name, name, cls, archived || null]);
  await add("u-alice", "alice", "Admin");
  await add("u-bob", "bob", "Admin");
  await add("u-frank", "frank", "Admin", 1);           // an archived admin: never alerted
  await add("u-carol", "carol", "Staff");
  await add("u-dave", "dave", "pleb");
  await add("u-erin", "erin", "pleb");
  await TG.init();
  await runQuery("INSERT INTO telegram_links (user_id, tg_id, handle, link_source, proof, linked_at) VALUES ('u-alice', '111', 'alice', 'self', 'start_code', 1)");
  await runQuery("INSERT INTO telegram_links (user_id, tg_id, handle, link_source, proof, linked_at) VALUES ('u-carol', '333', 'carol', 'self', 'start_code', 1)");
  await SB.init();
  await CP.init();
  const app = express();
  app.use((req, res, next) => (req.path === "/api/premium/stripe/webhook" ? next() : express.json()(req, res, next)));
  SB.register(app, { addUser: (req, res, next) => next() });
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => { if (server) server.close(); PAY.alertNew = realAlert; SB._setFetch(null); CP._setFetch(null); });

const donationEv = (id, user, cents) => ({ id, type: "checkout.session.completed", created: Math.floor(t / 1000), data: { object: { id: "cs_" + id, object: "checkout.session",
  mode: "payment", payment_status: "paid", amount_total: cents, currency: "usd", created: Math.floor(t / 1000), client_reference_id: user, metadata: { kind: "donation", userId: user } } } });
const invoiceEv = (id, sub, cents, meta) => ({ id: "evt_" + id, type: "invoice.paid", created: 1, data: { object: { id: "in_" + id, object: "invoice", subscription: sub,
  customer: "cus_1", currency: "usd", amount_paid: cents, subscription_details: { metadata: meta }, lines: { data: [{ period: { start: t / 1000, end: t / 1000 + 30 * 86400 } }] } } } });
// Stripe API 2025-03-31 ("basil") and later: the invoice names its subscription under parent and has no payment_intent; an
// invoice_payment.paid event carries the link between the invoice and its payment_intent
const basilInvoiceEv = (id, sub, cents, meta) => ({ id: "evt_" + id, type: "invoice.paid", created: 1, data: { object: { id: "in_" + id, object: "invoice", customer: "cus_b",
  currency: "usd", amount_paid: cents, parent: { type: "subscription_details", subscription_details: { subscription: sub, metadata: meta } },
  lines: { data: [{ period: { start: t / 1000, end: t / 1000 + 30 * 86400 } }] } } } });
const invoicePaymentEv = (id, invoice, pi) => ({ id, type: "invoice_payment.paid", created: 1, data: { object: { id: "inpay_" + id, object: "invoice_payment", invoice,
  amount_paid: 999, currency: "usd", status: "paid", payment: { type: "payment_intent", payment_intent: pi } } } });
const refund = (id, pi, cents) => ({ id, type: "charge.refunded", created: 1, data: { object: { id: "ch_" + pi, object: "charge", payment_intent: pi, amount_refunded: cents } } });
const dispute = (id, type, pi, cents, status) => ({ id, type, created: 1, data: { object: { id: "dp_" + pi, object: "dispute", payment_intent: pi, charge: "ch_" + pi, amount: cents, status } } });
/** a payments-page row found by a payment_intent or a reference: [status, refunded, charged back, kept, dispute] */
const row = async (q) => { const x = (await PAY.list({ q, status: "all" })).rows; assert.equal(x.length, 1, q); return [x[0].status, x[0].refunded_cents, x[0].charged_back_cents, x[0].kept_cents, x[0].dispute]; };
const outcomeOf = async (id) => ((await getQuery("SELECT outcome FROM stripe_events WHERE id = ?", [id]))[0] || {}).outcome;
/** the alert's link -> what its search (pq) finds on the payments page */
const linkFinds = async (link) => {
  const m = /^\/admin\/payments\?ps=all&pq=([^&]+)$/.exec(link);
  assert.ok(m, "a link to the payment: " + link);
  return (await PAY.list({ q: decodeURIComponent(m[1]), status: "all" })).rows.map((r) => r.ref);
};
function webhook(ev) {
  const body = JSON.stringify(ev), at = Math.floor(t / 1000);
  const header = `t=${at},v1=${SB.sign(body, process.env.STRIPE_WEBHOOK_SECRET, at)}`;
  return new Promise((resolve, reject) => {
    const r = http.request(base + "/api/premium/stripe/webhook", { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (res) => {
      let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(s || "{}") }));
    });
    r.on("error", reject); r.end(body);
  });
}

test("off (the default): a card donation lands and nobody is alerted", async () => {
  assert.equal((await PAY.getSettings()).alerts, "off");
  const r = await SB.handleEvent(donationEv("evt_d0", "u-dave", 500));
  assert.equal(r.outcome, "donation-perks");
  await drain();
  assert.equal(calls.length, 1, "the hook ran once, after the commit");
  assert.deepEqual(calls[0].a, { ref: "don-evt_d0", kind: "donation", method: "card", cents: 500, currency: "usd", userId: "u-dave" });
  assert.deepEqual(await calls[0].p, { sent: false, mode: "off" });
  assert.deepEqual(await alerts(), []);
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM telegram_outbox"))[0].n, 0);
});

test("inbox: a 🛠️ Admin notice to each active Admin - not Staff, not members, no Telegram; a replayed webhook sends nothing", async () => {
  await PAY.setSettings(ADMIN, { alerts: "inbox" });
  calls.length = 0;
  const r = await webhook(donationEv("evt_d1", "u-dave", 2500));
  assert.equal(r.status, 200);
  assert.equal(r.json.outcome, "donation-perks");
  await drain();
  // the notice never names the payer (it stays in every Admin's inbox, and an account deleted later must not live on there): it
  // links to the payment, where the page's own rules show who paid
  const link = "/admin/payments?ps=all&pq=don-evt_d1";
  assert.deepEqual(await alerts(), ["u-alice", "u-bob"].map((u) => ({ user_id: u, kind: "admin", title: "💵 New donation: $25.00 by card", body: "Who paid: " + link,
                                                                       link, ref: "ops:payments:don-evt_d1" })));
  for (const n of await alerts()) assert.ok(!/dave/.test(n.title + n.body + n.link), "no account name in a stored notice");
  assert.deepEqual(await linkFinds(link), ["don-evt_d1"], "the link finds that payment");
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM telegram_outbox"))[0].n, 0, "no Telegram in inbox mode");
  const again = await webhook(donationEv("evt_d1", "u-dave", 2500));
  assert.equal(again.json.outcome, "dup");
  await drain();
  assert.equal(calls.length, 1, "a replayed event never calls the hook");
  assert.equal((await alerts()).length, 2);
});

test("inbox + Telegram: opsalerts files it once per payment (name and amount); a $0 trial invoice is no payment", async () => {
  await PAY.setSettings(ADMIN, { alerts: "inbox_telegram" });
  OPS._reset();
  calls.length = 0;
  const filed = [];
  const realOps = OPS.alert;
  OPS.alert = (a) => { filed.push(a); return realOps(a); };
  try {
    const meta = { tier: "season_pass", target: "u-erin", user_id: "u-erin" };
    let r = await SB.handleEvent(invoiceEv("s1", "sub_e1", 999, meta));
    assert.equal(r.outcome, "extended");
    await drain();
    assert.deepEqual(filed, [{ source: "payments", ref: "stripe:in_s1", title: "💵 New subscription (Season Pass): $9.99 by card",
                               body: "Who paid: /admin/payments?ps=all&pq=stripe:in_s1" }]);
    const ib = (await alerts()).filter((n) => n.ref === "ops:payments:stripe:in_s1");
    assert.deepEqual(ib.map((n) => [n.user_id, n.kind, n.title]), [["u-alice", "admin", "🚨 💵 New subscription (Season Pass): $9.99 by card"],
                                                                  ["u-bob", "admin", "🚨 💵 New subscription (Season Pass): $9.99 by card"]], "opsalerts' own inbox notices");
    const ob = await getQuery("SELECT user_id, kind, text FROM telegram_outbox");
    assert.deepEqual(ob.map((x) => [x.user_id, x.kind]), [["u-alice", "ops"]], "Telegram only for a linked Admin");
    assert.match(ob[0].text, /New subscription \(Season Pass\): \$9\.99 by card\nWho paid: \/admin\/payments\?ps=all&pq=stripe:in_s1$/);
    assert.ok(!/erin/.test(ob[0].text + ib.map((n) => n.body).join(" ")), "the account's name never goes to Telegram (it can't be recalled) or the inbox");
    assert.deepEqual(await linkFinds("/admin/payments?ps=all&pq=stripe:in_s1"), ["stripe:in_s1"]);
    // the same invoice again under another event id: "already", nothing new
    r = await SB.handleEvent({ ...invoiceEv("s1", "sub_e1", 999, meta), id: "evt_s1_again" });
    assert.equal(r.outcome, "already");
    // a $0 trial invoice: extended, but not a payment
    r = await SB.handleEvent(invoiceEv("s2", "sub_e1", 0, meta));
    assert.equal(r.outcome, "extended");
    await drain();
    assert.equal(filed.length, 1);
    assert.equal(calls.length, 1);
  } finally {
    OPS.alert = realOps;
  }
});

test("an alert that throws (or rejects) never touches the webhook's answer, and the payment is committed", async () => {
  const saved = PAY.alertNew;
  try {
    PAY.alertNew = () => { throw new Error("boom"); };
    let r = await webhook(donationEv("evt_d2", "u-dave", 700));
    assert.equal(r.status, 200);
    assert.equal(r.json.outcome, "donation-perks");
    PAY.alertNew = () => Promise.reject(new Error("later boom"));
    r = await webhook(donationEv("evt_d3", "u-dave", 800));
    assert.equal(r.status, 200);
    PAY.alertNew = () => undefined;              // not even a promise
    r = await webhook(donationEv("evt_d4", "u-dave", 900));
    assert.equal(r.status, 200);
  } finally {
    PAY.alertNew = saved;
  }
  const rows = await getQuery("SELECT ref, usd_cents, status FROM donation_usd_log WHERE ref IN ('don-evt_d2', 'don-evt_d3', 'don-evt_d4') ORDER BY ref");
  assert.deepEqual(rows, [{ ref: "don-evt_d2", usd_cents: 700, status: "credited" }, { ref: "don-evt_d3", usd_cents: 800, status: "credited" },
                          { ref: "don-evt_d4", usd_cents: 900, status: "credited" }]);
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM stripe_events WHERE id IN ('evt_d2', 'evt_d3', 'evt_d4')"))[0].n, 3);
});

test("crypto: counted -> one alert (cdon- ref); over the per-transfer maximum -> one 'held for review' alert (cheld- ref)", async () => {
  await PAY.setSettings(ADMIN, { alerts: "inbox" });
  PAY._resetAlerts();
  calls.length = 0;
  const addr = SIG.b58encode(nodeCrypto.createHash("sha256").update("dave-wallet").digest());
  await runQuery("INSERT INTO crypto_wallets (user_id, family, address, created) VALUES ('u-dave', 'sol', ?, 1)", [addr]);
  const pay = async (n, cents) => {
    const id = `sol:SIGTEST${n}:0`;
    await runQuery(`INSERT INTO crypto_payments (id, chain, token, token_addr, tx, idx, block, src_addr, dst_addr, raw_amount, usd_cents, status, seen)
                    VALUES (?, 'sol', 'USDC', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', ?, '0', 1, ?, 'RECEIVER', ?, ?, 'final', ?)`,
                   [id, "SIGTEST" + n, addr, String(cents * 10000), cents, t]);
    return id;
  };
  const a = await pay(1, 2500);
  assert.equal(await CP.settle(a), "credited");
  const b = await pay(2, 150000);
  assert.equal(await CP.settle(b), "held");
  assert.equal(await CP.settle(b), "held", "deciding it again changes nothing");
  await drain();
  assert.deepEqual(calls.map((c) => c.a), [
    { ref: CP.claimIdOf(a), find: a, kind: "donation", method: "crypto", held: false, cents: 2500, currency: "usd", userId: "u-dave", wallet: null, coin_amount: "25.00",
      coin: "USDC", chain: "sol" },
    { ref: CP.claimIdOf(b).replace(/^cdon-/, "cheld-"), find: b, kind: "donation", method: "crypto", held: true, cents: 150000, currency: "usd", userId: "u-dave", wallet: null,
      coin_amount: "1500.00", coin: "USDC", chain: "sol" },
  ]);
  const ib = (await alerts()).filter((n) => n.user_id === "u-alice" && /^ops:payments:c(don|held)-/.test(n.ref));
  assert.deepEqual(ib.map((n) => n.title).sort(), ["💵 Crypto donation held for review: 1500.00 USDC (Solana)", "💵 New donation: 25.00 USDC (Solana)"]);
  assert.deepEqual(ib.map((n) => n.body).sort(), [a, b].map((id) => "Who paid: /admin/payments?ps=all&pq=" + id).sort(), "no name: a link to the transfer");
  for (const [id, n] of [[a, ib.find((x) => x.ref === "ops:payments:" + CP.claimIdOf(a))], [b, ib.find((x) => /cheld-/.test(x.ref))]]) {
    assert.deepEqual(await linkFinds(n.link), [id], "the link finds that transfer");
  }
});

test("inbox mode's hourly limit: 12 an hour, then the page is the record", async () => {
  await PAY.setSettings(ADMIN, { alerts: "inbox" });
  PAY._resetAlerts();
  for (let i = 0; i < 12; i++) assert.equal((await realAlert({ ref: "lim-" + i, kind: "donation", method: "card", cents: 100, currency: "usd", userId: "u-dave" })).sent, true);
  assert.deepEqual(await realAlert({ ref: "lim-12", kind: "donation", method: "card", cents: 100, currency: "usd", userId: "u-dave" }), { sent: false, mode: "inbox", limited: true });
  t += 3600e3;
  assert.equal((await realAlert({ ref: "lim-13", kind: "donation", method: "card", cents: 100, currency: "usd", wallet: "WaLLeTaddre55xyz" })).sent, true, "an hour later");
  const n = (await alerts()).find((x) => x.ref === "ops:payments:lim-13");
  assert.equal(n.body, "unlinked wallet WaLL…xyz · /admin/payments?ps=all&pq=lim-13");
  await PAY.setSettings(ADMIN, { alerts: "off" });
});

test("crypto from a wallet nobody linked: one 'received from an unlinked wallet' alert (cunc- ref); deciding it again sends none", async () => {
  await PAY.setSettings(ADMIN, { alerts: "inbox" });
  PAY._resetAlerts();
  calls.length = 0;
  const addr = SIG.b58encode(nodeCrypto.createHash("sha256").update("nobody-linked-this").digest());
  const id = "sol:SIGUNCLAIMED1:0";
  await runQuery(`INSERT INTO crypto_payments (id, chain, token, token_addr, tx, idx, block, src_addr, dst_addr, raw_amount, usd_cents, status, seen)
                  VALUES (?, 'sol', 'USDC', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'SIGUNCLAIMED1', '0', 1, ?, 'RECEIVER', '30000000', 3000, 'final', ?)`, [id, addr, t]);
  assert.equal(await CP.settle(id), "unclaimed");
  assert.equal(await CP.settle(id), "unclaimed", "the next pass decides it again: still nobody's");
  await drain();
  assert.deepEqual(calls.map((c) => c.a), [{ ref: CP.claimIdOf(id).replace(/^cdon-/, "cunc-"), find: id, kind: "donation", method: "crypto", unclaimed: true, cents: 3000,
                                             currency: "usd", userId: null, wallet: addr, coin_amount: "30.00", coin: "USDC", chain: "sol" }]);
  const ib = (await alerts()).filter((x) => x.ref === "ops:payments:" + CP.claimIdOf(id).replace(/^cdon-/, "cunc-"));
  assert.deepEqual(ib.map((x) => [x.user_id, x.title, x.body]), ["u-alice", "u-bob"].map((u) => [u, "💵 Crypto received from an unlinked wallet: 30.00 USDC (Solana)",
                                                                                                 `unlinked wallet ${addr.slice(0, 4)}…${addr.slice(-3)} · /admin/payments?ps=all&pq=${id}`]));
  assert.deepEqual(await linkFinds(ib[0].link), [id]);
  await PAY.setSettings(ADMIN, { alerts: "off" });
});

test("who paid a card subscription invoice: the subscription's own subscriber, not the pad's earlier one (an invoice before its checkout)", async () => {
  await PAY.setSettings(ADMIN, { alerts: "inbox" });
  PAY._resetAlerts();
  calls.length = 0;
  // dave subscribed this pad before (premium_subs.stripe_user is per pad and stays); erin, another manager, subscribes now, and Stripe
  // sends her first invoice before her checkout's event
  const P = require(path.join(repo, "premium"));
  const s = await P.ensureSub("prime_time", "patv:alertpad", t);
  await runQuery("UPDATE premium_subs SET stripe_user = 'u-dave', stripe_customer = 'cus_dave', stripe_sub = NULL WHERE id = ?", [s.id]);
  const r = await SB.handleEvent(invoiceEv("np1", "sub_erin_new", 1999, { tier: "prime_time", target: "patv:alertpad", user_id: "u-erin" }));
  assert.equal(r.outcome, "extended");
  await drain();
  assert.equal((await getQuery("SELECT payer_id FROM premium_ledger WHERE ref = 'stripe:in_np1'"))[0].payer_id, "u-erin");
  assert.deepEqual(await getQuery("SELECT stripe_sub, stripe_user, stripe_customer FROM premium_subs WHERE id = ?", [s.id]),
                   [{ stripe_sub: "sub_erin_new", stripe_user: "u-erin", stripe_customer: "cus_1" }], "the new subscription's subscriber and customer");
  assert.deepEqual(calls.map((c) => c.a.userId), ["u-erin"]);
  assert.equal((await alerts()).find((x) => x.ref === "ops:payments:stripe:in_np1" && x.user_id === "u-alice").body, "Who paid: /admin/payments?ps=all&pq=stripe:in_np1");
  assert.equal((await PAY.list({ q: "in_np1x" })).rows.length, 0);
  assert.equal((await PAY.list({ q: "erin", kind: "subscription" })).rows.find((x) => x.ref === "stripe:in_np1").account, "erin");
  await PAY.setSettings(ADMIN, { alerts: "off" });
});

test("refund tracking: a perks-only donation's and a subscription invoice's refunds / disputes are recorded on the payment (no points move)", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  const don = donationEv("evt_rtdon1", "u-dave", 3000);
  don.data.object.payment_intent = "pi_rt_donation";
  assert.equal((await SB.handleEvent(don)).outcome, "donation-perks");
  const inv = invoiceEv("rt1", "sub_rt1", 1500, { tier: "season_pass", target: "u-dave", user_id: "u-dave" });
  inv.data.object.payment_intent = "pi_rt_invoice";
  assert.equal((await SB.handleEvent(inv)).outcome, "extended");
  assert.deepEqual(await getQuery("SELECT pi, ref, refunded_cents FROM card_pay_refs WHERE pi LIKE 'pi_rt_%' ORDER BY pi"),
                   [{ pi: "pi_rt_donation", ref: "don-evt_rtdon1", refunded_cents: 0 }, { pi: "pi_rt_invoice", ref: "stripe:in_rt1", refunded_cents: 0 }]);
  // the donation: refunded in two steps (Stripe's figure is cumulative); a late, smaller one never lowers it
  assert.equal((await SB.handleEvent(refund("evt_rt_r1", "pi_rt_donation", 1000))).outcome, "card-refund");
  assert.deepEqual(await row("pi_rt_donation"), ["part_refunded", 1000, 0, 2000, "none"]);
  assert.equal((await SB.handleEvent(refund("evt_rt_r2", "pi_rt_donation", 3000))).outcome, "card-refund");
  assert.equal((await SB.handleEvent(refund("evt_rt_r0", "pi_rt_donation", 1000))).outcome, "card-refund");
  assert.deepEqual(await row("pi_rt_donation"), ["refunded", 3000, 0, 0, "none"]);
  // the invoice: disputed, then lost; a late "created" for the same dispute changes nothing
  assert.equal((await SB.handleEvent(dispute("evt_rt_d1", "charge.dispute.created", "pi_rt_invoice", 1500, "needs_response"))).outcome, "card-dispute");
  assert.deepEqual(await row("pi_rt_invoice"), ["disputed", 0, 0, 1500, "open"]);
  assert.equal((await SB.handleEvent(dispute("evt_rt_d2", "charge.dispute.closed", "pi_rt_invoice", 1500, "lost"))).outcome, "card-dispute-lost");
  assert.equal((await SB.handleEvent(dispute("evt_rt_d3", "charge.dispute.created", "pi_rt_invoice", 1500, "needs_response"))).outcome, "card-dispute");
  assert.deepEqual(await row("pi_rt_invoice"), ["charged_back", 0, 1500, 0, "lost"]);
  // a charge the site never recorded: "ignored", listed under Needs a look and counted under the tiles
  assert.equal((await SB.handleEvent(refund("evt_rt_x", "pi_made_elsewhere", 500))).outcome, "ignored");
  const look = (await PAY.attention(t)).stripe.map((e) => e.id);
  assert.ok(look.includes("evt_rt_x"));
  for (const id of ["evt_rt_r1", "evt_rt_r2", "evt_rt_r0", "evt_rt_d1", "evt_rt_d2", "evt_rt_d3"]) assert.ok(!look.includes(id), id + ": shown in the list, not a look");
  assert.equal((await PAY.totals(t)).unmatched, 1);
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM donation_reversals"))[0].n, 0, "records only: no points reversal");
  // a replay is a dup: nothing recorded twice
  assert.equal((await SB.handleEvent(refund("evt_rt_r2", "pi_rt_donation", 3000))).outcome, "dup");
});

test("a subscription's end Stripe sends twice: unlinked, then already-unlinked (not a look); an unknown one is still listed", async () => {
  const meta = { tier: "season_pass", target: "u-carol", user_id: "u-carol" };
  assert.equal((await SB.handleEvent(invoiceEv("ul1", "sub_ul1", 999, meta))).outcome, "extended");
  const end = (id, type, status, m, sub) => ({ id, type, created: 1, data: { object: { id: sub || "sub_ul1", object: "subscription", status, metadata: m } } });
  assert.equal((await SB.handleEvent(end("evt_ulend1", "customer.subscription.updated", "unpaid", meta))).outcome, "unlinked");
  assert.equal((await SB.handleEvent(end("evt_ulend2", "customer.subscription.deleted", "canceled", meta))).outcome, "already-unlinked");
  assert.equal((await SB.handleEvent(end("evt_ulend5", "customer.subscription.deleted", "canceled", {}))).outcome, "already-unlinked",
               "the site unlinked THIS subscription: its metadata isn't needed");
  assert.equal((await SB.handleEvent(end("evt_ulend4", "customer.subscription.deleted", "canceled", {}, "sub_ul_nometa"))).outcome, "unknown-subscription", "never linked, no metadata");
  assert.equal((await SB.handleEvent({ id: "evt_ulend3", type: "customer.subscription.deleted", created: 1, data: { object: { id: "sub_nobody", status: "canceled",
    metadata: { tier: "season_pass", target: "u-nobody" } } } })).outcome, "unknown-subscription", "a pad / account the site doesn't hold");
  // a subscription the site never linked, whose metadata names an account the site DOES hold (carol's Season Pass row): still a look
  assert.equal((await SB.handleEvent(end("evt_ulend6", "customer.subscription.deleted", "canceled", meta, "sub_ul_never"))).outcome, "unknown-subscription");
  const look = (await PAY.attention(t)).stripe.map((e) => e.id);
  assert.ok(look.includes("evt_ulend1"), "a subscription ending is listed once (its own line)");
  assert.ok(!look.includes("evt_ulend2") && !look.includes("evt_ulend5"), "...not twice");
  assert.ok(look.includes("evt_ulend3") && look.includes("evt_ulend4") && look.includes("evt_ulend6"));
});

test("two checkouts for one pad (a race): the one a later checkout replaced ends -> unknown-subscription, listed (someone may be paying twice)", async () => {
  const meta = { tier: "prime_time", target: "patv:racepad", user_id: "u-carol" };
  const co = (id, sub) => ({ id, type: "checkout.session.completed", created: 1, data: { object: { id: "cs_" + id, object: "checkout.session", mode: "subscription",
    subscription: sub, customer: "cus_c", client_reference_id: "u-carol", metadata: meta } } });
  assert.equal((await SB.handleEvent(co("evt_race1", "sub_race1"))).outcome, "linked");
  assert.equal((await SB.handleEvent(co("evt_race2", "sub_race2"))).outcome, "linked");
  assert.deepEqual(await getQuery("SELECT stripe_sub FROM premium_subs WHERE tier = 'prime_time' AND target = 'patv:racepad'"), [{ stripe_sub: "sub_race2" }]);
  const del = { id: "evt_race_del1", type: "customer.subscription.deleted", created: 1, data: { object: { id: "sub_race1", object: "subscription", status: "canceled", metadata: meta } } };
  assert.equal((await SB.handleEvent(del)).outcome, "unknown-subscription");
  assert.ok((await PAY.attention(t)).stripe.some((e) => e.id === "evt_race_del1"), "listed under Needs a look");
  assert.deepEqual(await getQuery("SELECT stripe_sub FROM premium_subs WHERE tier = 'prime_time' AND target = 'patv:racepad'"), [{ stripe_sub: "sub_race2" }], "the live one stays linked");
});

test("who paid a renewal after an account merge: the account it was merged into (Stripe's metadata keeps the old id) - and on a pad's relink", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  const AM = require(path.join(repo, "accountMerge"));
  const L = require(path.join(repo, "ledger"));
  const { tx } = require(path.join(repo, "dbUtils"));
  await runQuery("INSERT INTO users (userId, username, displayname, password) VALUES ('u-frank-old', 'frank_old', 'frank_old', 'x'), ('u-frank-new', 'frank_new', 'frank_new', 'x')");
  await runQuery("INSERT INTO users (userId, username, displayname, password) VALUES ('u-dave-old', 'dave_old', 'dave_old', 'x'), ('u-dave-new', 'dave_new', 'dave_new', 'x')");
  // a merge the way providermerge / !verify do it: the rows move, the merge is recorded, the old users row goes
  const merge = async (from, to) => { await tx(() => AM.moveUserRows(from, to)); await L.recordMerge(from, to, "test merge"); await runQuery("DELETE FROM users WHERE userId = ?", [from]); };
  // a Season Pass opened by the old account, renewed after the merge
  const sp = { tier: "season_pass", target: "u-frank-old", user_id: "u-frank-old" };
  assert.equal((await SB.handleEvent(invoiceEv("mg1", "sub_mg1", 999, sp))).outcome, "extended");
  await merge("u-frank-old", "u-frank-new");
  assert.deepEqual(await getQuery("SELECT target, stripe_user FROM premium_subs WHERE stripe_sub = 'sub_mg1'"), [{ target: "u-frank-new", stripe_user: "u-frank-new" }]);
  calls.length = 0;
  assert.equal((await SB.handleEvent(invoiceEv("mg2", "sub_mg1", 999, sp))).outcome, "extended");
  await drain();
  assert.deepEqual(await getQuery("SELECT ref, payer_id FROM premium_ledger WHERE ref IN ('stripe:in_mg1', 'stripe:in_mg2') ORDER BY ref"),
                   [{ ref: "stripe:in_mg1", payer_id: "u-frank-new" }, { ref: "stripe:in_mg2", payer_id: "u-frank-new" }], "the renewal is the live account's");
  assert.deepEqual(calls.map((c) => c.a.userId), ["u-frank-new"], "the alert's payer too");
  assert.deepEqual((await PAY.list({ q: "frank_new", kind: "subscription", status: "all" })).rows.map((x) => [x.ref, x.account]).sort(),
                   [["stripe:in_mg1", "frank_new"], ["stripe:in_mg2", "frank_new"]], "found by the member's name, never 'unknown account'");
  // a pad's card subscription: its owner's old account merged, the subscription unlinked on 'unpaid', then its open invoice paid (relink)
  const pt = { tier: "prime_time", target: "patv:mergepad", user_id: "u-dave-old" };
  assert.equal((await SB.handleEvent(invoiceEv("mp1", "sub_mp1", 1999, pt))).outcome, "extended");
  await merge("u-dave-old", "u-dave-new");
  assert.equal((await SB.handleEvent({ id: "evt_mp_unpaid", type: "customer.subscription.updated", created: 1,
    data: { object: { id: "sub_mp1", object: "subscription", status: "unpaid", metadata: pt } } })).outcome, "unlinked");
  assert.equal((await SB.handleEvent(invoiceEv("mp2", "sub_mp1", 1999, pt))).outcome, "extended");
  assert.deepEqual(await getQuery("SELECT stripe_sub, stripe_user FROM premium_subs WHERE tier = 'prime_time' AND target = 'patv:mergepad'"),
                   [{ stripe_sub: "sub_mp1", stripe_user: "u-dave-new" }], "the billing portal and payment-failed notices reach the live account");
  assert.equal((await getQuery("SELECT payer_id FROM premium_ledger WHERE ref = 'stripe:in_mp2'"))[0].payer_id, "u-dave-new");
  // metadata naming an id that never existed: the row's own subscriber, never a dead id
  assert.equal((await SB.handleEvent(invoiceEv("mp3", "sub_mp1", 1999, { ...pt, user_id: "u-nobody-ever" }))).outcome, "extended");
  assert.equal((await getQuery("SELECT payer_id FROM premium_ledger WHERE ref = 'stripe:in_mp3'"))[0].payer_id, "u-dave-new");
});

test("a refund or dispute that reaches the site before its payment's own event is applied when the payment lands (perks donation, invoice)", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  const unmatched0 = (await PAY.totals(t)).unmatched;
  // a perks-only donation's charge carries no metadata: its refund arrives first ("ignored", listed) ...
  assert.equal((await SB.handleEvent(refund("evt_early_r1", "pi_early_don", 500))).outcome, "ignored");
  assert.equal((await PAY.totals(t)).unmatched, unmatched0 + 1);
  assert.ok((await PAY.attention(t)).stripe.some((e) => e.id === "evt_early_r1"));
  // ... then the payment: the refund is applied to it, and it's no longer a look
  const don = donationEv("evt_early_don", "u-dave", 500);
  don.data.object.payment_intent = "pi_early_don";
  assert.equal((await SB.handleEvent(don)).outcome, "donation-perks");
  assert.deepEqual(await row("pi_early_don"), ["refunded", 500, 0, 0, "none"]);
  assert.equal(await outcomeOf("evt_early_r1"), "card-refund");
  assert.ok(!(await PAY.attention(t)).stripe.some((e) => e.id === "evt_early_r1"));
  assert.equal((await PAY.totals(t)).unmatched, unmatched0);
  // a subscription invoice: its dispute opened and lost before invoice.paid lands
  assert.equal((await SB.handleEvent(dispute("evt_early_d1", "charge.dispute.created", "pi_early_inv", 1500, "needs_response"))).outcome, "ignored");
  assert.equal((await SB.handleEvent(dispute("evt_early_d2", "charge.dispute.closed", "pi_early_inv", 1500, "lost"))).outcome, "ignored");
  const inv = invoiceEv("early1", "sub_early1", 1500, { tier: "season_pass", target: "u-bob", user_id: "u-bob" });
  inv.data.object.payment_intent = "pi_early_inv";
  assert.equal((await SB.handleEvent(inv)).outcome, "extended");
  assert.deepEqual(await row("pi_early_inv"), ["charged_back", 0, 1500, 0, "lost"]);
  assert.deepEqual([await outcomeOf("evt_early_d1"), await outcomeOf("evt_early_d2")], ["card-dispute", "card-dispute-lost"]);
  assert.equal((await PAY.totals(t)).unmatched, unmatched0);
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM donation_reversals"))[0].n, 0, "records only: no points reversal");
  // a replayed early event is a dup, and nothing is applied twice
  assert.equal((await SB.handleEvent(refund("evt_early_r1", "pi_early_don", 500))).outcome, "dup");
  assert.deepEqual(await row("pi_early_don"), ["refunded", 500, 0, 0, "none"]);
});

test("Stripe API 2025-03-31 and later: a paid invoice without its payment_intent gets it from invoice_payment.paid (either order) - its refund matches", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  const pad = (n) => ({ tier: "prime_time", target: "patv:basilpad" + n, user_id: "u-erin" });
  // invoice.paid first, then invoice_payment.paid, then the refund
  assert.equal((await SB.handleEvent(basilInvoiceEv("b1", "sub_b1", 999, pad(1)))).outcome, "extended");
  assert.deepEqual(await getQuery("SELECT pi FROM card_pay_refs WHERE ref = 'stripe:in_b1'"), [], "the invoice alone doesn't name it");
  assert.equal((await SB.handleEvent(invoicePaymentEv("evt_inpay_b1", "in_b1", "pi_bsl1"))).outcome, "invoice-payment-noted");
  assert.deepEqual(await getQuery("SELECT pi FROM card_pay_refs WHERE ref = 'stripe:in_b1'"), [{ pi: "pi_bsl1" }]);
  assert.equal((await SB.handleEvent(refund("evt_b1_r", "pi_bsl1", 999))).outcome, "card-refund");
  assert.deepEqual(await row("pi_bsl1"), ["refunded", 999, 0, 0, "none"]);
  // invoice_payment.paid first: kept until the invoice is applied
  assert.equal((await SB.handleEvent(invoicePaymentEv("evt_inpay_b2", "in_b2", "pi_bsl2"))).outcome, "invoice-payment-early");
  assert.equal((await SB.handleEvent(basilInvoiceEv("b2", "sub_b2", 999, pad(2)))).outcome, "extended");
  assert.deepEqual(await getQuery("SELECT pi FROM card_pay_refs WHERE ref = 'stripe:in_b2'"), [{ pi: "pi_bsl2" }]);
  assert.equal((await SB.handleEvent(dispute("evt_b2_d", "charge.dispute.created", "pi_bsl2", 999, "needs_response"))).outcome, "card-dispute");
  // the refund before both: applied once the link arrives
  assert.equal((await SB.handleEvent(refund("evt_b3_r", "pi_bsl3", 400))).outcome, "ignored");
  assert.equal((await SB.handleEvent(basilInvoiceEv("b3", "sub_b3", 999, pad(3)))).outcome, "extended");
  assert.equal((await SB.handleEvent(invoicePaymentEv("evt_inpay_b3", "in_b3", "pi_bsl3"))).outcome, "invoice-payment-noted");
  assert.deepEqual(await row("pi_bsl3"), ["part_refunded", 400, 0, 599, "none"]);
  assert.equal(await outcomeOf("evt_b3_r"), "card-refund");
  // an invoice the site never applied (made outside the site): its refund still matches nothing, and is listed
  assert.equal((await SB.handleEvent(invoicePaymentEv("evt_inpay_x", "in_elsewhere", "pi_elsewhere"))).outcome, "invoice-payment-early");
  assert.equal((await SB.handleEvent(refund("evt_x_r", "pi_elsewhere", 999))).outcome, "ignored");
  const look = (await PAY.attention(t)).stripe.map((e) => e.id);
  assert.ok(look.includes("evt_x_r"));
  for (const id of ["evt_inpay_b1", "evt_inpay_b2", "evt_inpay_b3", "evt_inpay_x", "evt_b1_r", "evt_b3_r"]) assert.ok(!look.includes(id), id);
  // one without a payment_intent (paid out of band): nothing to note, and not a look
  assert.equal((await SB.handleEvent({ id: "evt_inpay_oob", type: "invoice_payment.paid", created: 1,
    data: { object: { id: "inpay_oob", object: "invoice_payment", invoice: "in_b1", status: "paid", payment: { type: "out_of_band_payment" } } } })).outcome, "ignored");
  assert.ok(!(await PAY.attention(t)).stripe.some((e) => e.id === "evt_inpay_oob"));
});

test("the payments page's records never fail a payment: without card_pay_refs the donation and the invoice still land (webhook 200)", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  await runQuery("ALTER TABLE card_pay_refs RENAME TO card_pay_refs_away");
  try {
    const don = donationEv("evt_iso_don", "u-dave", 1200);
    don.data.object.payment_intent = "pi_iso_don";
    const r = await webhook(don);
    assert.equal(r.status, 200);
    assert.equal(r.json.outcome, "donation-perks");
    assert.deepEqual(await getQuery("SELECT usd_cents, status FROM donation_usd_log WHERE ref = 'don-evt_iso_don'"), [{ usd_cents: 1200, status: "credited" }]);
    const inv = invoiceEv("iso1", "sub_iso1", 999, { tier: "prime_time", target: "patv:isopad", user_id: "u-dave" });
    inv.data.object.payment_intent = "pi_iso_inv";
    const r2 = await webhook(inv);
    assert.equal(r2.status, 200);
    assert.equal(r2.json.outcome, "extended");
    assert.equal((await getQuery("SELECT COUNT(*) AS n FROM premium_ledger WHERE ref = 'stripe:in_iso1'"))[0].n, 1);
    // a refund the records can't look up: answered (200) as one that matched nothing - never a 500 Stripe would retry for days
    const r3 = await webhook(refund("evt_iso_ref", "pi_iso_elsewhere", 300));
    assert.equal(r3.status, 200);
    assert.equal(r3.json.outcome, "ignored");
  } finally {
    await runQuery("ALTER TABLE card_pay_refs_away RENAME TO card_pay_refs");
  }
  // ...and a subscription end whose record can't be read: still answered, and still listed
  await runQuery("ALTER TABLE stripe_sub_ends RENAME TO stripe_sub_ends_away");
  try {
    const r4 = await webhook({ id: "evt_iso_end", type: "customer.subscription.deleted", created: 1,
                               data: { object: { id: "sub_iso_never", object: "subscription", status: "canceled", metadata: {} } } });
    assert.equal(r4.status, 200);
    assert.equal(r4.json.outcome, "unknown-subscription");
  } finally {
    await runQuery("ALTER TABLE stripe_sub_ends_away RENAME TO stripe_sub_ends");
  }
});

test("a pad's relink whose subscriber resolves to no account keeps the row's own customer AND subscriber (never one member's portal on another's customer)", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  // bob's card subscription runs the pad; an earlier subscriber's open invoice of her OLD subscription is paid after her users row is
  // gone (staleaccounts' purge): Stripe names her customer, her id resolves to nobody. portal() opens stripe_customer for stripe_user
  const P = require(path.join(repo, "premium"));
  const s = await P.ensureSub("prime_time", "patv:purgepad", t);
  await runQuery("UPDATE premium_subs SET stripe_sub = 'sub_pg_bob', stripe_customer = 'cus_pg_bob', stripe_user = 'u-bob' WHERE id = ?", [s.id]);
  const late = invoiceEv("pg1", "sub_pg_old", 1999, { tier: "prime_time", target: "patv:purgepad", user_id: "u-purged-long-ago" });
  late.data.object.customer = "cus_pg_old";
  assert.equal((await SB.handleEvent(late)).outcome, "extended");
  const r = (await getQuery("SELECT stripe_customer, stripe_user FROM premium_subs WHERE id = ?", [s.id]))[0];
  assert.deepEqual([r.stripe_customer, r.stripe_user], ["cus_pg_bob", "u-bob"], "bob's billing portal stays his own customer's");
  // a subscriber who resolves: the new subscription's customer and subscriber move together
  const next = invoiceEv("pg2", "sub_pg_dave", 1999, { tier: "prime_time", target: "patv:purgepad", user_id: "u-dave" });
  next.data.object.customer = "cus_pg_dave";
  assert.equal((await SB.handleEvent(next)).outcome, "extended");
  assert.deepEqual(await getQuery("SELECT stripe_sub, stripe_customer, stripe_user FROM premium_subs WHERE id = ?", [s.id]),
                   [{ stripe_sub: "sub_pg_dave", stripe_customer: "cus_pg_dave", stripe_user: "u-dave" }]);
});

test("a records write that makes SQLite roll the WHOLE transaction back fails the webhook (Stripe retries): nothing kept outside it, never 'the payment stands'", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  const errs = [], realErr = console.error;
  const don = donationEv("evt_txl_don", "u-dave", 700);
  don.data.object.payment_intent = "pi_txl_don";
  const don2 = donationEv("evt_txl_don2", "u-dave", 800);
  don2.data.object.payment_intent = "pi_txl_don2";
  assert.equal((await SB.handleEvent(don)).outcome, "donation-perks");
  // RAISE(ROLLBACK) drops the whole transaction - what SQLITE_FULL / IOERR / NOMEM can do on their own
  const drop = (name, when, pi) => runQuery(`CREATE TRIGGER ${name} BEFORE ${when} ON card_pay_refs WHEN NEW.pi = '${pi}' BEGIN SELECT RAISE(ROLLBACK, 'test: transaction gone'); END`);
  await drop("txl_upd", "UPDATE", "pi_txl_don");
  await drop("txl_ins", "INSERT", "pi_txl_don2");
  console.error = (...a) => { errs.push(a.map(String).join(" ")); };
  try {
    // a perks donation's refund: its record update loses the transaction
    const r1 = await webhook(refund("evt_txl_r", "pi_txl_don", 700));
    assert.equal(r1.status, 500, "Stripe retries it");
    assert.equal(await outcomeOf("evt_txl_r"), undefined);
    assert.deepEqual(await getQuery("SELECT event_id FROM card_pay_early WHERE pi = 'pi_txl_don'"), [], "no early-refund row committed outside the transaction");
    // a donation whose payment record loses the transaction: not credited, and not logged as standing
    const r2 = await webhook(don2);
    assert.equal(r2.status, 500);
    assert.deepEqual(await getQuery("SELECT usd_cents FROM donation_usd_log WHERE ref = 'don-evt_txl_don2'"), []);
    assert.ok(!errs.some((l) => /the payment stands/.test(l)), errs.join(" | "));
  } finally {
    console.error = realErr;
    await runQuery("DROP TRIGGER IF EXISTS txl_upd");
    await runQuery("DROP TRIGGER IF EXISTS txl_ins");
  }
  // the fault gone: Stripe's retries land once
  assert.equal((await webhook(refund("evt_txl_r", "pi_txl_don", 700))).json.outcome, "card-refund");
  assert.deepEqual(await row("pi_txl_don"), ["refunded", 700, 0, 0, "none"]);
  assert.deepEqual(await getQuery("SELECT event_id FROM card_pay_early WHERE pi = 'pi_txl_don'"), []);
  assert.equal((await webhook(don2)).json.outcome, "donation-perks");
  assert.deepEqual(await getQuery("SELECT usd_cents, status FROM donation_usd_log WHERE ref = 'don-evt_txl_don2'"), [{ usd_cents: 800, status: "credited" }]);
});

/**
 * a READ that SQLite answers by rolling the whole open transaction back (the I/O / out-of-memory class), once: the first read matching
 * `re` with `param`. Outside a transaction it is a plain read error. -> {fired, inTx, after: statements issued after it, restore()}
 */
function readAbortOnce(re, param) {
  const D = require(path.join(repo, "dbUtils"));
  const db = D.db, origAll = db.all, origRun = db.run;
  const st = { fired: 0, inTx: null, after: [] };
  db.all = function (sql, params, cb) {
    if (st.fired) st.after.push(String(sql));
    else if (typeof cb === "function" && re.test(String(sql)) && Array.isArray(params) && params.includes(param)) {
      st.fired++;
      st.inTx = D.inTx();
      const fail = () => cb.call({}, Object.assign(new Error("SQLITE_IOERR: disk I/O error (test)"), { code: "SQLITE_IOERR", errno: 10 }));
      if (st.inTx) origRun.call(db, "ROLLBACK", [], fail); else fail();
      return db;
    }
    return origAll.apply(db, arguments);
  };
  db.run = function (sql) { if (st.fired) st.after.push(String(sql)); return origRun.apply(db, arguments); };
  st.restore = () => { db.all = origAll; db.run = origRun; };
  return st;
}
const writesIn = (sqls) => sqls.filter((s) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(s)).map((s) => s.replace(/\s+/g, " ").slice(0, 60));

test("a read error that drops the whole transaction while finding who paid a renewal never leaves the renewal committed outside it", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  const meta = { tier: "season_pass", target: "u-erin", user_id: "u-erin" };
  assert.equal((await SB.handleEvent(invoiceEv("rab1", "sub_rab1", 999, meta))).outcome, "extended");
  t += 25 * 86400e3;
  const f = readAbortOnce(/^SELECT 1 FROM users WHERE userId = \?/, "u-erin");
  let r;
  try { r = await webhook(invoiceEv("rab2", "sub_rab1", 999, meta)); } finally { f.restore(); }
  assert.equal(f.fired, 1, "the fault was reached");
  const n = async () => (await getQuery("SELECT COUNT(*) AS n FROM premium_ledger WHERE ref = 'stripe:in_rab2'"))[0].n;
  // landed whole (200 extended), or nothing of it (a 5xx Stripe retries) - never its credit committed without its event
  if (r.status === 200) assert.deepEqual([r.json.outcome, await n()], ["extended", 1]);
  else assert.deepEqual([await n(), await outcomeOf("evt_rab2"), writesIn(f.after)], [0, undefined, []], "status " + r.status);
  const again = await webhook(invoiceEv("rab2", "sub_rab1", 999, meta));
  assert.equal(again.status, 200);
  assert.ok(["dup", "extended"].includes(again.json.outcome), again.json.outcome);
  assert.equal(await n(), 1);
  assert.equal((await getQuery("SELECT payer_id FROM premium_ledger WHERE ref = 'stripe:in_rab2'"))[0].payer_id, "u-erin");
});

test("a read error that drops the whole transaction inside a payment's record: nothing more is written outside it, and the retry records it once", async () => {
  await PAY.setSettings(ADMIN, { alerts: "off" });
  const don = donationEv("evt_rab_don", "u-dave", 400);
  don.data.object.payment_intent = "pi_rab_don";
  const f = readAbortOnce(/^SELECT 1 FROM donation_credits WHERE payment_intent = \?/, "pi_rab_don");
  let r;
  try { r = await webhook(don); } finally { f.restore(); }
  assert.deepEqual([f.fired, f.inTx], [1, true]);
  assert.equal(r.status, 500, "the transaction is gone: Stripe retries");
  assert.deepEqual(writesIn(f.after), [], "no statement written outside the transaction");
  assert.deepEqual(await getQuery("SELECT usd_cents FROM donation_usd_log WHERE ref = 'don-evt_rab_don'"), []);
  assert.equal((await webhook(don)).json.outcome, "donation-perks");
  assert.deepEqual(await getQuery("SELECT ref FROM card_pay_refs WHERE pi = 'pi_rab_don'"), [{ ref: "don-evt_rab_don" }]);
  assert.deepEqual(await getQuery("SELECT usd_cents, status FROM donation_usd_log WHERE ref = 'don-evt_rab_don'"), [{ usd_cents: 400, status: "credited" }]);
});
