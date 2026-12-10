// Tests for the /admin/payments page (payments.js routes, views/admin/payments.ejs, public/js/admin-payments.js): the gate (signed out
// and members -> /login, Staff "Admins only." with no data, Admins the page), the API's 401 / 403 / 200, the CSV download (headers,
// the audit row), the alert switch's POST (same site, JSON, a valid value, audited), and the page script's pure view functions on
// rows the API really returns (the phone layout's labels too). Made-up people and ids; a temp database; no network.
//   node --test test/payments-page.test.js     (temp DB; NODE_PATH = the site's node_modules)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "payments-page-test-"));
process.chdir(tmp);
delete process.env.STAGING;
for (const k of ["STRIPE_ENABLED", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]) delete process.env[k];
process.env.SECRET_KEY = "test-secret";
process.env.PAD_DIR = path.join(tmp, "pad");
const express = require("express");
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const PAY = require(path.join(repo, "payments"));
const V = require(path.join(repo, "public", "js", "admin-payments.js"));

const D = (iso) => Date.parse(iso);
const NOW = D("2026-12-09T15:00:00Z");
PAY._setClock(() => NOW);
const WALLET = "9QwErTyUnL1nkedWa11et4Page7estAddre55xyzAb";
const users = new Map();
const U = {};
let base, server;
const count = (s, re) => (String(s).match(re) || []).length;

