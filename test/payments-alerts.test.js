// Tests for the optional new-payment alerts (payments.js alertNew, the hooks in stripebilling.js and cryptopay.js): off by default,
// "inbox" reaches Admins only (no Telegram), "inbox + Telegram" goes through opsalerts once per payment, a replayed webhook sends
// nothing, an alert that throws never touches the webhook's answer or the payment, crypto counted / held each alert once, and the
// hourly limit. Made-up people and ids; a temp database; Stripe and the chains are never called.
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
  assert.deepEqual(await alerts(), ["u-alice", "u-bob"].map((u) => ({ user_id: u, kind: "admin", title: "💵 New donation: $25.00 by card", body: "@dave · /admin/payments",
                                                                       link: "/admin/payments", ref: "ops:payments:don-evt_d1" })));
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
    assert.deepEqual(filed, [{ source: "payments", ref: "stripe:in_s1", title: "💵 New subscription (Season Pass): $9.99 by card", body: "@erin · /admin/payments" }]);
    const ib = (await alerts()).filter((n) => n.ref === "ops:payments:stripe:in_s1");
    assert.deepEqual(ib.map((n) => [n.user_id, n.kind, n.title]), [["u-alice", "admin", "🚨 💵 New subscription (Season Pass): $9.99 by card"],
                                                                  ["u-bob", "admin", "🚨 💵 New subscription (Season Pass): $9.99 by card"]], "opsalerts' own inbox notices");
    const ob = await getQuery("SELECT user_id, kind, text FROM telegram_outbox");
    assert.deepEqual(ob.map((x) => [x.user_id, x.kind]), [["u-alice", "ops"]], "Telegram only for a linked Admin");
    assert.match(ob[0].text, /New subscription \(Season Pass\): \$9\.99 by card\n@erin · \/admin\/payments/);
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
    { ref: CP.claimIdOf(a), kind: "donation", method: "crypto", held: false, cents: 2500, currency: "usd", userId: "u-dave", wallet: null, coin_amount: "25.00", coin: "USDC", chain: "sol" },
    { ref: CP.claimIdOf(b).replace(/^cdon-/, "cheld-"), kind: "donation", method: "crypto", held: true, cents: 150000, currency: "usd", userId: "u-dave", wallet: null,
      coin_amount: "1500.00", coin: "USDC", chain: "sol" },
  ]);
  const ib = (await alerts()).filter((n) => n.user_id === "u-alice" && /^ops:payments:c(don|held)-/.test(n.ref));
  assert.deepEqual(ib.map((n) => n.title).sort(), ["💵 Crypto donation held for review: 1500.00 USDC (Solana)", "💵 New donation: 25.00 USDC (Solana)"]);
  assert.ok(ib.every((n) => n.body === "@dave · /admin/payments"));
});

test("inbox mode's hourly limit: 12 an hour, then the page is the record", async () => {
  await PAY.setSettings(ADMIN, { alerts: "inbox" });
  PAY._resetAlerts();
  for (let i = 0; i < 12; i++) assert.equal((await realAlert({ ref: "lim-" + i, kind: "donation", method: "card", cents: 100, currency: "usd", userId: "u-dave" })).sent, true);
  assert.deepEqual(await realAlert({ ref: "lim-12", kind: "donation", method: "card", cents: 100, currency: "usd", userId: "u-dave" }), { sent: false, mode: "inbox", limited: true });
  t += 3600e3;
  assert.equal((await realAlert({ ref: "lim-13", kind: "donation", method: "card", cents: 100, currency: "usd", wallet: "WaLLeTaddre55xyz" })).sent, true, "an hour later");
  const n = (await alerts()).find((x) => x.ref === "ops:payments:lim-13");
  assert.equal(n.body, "unlinked wallet WaLL…xyz · /admin/payments");
  await PAY.setSettings(ADMIN, { alerts: "off" });
});
