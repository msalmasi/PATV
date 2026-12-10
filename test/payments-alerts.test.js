// Tests for the optional new-payment alerts (payments.js alertNew, the hooks in stripebilling.js and cryptopay.js): off by default,
// "inbox" reaches Admins only (no Telegram), "inbox + Telegram" goes through opsalerts once per payment, a replayed webhook sends
// nothing, an alert that throws never touches the webhook's answer or the payment, crypto counted / held / from an unlinked wallet
// each alert once, and the hourly limit; an alert never names the account (it links to the payment). Also the webhook's records the
// payments page reads: who paid an invoice (the subscription's own subscriber), refunds / disputes of card payments that gave no points
// (card_pay_refs / card_pay_disputes), and an end Stripe sends twice. Made-up people and ids; a temp database; Stripe and the chains are
// never called.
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
const refund = (id, pi, cents) => ({ id, type: "charge.refunded", created: 1, data: { object: { id: "ch_" + pi, object: "charge", payment_intent: pi, amount_refunded: cents } } });
const dispute = (id, type, pi, cents, status) => ({ id, type, created: 1, data: { object: { id: "dp_" + pi, object: "dispute", payment_intent: pi, charge: "ch_" + pi, amount: cents, status } } });
/** a payments-page row found by a payment_intent or a reference: [status, refunded, charged back, kept, dispute] */
const row = async (q) => { const x = (await PAY.list({ q, status: "all" })).rows; assert.equal(x.length, 1, q); return [x[0].status, x[0].refunded_cents, x[0].charged_back_cents, x[0].kept_cents, x[0].dispute]; };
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
  const end = (id, type, status, m) => ({ id, type, created: 1, data: { object: { id: "sub_ul1", object: "subscription", status, metadata: m } } });
  assert.equal((await SB.handleEvent(end("evt_ulend1", "customer.subscription.updated", "unpaid", meta))).outcome, "unlinked");
  assert.equal((await SB.handleEvent(end("evt_ulend2", "customer.subscription.deleted", "canceled", meta))).outcome, "already-unlinked");
  assert.equal((await SB.handleEvent(end("evt_ulend4", "customer.subscription.deleted", "canceled", {}))).outcome, "unknown-subscription", "no metadata: can't tell");
  assert.equal((await SB.handleEvent({ id: "evt_ulend3", type: "customer.subscription.deleted", created: 1, data: { object: { id: "sub_nobody", status: "canceled",
    metadata: { tier: "season_pass", target: "u-nobody" } } } })).outcome, "unknown-subscription", "a pad / account the site doesn't hold");
  const look = (await PAY.attention(t)).stripe.map((e) => e.id);
  assert.ok(look.includes("evt_ulend1"), "a subscription ending is listed once (its own line)");
  assert.ok(!look.includes("evt_ulend2"), "...not twice");
  assert.ok(look.includes("evt_ulend3") && look.includes("evt_ulend4"));
});