async function mkUser(id, name, cls) {
  await runQuery("INSERT INTO users (userId, username, displayname, password, class) VALUES (?, ?, ?, 'x', ?)", [id, name, name, cls]);
  const u = { userId: id, username: name, class: cls };
  users.set(id, u);
  return u;
}

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, level INTEGER DEFAULT 0, avatar TEXT, archived_at INTEGER)`);
  await runQuery("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT, type TEXT, points INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, note TEXT)");
  U.admin = await mkUser("u-alice", "alice", "Admin");
  U.staff = await mkUser("u-bob", "bob", "Staff");
  U.pleb = await mkUser("u-carol", "carol", "pleb");
  await mkUser("u-dave", "dave", "pleb");
  await mkUser("u-erin", "erin", "pleb");
  for (const m of ["funding", "donationpromo", "cryptopay", "premium", "rooms", "stripebilling", "supportpage"]) await require(path.join(repo, m)).init();
  // a few payments: card perks, card with points, crypto credited and unclaimed, a subscription
  const log = (ref, uid, cents, at, session) => runQuery(`INSERT INTO donation_usd_log (ref, user_id, via, paid_at, usd_cents, status, session, created)
                                                          VALUES (?, ?, 'card', ?, ?, 'credited', ?, ?)`, [ref, uid, at, cents, session || null, at]);
  await log("don-evt_p1", "u-dave", 2500, D("2026-12-09T13:00:00Z"), "cs_test_p1");
  await log("don-evt_p2", "u-erin", 10000, D("2026-12-08T13:00:00Z"), "cs_test_p2");
  await runQuery(`INSERT INTO donation_credits (ref, user_id, via, payment_intent, usd_cents, pat, bonus, created) VALUES ('don-evt_p2', 'u-erin', 'card', 'pi_p2', 10000, 12000, 2000, 1)`);
  await runQuery("INSERT INTO support_prefs (user_id, show_name, updated) VALUES ('u-erin', 1, 1)");
  const cp = (id, status, cents, at, uid, src, hold) => runQuery(`INSERT INTO crypto_payments (id, chain, token, token_addr, tx, idx, block, src_addr, dst_addr, raw_amount,
      usd_cents, status, user_id, pat, bonus, seen, hold_reason) VALUES (?, 'sol', 'USDC', 'MINT', ?, '0', 1, ?, 'RECEIVER', ?, ?, ?, ?, 0, 0, ?, ?)`,
    [id, "TX" + id, src, String(cents * 10000), cents, status, uid, at, hold || null]);
  await cp("c1", "credited", 2500, D("2026-12-07T12:00:00Z"), "u-dave", "SRCdave");
  await cp("c2", "unclaimed", 1000, D("2026-12-06T12:00:00Z"), null, WALLET);
  await cp("c3", "held", 200000, D("2026-12-06T11:00:00Z"), "u-erin", "SRCerin", "max");
  await runQuery("INSERT INTO rooms_registry (room_id, slug, title) VALUES ('patv:pagepad', 'pagepad', 'Page Pad')");
  await runQuery("INSERT INTO premium_subs (id, tier, target, stripe_sub, stripe_through, started, updated) VALUES (1, 'prime_time', 'patv:pagepad', 'sub_x', 0, 1, 1)");
  await runQuery(`INSERT INTO premium_ledger (ref, sub_id, tier, target, kind, payer_id, amount, days, routing, via, created)
                  VALUES ('stripe:in_p1', 1, 'prime_time', 'patv:pagepad', 'stripe', 'u-dave', 0, 30, ?, 'stripe', ?)`,
                 [JSON.stringify({ currency: "usd", amount_paid: 999 }), D("2026-12-05T12:00:00Z")]);
  await runQuery("INSERT INTO stripe_events (id, type, created, received, outcome) VALUES ('evt_x1', 'customer.subscription.updated', 1, ?, 'unknown-subscription')", [NOW - 86400e3]);

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.flash = () => []; res.locals.ogBase = "http://test"; next(); });
  app.set("views", path.join(repo, "views"));
  app.set("view engine", "ejs");
  const addUser = (req, res, next) => { const u = req.get("x-test-user"); req.user = u ? users.get(u) || null : null; next(); };
  PAY.register(app, { addUser });
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => server && server.close());

function req(method, url, { who, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({}, headers);
    if (who) h["x-test-user"] = who.userId;
    const b = body == null ? null : typeof body === "string" ? body : JSON.stringify(body);
    if (b != null) { h["Content-Length"] = Buffer.byteLength(b); if (!h["Content-Type"]) h["Content-Type"] = "application/json"; }
    const r = http.request(base + url, { method, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const s = Buffer.concat(chunks).toString("utf8"); let j = null; try { j = JSON.parse(s); } catch (e) { j = null; } resolve({ status: res.statusCode, headers: res.headers, json: j, text: s }); });
    });
    r.on("error", reject);
    if (b != null) r.write(b);
    r.end();
  });
}
const page = (who) => req("GET", "/admin/payments", { who });

test("route: the admin area's gate, then payments.view - members go to /login, Staff see 'Admins only.' and nothing else", async () => {
  for (const who of [null, U.pleb]) {
    const r = await page(who);
    assert.equal(r.status, 302, "signed out / a member");
    assert.equal(r.headers.location, "/login");
  }
  const r = await page(U.staff);
  assert.equal(r.status, 200);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.headers["x-robots-tag"], "noindex");
  assert.match(r.text, /Admins only\./);
  assert.ok(!r.text.includes("admin-payments.js"), "no script for Staff");
  for (const id of ["pmTiles", "pmRows", "pmAttn", "pmAlertsForm", "pmCsv"]) assert.ok(!r.text.includes(`id="${id}"`), "no data shell #" + id);
  assert.ok(!r.text.includes('href="/admin/payments"'), "no nav entry for a page that says Admins only");
  assert.match(r.text, /href="\/admin\/economy" aria-current="true">/, "drawn under Economy");
});

test("route: Admins get the page - the shell, its nav entry as the current page, the shells, the script, no 'money'", async () => {
  const r = await page(U.admin);
  assert.equal(r.status, 200);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.headers["x-robots-tag"], "noindex");
  const h = r.text;
  assert.match(h, /<title>[^<]*Admin · Donations &amp; purchases/);
  assert.match(h, /class="adm-side"/);
  assert.match(h, /\/public\/css\/admin\.css\?v=4/);
  assert.match(h, /\/public\/js\/admin-shell\.js\?v=2/);
  assert.match(h, /<a href="\/admin\/payments" aria-current="page"><span class="ic" aria-hidden="true">💵<\/span><span class="lb">Donations &amp; purchases<\/span><\/a>/);
  assert.equal(count(h, /aria-current="page"/g), 1, "the section's own page; no sub-link is");
  for (const [href, label] of [["#totals", "Totals"], ["#list", "All payments"], ["#attention", "Needs a look"], ["#alerts", "Alerts"]]) {
    assert.equal(count(h, new RegExp(`href="${href}">${label}<`, "g")), 2, href + " in the sidebar and the sub-bar");
  }
  for (const id of ["totals", "list", "attention", "alerts", "pmTiles", "pmPending", "pmMonths", "pmMonthsBox", "pmRows", "pmMsg", "pmPrev", "pmNext", "pmPage",
                    "pmFrom", "pmTo", "pmDates", "pmSearch", "pmQ", "pmCsv", "pmAttn", "pmAlertsForm", "pmAlertsMsg", "pmStripeOff"]) {
    assert.ok(h.includes(`id="${id}"`), "#" + id);
  }
  assert.match(h, /id="list" aria-labelledby="pmListT" data-today="2026-12-09"/);
  assert.equal(count(h, /<table data-nofilter/g), 2, "the list and the by-month table are paged / drawn by the script: no row filter");
  assert.match(h, /<script src="\/public\/js\/admin-payments\.js\?v=3" defer><\/script>/);
  assert.match(h, /id="pmStripeOff">Card payments are switched off \(STRIPE_ENABLED\)\.<\/p>/, "Stripe is off here");
  assert.match(h, /Amounts are gross: Stripe fees aren't stored; see Stripe for net\./);
  assert.match(h, /Kept = received less the refunds and chargebacks the site knows about: those of card donations that gave points, and of every card payment the site recorded after refund tracking began \(when this page was added\)\./);
  assert.ok(!/(January|February|March|April|May|June|July|August|September|October|November|December) 20\d\d/.test(h.split('id="admMain"')[1]),
            "no release month in the page's text: refund tracking begins when this release is deployed");
  assert.match(h, /isn't subtracted: "Needs a look" lists it and the line under the tiles counts it\./);
  assert.ok(!h.includes("Card time = when checkout opened"), "card time is when Stripe told the site now");
  assert.match(h, /<p class="adm-help" id="pmPending">Loading…<\/p>/, "no blank line while loading");
  assert.match(h, /<p class="adm-help" id="pmGap" hidden><\/p>/);
  for (const [v, label] of [["", "All"], ["donation", "Donations"], ["subscription", "Subscriptions"], ["card", "Card"], ["crypto", "Crypto"], ["counted", "Counted"],
                            ["refunds", "Refunded &amp; disputed"], ["pending", "Pending"], ["not_counted", "Not counted"], ["all", "Everything"]]) {
    assert.ok(h.includes(`data-v="${v}" aria-pressed="${v === "" || v === "counted" ? "true" : "false"}">${label}<`), label);
  }
  for (const n of [7, 30, 90, "all"]) assert.ok(h.includes(`data-days="${n}"`), n + " days");
  assert.match(h, /<label for="pmQ">Search<input type="search" id="pmQ"[^>]*placeholder="name, wallet or reference">/);
  assert.match(h, /Search finds an account by name, a sending wallet or a reference \(a Stripe cs_ \/ in_ \/ pi_ id, a transaction hash, the payment's own reference\) from its first 6 characters\./);
  // every chip group has a visible label (its group is named by it)
  for (const [id, label, f] of [["pmKindL", "Kind", 'data-f="kind"'], ["pmMethL", "Paid by", 'data-f="method"'], ["pmStL", "Status", 'data-f="status"'], ["pmDaysL", "Dates", ""]]) {
    assert.match(h, new RegExp(`<span class="pm-flab" id="${id}">${label}</span>\\s*<div class="ef-seg" role="group" aria-labelledby="${id}"${f ? " " + f : ""}>`), label);
  }
  // the filters fold into "Filters" on a phone (open in the HTML; the script closes it there unless a filter is set)
  assert.match(h, /<details class="pm-fbox" id="pmFilters" open>\s*<summary>Filters<\/summary>/);
  assert.match(h, /@media \(min-width: 641px\) \{\s*\.pm-fbox > summary \{ display: none; \}/);
  assert.match(h, /<th scope="col">Reference<\/th><\/tr><\/thead>/);
  assert.match(h, /crypto from a wallet nobody linked\)\.<\/legend>/);
  assert.match(h, /name="pmAlerts" value="off" checked>/, "the alerts are off by default");
  assert.match(h, /<b>Inbox<\/b> - a 🛠️ Admin notice to every Admin on the website: the amount and a link to the payment\. Who paid stays on this page\./);
  assert.match(h, /<b>Inbox \+ Telegram<\/b> - the same, and a Telegram alert with the amount\. No account name goes to Telegram\./);
  assert.ok(!/The account name and the amount go to Telegram/.test(h));
  assert.match(h, /href="\/admin\/comps#gifts"/);
  assert.match(h, /href="\/shop\/admin"/);
  // the phone layout: stacked cards under 640 px, by the cells' data-label; no color-mix (older WebKit)
  assert.match(h, /@media \(max-width: 640px\)/);
  assert.match(h, /grid-template-areas: "amt st" "who when" "what what" "link link"/, "a two-line card: amount + status, who + when");
  assert.match(h, /td\.pm-amt\[data-meth\]::after \{ content: " · " attr\(data-meth\)/, "the method folded into the amount");
  assert.match(h, /td\.pm-meth, \.pm-tbl tr\.pm-row td\.pm-pts, \.pm-tbl tr\.pm-row td\.pm-what\.pm-don, \.pm-tbl tr\.pm-row td\.pm-link\.pm-copyref,/,
               "the method, points, a donation's 'What' and the Stripe reference stay off the phone card");
  assert.match(h, /\.pm-tbl \.pm-prof \{ display: none; \}/, "no 10 px profile arrow to tap on a phone");
  assert.ok(!/td\[data-label\]::before/.test(h), "no 'When:' labels on the compact card");
  assert.match(h, /\.pm-tiles \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
  assert.ok(!/color-mix/.test(h));
  const mainHtml = h.replace(/<script[\s\S]*?<\/script>/g, "").split('id="admMain"')[1];
  assert.ok(!/money/i.test(mainHtml), "payments, donations and purchases - never 'money'");
  assert.ok(!/money/i.test(Object.values(V).filter((x) => typeof x === "string").join(" ")), "nor in the script's sentences");
});

test("API: 401 signed out, 403 Staff and members, the list + totals + needs a look for Admins (no-store)", async () => {
  let r = await req("GET", "/api/admin/payments");
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { ok: false, error: "Sign in first." });
  for (const who of [U.staff, U.pleb]) {
    r = await req("GET", "/api/admin/payments", { who });
    assert.equal(r.status, 403);
    assert.deepEqual(r.json, { ok: false, error: "Admins only." });
  }
  r = await req("GET", "/api/admin/payments", { who: U.admin });
  assert.equal(r.status, 200);
  assert.equal(r.headers["cache-control"], "no-store");
  const b = r.json;
  assert.equal(b.ok, true);
  assert.equal(b.stripe, false);
  assert.deepEqual([b.list.total, b.list.page, b.list.pages, b.list.per], [4, 1, 1, 50]);
  assert.deepEqual(b.list.rows.map((x) => x.ref), ["don-evt_p1", "don-evt_p2", "c1", "stripe:in_p1"], "counted, newest first");
  assert.ok(b.totals && b.totals.ranges.length === 4, "totals with page 1");
  assert.equal(b.attention.crypto.length, 2);
  assert.equal(b.attention.stripe.length, 1);
  r = await req("GET", "/api/admin/payments?status=all&method=crypto&q=%40dave", { who: U.admin });
  assert.deepEqual(r.json.list.rows.map((x) => x.ref), ["c1"]);
  assert.deepEqual(r.json.list.filters, { kind: "", method: "crypto", status: "all", from: "", to: "", q: "dave", page: 1 });
});

test("API: past page 1 the totals come only when the page asks (totals=1: it opened on a later page and has none)", async () => {
  for (let i = 0; i < 52; i++) {
    await runQuery(`INSERT INTO donation_usd_log (ref, user_id, via, paid_at, usd_cents, status, created) VALUES (?, 'u-dave', 'card', ?, 100, 'credited', 1)`,
                   ["don-evt_pg" + i, D("2026-09-01T12:00:00Z") + i]);
  }
  try {
    let r = await req("GET", "/api/admin/payments?page=2", { who: U.admin });
    assert.equal(r.json.list.page, 2);
    assert.equal(r.json.totals, undefined);
    assert.ok(Array.isArray(r.json.attention.crypto));
    r = await req("GET", "/api/admin/payments?page=2&totals=1", { who: U.admin });
    assert.equal(r.json.list.page, 2);
    assert.ok(r.json.totals && r.json.totals.ranges.length === 4, "a deep link to page 2 gets its totals");
    assert.equal(r.json.totals.ranges.find((x) => x.key === "all").currencies[0].total.n, r.json.list.total, "the same payments as the default list");
  } finally {
    await runQuery("DELETE FROM donation_usd_log WHERE ref LIKE 'don-evt_pg%'");
  }
});

test("API: a load that fails says so in words (never 'failed'), and nothing else", async () => {
  await runQuery("ALTER TABLE donation_disputes RENAME COLUMN cents TO cents_moved");
  try {
    const r = await req("GET", "/api/admin/payments", { who: U.admin });
    assert.equal(r.status, 500);
    assert.deepEqual(r.json, { ok: false, error: "Couldn't load the payments - try again." });
    assert.equal(r.json.error, V.LOAD_FAILED, "the page says the same");
  } finally {
    await runQuery("ALTER TABLE donation_disputes RENAME COLUMN cents_moved TO cents");
  }
});

test("CSV: Admins only, a text/csv attachment with today's date, not cached, the filters applied, and an audit row", async () => {
  assert.equal((await req("GET", "/api/admin/payments.csv")).status, 401);
  assert.equal((await req("GET", "/api/admin/payments.csv", { who: U.staff })).status, 403);
  const r = await req("GET", "/api/admin/payments.csv?method=card&kind=donation&q=erin", { who: U.admin });
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "text/csv; charset=utf-8");
  assert.equal(r.headers["content-disposition"], "attachment; filename=payments-2026-12-09.csv");
  assert.equal(r.headers["cache-control"], "no-store");
  const lines = r.text.replace(/^\ufeff/, "").trim().split("\r\n");
  assert.equal(lines[0], PAY.CSV_COLS.join(","));
  assert.deepEqual(lines.slice(1), ["2026-12-08T13:00:00Z,2026-12-08 08:00:00,donation,card,erin,Support PATV,100.00,usd,,,,paid,0.00,0.00,100.00,none,12000,2000,cs_test_p2,don-evt_p2"]);
  const a = await getQuery("SELECT admin_id, admin_name, action, target_id, detail FROM admin_audit WHERE action = 'payments_export'");
  assert.equal(a.length, 1);
  assert.deepEqual([a[0].admin_id, a[0].admin_name, a[0].target_id], ["u-alice", "alice", null]);
  assert.deepEqual(JSON.parse(a[0].detail), { rows: 1, capped: false, filters: { kind: "donation", method: "card", status: "counted", from: "", to: "", q: "erin" } });
});

test("settings: Admins only, same site, JSON, a valid value - and audited", async () => {
  const post = (body, o = {}) => req("POST", "/api/admin/payments/settings", { who: o.who === undefined ? U.admin : o.who, body, headers: o.headers || { Origin: base } });
  assert.equal((await post({ alerts: "inbox" }, { who: null })).status, 401);
  assert.equal((await post({ alerts: "inbox" }, { who: U.staff })).status, 403);
  let r = await post({ alerts: "inbox" }, { headers: { Origin: "https://elsewhere.example" } });
  assert.equal(r.status, 403, "another site");
  assert.match(r.json.error, /Security check failed/);
  r = await post("alerts=inbox", { headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(r.status, 403, "not JSON");
  r = await post({ alerts: "everyone" });
  assert.equal(r.status, 400);
  assert.equal((await PAY.getSettings()).alerts, "off", "nothing changed");
  r = await post({ alerts: "inbox_telegram" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, settings: { alerts: "inbox_telegram", updated: NOW, actor: "alice", when: "Dec 9, 2026, 10:00 AM ET" } });
  assert.equal(V.lastChanged(r.json.settings), "Last changed Dec 9, 2026, 10:00 AM ET by alice.", "what the page redraws after a save");
  const a = await getQuery("SELECT admin_id, detail FROM admin_audit WHERE action = 'payments_alerts'");
  assert.deepEqual(a.map((x) => [x.admin_id, JSON.parse(x.detail)]), [["u-alice", { before: "off", after: "inbox_telegram" }]]);
  const h = (await page(U.admin)).text;
  assert.match(h, /name="pmAlerts" value="inbox_telegram" checked>/);
  assert.match(h, /<span id="pmAlertsLast">Last changed Dec 9, 2026, 10:00 AM ET by alice\.<\/span>/, "New York time, like the rest of the page");
  await post({ alerts: "off" });
});

test("view functions: each column from the API's rows - who, what, amount, method, status, points, reference; the phone card", async () => {
  const rows = (await PAY.list({ status: "all" })).rows;
  const by = (ref) => rows.find((r) => r.ref === ref);
  assert.deepEqual(V.STATUS_WORDS, PAY.STATUS_WORDS, "the page and the server say the same words");
  assert.deepEqual(V.COLS.map((c) => c[1]), ["When", "Who", "What", "Amount", "Method", "Status", "Points", "Reference"]);
  // a card donation with points, listed on /support
  const p2 = V.rowView(by("don-evt_p2"));
  assert.deepEqual(p2.map((c) => c.label), ["When", "Who", "What", "Amount", "Method", "Status", "Points", "Reference"], "every cell carries its column's name");
  // the phone card: a donation's "What" (always Support PATV) and a Stripe reference hidden there; a card amount says "· card"
  assert.deepEqual(p2.map((c) => c.cls), ["pm-when", "pm-who", "pm-what pm-don", "pm-amt num", "pm-meth", "pm-st", "pm-pts", "pm-link pm-copyref"]);
  assert.equal(p2[3].meth, "card");
  assert.deepEqual(p2[0], { cls: "pm-when", label: "When", text: "Dec 8, 2026, 8:00 AM ET", title: "2026-12-08 13:00 UTC" });
  assert.deepEqual(p2[1].who, { text: "@erin", href: "/admin/accounts?u=erin#lookup", title: "Account security: sessions, deletion", prof: "/u/erin", chip: "listed on /support" });
  assert.equal(p2[2].text, "Support PATV");
  assert.equal(p2[3].text, "$100.00");
  assert.equal(p2[4].text, "💳 card");
  assert.deepEqual(p2[5].chips, [{ text: "paid", cls: "ok" }]);
  assert.equal(p2[6].text, "12,000 points (+2,000 incentive)");
  assert.deepEqual(p2[7].link, { copy: "cs_test_p2", text: "cs_test_p2" }, "the Stripe reference to copy, no link out");
  assert.deepEqual(V.link({ method: "card", ext_ref: "cs_live_a1B2c3D4e5F6g7H8i9J0k1L2m3N4" }), { copy: "cs_live_a1B2c3D4e5F6g7H8i9J0k1L2m3N4", text: "cs_live_a1B2…m3N4" }, "a long one shortened, copied whole");
  assert.equal(V.rowView(by("don-evt_p1"))[6].text, "perks only");
  // crypto: the coin, the chain, about how many dollars, the explorer
  const c1 = V.rowView(by("c1"));
  assert.equal(c1[3].text, "25.00 USDC · Solana (~$25.00)");
  assert.equal(c1[4].text, "🪙 crypto", "the same word as the filter, the tiles and the CSV");
  assert.equal(c1[3].meth, "", "a crypto amount already names its coin");
  assert.equal(c1[7].cls, "pm-link", "an explorer link stays on the phone card");
  assert.deepEqual(c1[7].link, { href: "https://solscan.io/tx/TXc1", text: "explorer ↗" });
  const c2 = V.rowView(by("c2"));
  assert.deepEqual(c2[1].who, { text: "unlinked wallet 9QwE…zAb", title: WALLET });
  assert.deepEqual(c2[5].chips, [{ text: "received, no account", cls: "admin" }]);
  assert.equal(c2[6].text, "", "no points for crypto not counted");
  const c3 = V.rowView(by("c3"));
  assert.deepEqual(c3[5].chips, [{ text: "held for review", cls: "admin", title: "over the per-transfer maximum" }]);
  assert.equal(c3[3].text, "2,000.00 USDC · Solana (~$2,000.00)");
  // a subscription: what, the sub-state chip, the invoice to copy
  const s1 = V.rowView(by("stripe:in_p1"));
  assert.equal(s1[2].text, "Prime Time · Page Pad");
  assert.deepEqual(s1[5].chips, [{ text: "paid", cls: "ok" }, { text: "active", cls: "ok" }]);
  assert.deepEqual(s1[7].link, { copy: "in_p1", text: "in_p1" });
  assert.equal(s1[2].cls, "pm-what", "a subscription's 'What' stays on the phone card");
  // the other accounts and states
  assert.deepEqual(V.who({ who: "deleted" }), { text: "deleted account" });
  assert.deepEqual(V.who({ who: "unknown" }), { text: "unknown account" });
  assert.deepEqual(V.status({ status: "part_refunded", refunded_cents: 1500, currency: "usd", kind: "donation" }), [{ text: "part refunded", cls: "bad", title: "$15.00 refunded" }]);
  assert.deepEqual(V.status({ status: "charged_back", kind: "donation" }), [{ text: "charged back", cls: "bad" }]);
  assert.deepEqual(V.status({ status: "disputed", dispute: "open", dispute_open_cents: 2500, currency: "usd", kind: "donation" }),
                   [{ text: "disputed", cls: "admin", title: "$25.00 on hold until the dispute is decided" }]);
  assert.equal(V.who({ who: "account", account: "dave", anon: true }).chip, "gave anonymously");
  assert.deepEqual(V.status({ status: "not_counted", raw_status: "dust", kind: "donation" }), [{ text: "not counted · dust", cls: "" }]);
  assert.deepEqual(V.status({ status: "trial", kind: "subscription", sub_state: "cancelled" }), [{ text: "trial", cls: "" }, { text: "cancelled", cls: "" }]);
  assert.equal(V.money(123456, "eur"), "EUR 1,234.56");
  assert.equal(V.when(0).text, "—");
  // a name that needs escaping goes in as text: the functions return plain strings, never markup
  const evil = V.rowView({ ...by("don-evt_p1"), account: "<img src=x>", what: "<b>x</b>" });
  assert.equal(evil[1].who.text, "@<img src=x>");
  assert.equal(evil[1].who.href, "/admin/accounts?u=%3Cimg%20src%3Dx%3E#lookup");
  const src = fs.readFileSync(path.join(repo, "public/js/admin-payments.js"), "utf8");
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), "text through textContent only");
  // (the fetch options and a browser whose storage throws are checked on the booted page: test/admin-payments-js.test.js)
});

test("view functions: tiles, the not-counted-yet line, months, needs a look, empty states", async () => {
  const t = await PAY.totals(NOW);
  const tiles = t.ranges.map(V.tile);
  assert.deepEqual(tiles.map((x) => [x.label, x.main, x.count]), [["Today", "$25.00", "1 payment"], ["7 days", "$159.99", "4 payments"],
                                                                     ["30 days", "$159.99", "4 payments"], ["All time", "$159.99", "4 payments"]]);
  assert.equal(tiles[1].sub, "$159.99 received · $0.00 refunded");
  assert.equal(tiles[1].by, "Card $134.99 · crypto $25.00 · donations $150.00 · subscriptions $9.99");
  assert.deepEqual(V.tile({ key: "today", label: "Today", currencies: [] }), { key: "today", label: "Today", main: "$0.00", count: "0 payments", sub: "$0.00 received · $0.00 refunded", by: "", extra: [] });
  const withEur = V.tile({ key: "all", label: "All time", currencies: [
    { currency: "usd", total: { n: 2, received: 3000, refunded: 500, charged_back: 1000, kept: 1500, disputes: 1, disputed: 700 },
      card: { kept: 1500 }, crypto: { kept: 0 }, donation: { kept: 1500 }, subscription: { kept: 0 } },
    { currency: "eur", total: { n: 1, received: 500, refunded: 0, charged_back: 0, kept: 500, disputes: 0, disputed: 0 } }] });
  assert.equal(withEur.sub, "$30.00 received · $15.00 refunded or charged back · 1 open dispute: $7.00 on hold", "what an open dispute holds back");
  assert.equal(V.tile({ key: "all", label: "All time", currencies: [{ currency: "usd", total: { n: 1, received: 100, refunded: 0, charged_back: 0, kept: 100, disputes: 2, disputed: 0 },
    card: { kept: 100 }, crypto: { kept: 0 }, donation: { kept: 100 }, subscription: { kept: 0 } }] }).sub, "$1.00 received · $0.00 refunded · 2 open disputes", "inquiries hold nothing");
  assert.equal(V.gapLine({ unmatched: 0 }), "");
  assert.equal(V.gapLine({ unmatched: 1 }), "1 card refund or dispute event from Stripe matched no payment the site recorded, so Kept doesn't subtract it: " +
                                            "see \"Needs a look\" (last 90 days) and Stripe.");
  assert.match(V.gapLine({ unmatched: 3 }), /^3 card refund or dispute events from Stripe matched no payment .* subtract them:/);
  assert.deepEqual(withEur.extra, ["EUR 5.00 kept (1)"]);
  assert.equal(V.pendingLine(t), "Received, not counted yet (crypto): 2 transfers, $2,010.00 - confirming, held for review or from a wallet nobody linked.");
  assert.equal(V.pendingLine({ pending: { n: 0, cents: 0 } }), "Received, not counted yet (crypto): none.");
  assert.deepEqual(V.monthRows(t), [["2026-12", "4", "$159.99", "$0.00", "$159.99"]]);
  const att = V.attention(await PAY.attention(NOW));
  assert.deepEqual(att.map((g) => [g.title, g.items.length]), [["Crypto waiting for a decision", 2], ["Stripe events that need a look (last 90 days)", 1]]);
  assert.equal(att[0].items[0].text, "10.00 USDC · Solana (~$10.00) from unlinked wallet 9QwE…zAb · received, no account");
  assert.equal(att[0].items[0].href, "/admin/crypto#unclaimed");
  assert.equal(att[0].items[1].text, "2,000.00 USDC · Solana (~$2,000.00) from @erin · held for review (over the per-transfer maximum)");
  assert.match(att[1].items[0].sub, /customer\.subscription\.updated · unknown-subscription · evt_x1$/);
  assert.deepEqual(V.attention({ crypto: [], flagged: [], stripe: [] }), []);
  // empty states
  assert.equal(V.emptyText({ total: 0 }, V.fromSearch("")), "No payments yet. Card and crypto donations and card subscriptions show here as they arrive.");
  assert.equal(V.emptyText({ total: 0 }, V.fromSearch("?pm=crypto")), "Nothing matches these filters.");
  assert.equal(V.emptyText({ total: 0 }, V.fromSearch(""), { n: 2, cents: 1200 }), "No counted payments yet. 2 crypto transfers arrived and aren't counted yet: see Pending.",
               "only crypto waiting: never 'No payments yet'");
  assert.equal(V.emptyText({ total: 0 }, V.fromSearch(""), { n: 1, cents: 100 }), "No counted payments yet. 1 crypto transfer arrived and isn't counted yet: see Pending.");
  assert.equal(V.STRIPE_OFF, "Card payments are switched off (STRIPE_ENABLED).");
  assert.equal(V.pageLine({ total: 73, page: 2, pages: 2, per: 50 }), "51–73 of 73 · page 2 of 2");
  assert.equal(V.pageLine({ total: 0 }), "");
  // what the filtered rows add up to (next to the page line)
  const l = await PAY.list({ q: "dave" });
  assert.equal(V.sumsLine(l), "$59.99 received · $59.99 kept", "dave's $25 card donation, his $25 crypto one and his $9.99 invoice");
  assert.equal(V.sumsLine({ sums: [] }), "");
  assert.equal(V.sumsLine({ sums: [{ currency: "usd", received: 1000, kept: 900 }, { currency: "eur", received: 500, kept: 500 }] }),
               "$10.00 received · $9.00 kept · EUR 5.00 received · EUR 5.00 kept");
});

test("view functions: the address keeps the filters (?pk &pm &ps &pf &pt &pq &pp); the API and the CSV get the same ones", () => {
  const st = V.fromSearch("?pk=donation&pm=crypto&ps=refunds&pf=2026-11-01&pt=2026-11-30&pq=%40erin&pp=3&zz=1");
  assert.deepEqual(st, { kind: "donation", method: "crypto", status: "refunds", from: "2026-11-01", to: "2026-11-30", q: "@erin", page: 3 });
  assert.equal(V.toSearch(st), "?pk=donation&pm=crypto&ps=refunds&pf=2026-11-01&pt=2026-11-30&pq=%40erin&pp=3");
  assert.equal(V.apiUrl(st), "/api/admin/payments?kind=donation&method=crypto&status=refunds&from=2026-11-01&to=2026-11-30&q=%40erin&page=3");
  assert.equal(V.csvUrl(st), "/api/admin/payments.csv?kind=donation&method=crypto&status=refunds&from=2026-11-01&to=2026-11-30&q=%40erin", "every row the filters pick, not a page");
  const d = V.fromSearch("?pk=bogus&ps=nope&pf=12/01/2026&pp=-4");
  assert.deepEqual(d, { kind: "", method: "", status: "counted", from: "", to: "", q: "", page: 1 });
  // the same days the server takes: a real calendar day from 2000 to 9998 (payments.js options)
  assert.deepEqual([V.fromSearch("?pf=9999-12-31&pt=2026-02-30"), V.fromSearch("?pf=0050-01-01&pt=2026-13-01")].map((s) => [s.from, s.to]), [["", ""], ["", ""]]);
  assert.deepEqual(V.fromSearch("?pf=2024-02-29&pt=9998-12-31"), { ...d, from: "2024-02-29", to: "9998-12-31" });
  for (const v of ["9999-12-31", "0050-01-01", "2026-02-30", "2024-02-29", "2026-12-09", "x"]) {
    assert.equal(V.fromSearch("?pf=" + v).from, PAY.options({ from: v }).from, "the page and the server agree: " + v);
  }
  assert.equal(V.toSearch(d), "");
  assert.equal(V.apiUrl(d), "/api/admin/payments");
  assert.equal(V.filtered(d), false);
  assert.equal(V.addDays("2026-12-09", -29), "2026-11-10");
  // a hand-edited address that isn't valid percent-encoding: that part is skipped, the page still starts
  assert.deepEqual(V.fromSearch("?pq=100%&pk=donation&pp=2%E0%A4%A"), { kind: "donation", method: "", status: "counted", from: "", to: "", q: "", page: 1 });
  // the totals on a later page only when asked (the page has none yet)
  assert.equal(V.apiUrl({ page: 2 }, { totals: true }), "/api/admin/payments?page=2&totals=1");
  assert.equal(V.apiUrl({ page: 1 }, { totals: true }), "/api/admin/payments", "page 1 always has them");
  assert.equal(V.apiUrl({ page: 2 }, { totals: false }), "/api/admin/payments?page=2");
});
