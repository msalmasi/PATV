// Offline tests for the admin area (1.99cv, adminweb.js + views/admin/* + the shell partials):
// every admin page renders inside the shell, the permission gates are exactly the old ones, the old URLs keep
// working, and every control from the old one-page /admin/panel is on its new section page.
//   NODE_PATH=G:/PATV/node_modules node --test test/admin-ui.test.js     (temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adminui-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.SECRET_KEY = "test-secret";
process.env.FEED_DIR = path.join(tmp, "feedfiles");
process.env.MEDIA_DIR = path.join(tmp, "mediafiles");

const express = require("express");
const { runQuery } = require(path.join(repo, "dbUtils"));
const rooms = require(path.join(repo, "rooms"));
const store = require(path.join(repo, "feedstore"));
const terms = require(path.join(repo, "terms"));
const audit = require(path.join(repo, "contentaudit"));

const users = new Map();
let base, server;
const U = {};
async function mkUser(name, cls) {
  const id = "u_" + name;
  await runQuery(`INSERT INTO users (userId, username, displayname, password, class, points_balance, level, created_at, casino_banned, email)
                  VALUES (?, ?, ?, 'x', ?, 0, 0, '2026-01-01 00:00:00', 0, ?)`, [id, name, name, cls, name + "@example.com"]);
  const u = { userId: id, username: name, class: cls };
  users.set(id, u);
  return u;
}

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, discordUsername TEXT, twitchDisplayname TEXT, discordId TEXT, twitchId TEXT,
                  level INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, casino_banned INTEGER DEFAULT 0, email TEXT UNIQUE, xp INTEGER DEFAULT 0,
                  avatar TEXT, emailVerificationToken TEXT, tokenExpires DATETIME, isEmailVerified INTEGER DEFAULT 0)`);
  await runQuery("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT, type TEXT, points INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)");
  U.admin = await mkUser("boss", "Admin");
  U.admin2 = await mkUser("second", "Admin");
  // PO-0b (D-6): the PAT grant / burn are a Pepe owner's - boss holds the owner role on his linked login, second doesn't
  await runQuery("UPDATE users SET camfrogUsername = 'boss_cf' WHERE userId = ?", [U.admin.userId]);
  await require(path.join(repo, "staffroles")).init();
  await runQuery("INSERT INTO pepe_roles (login, role, ts) VALUES ('boss_cf', 'owner', 1)");
  U.staff = await mkUser("helper", "Staff");
  U.pleb = await mkUser("rando", "pleb");
  await rooms.init();
  await store.init();
  await terms.init();
  await audit.init();

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.flash = () => []; next(); });   // connect-flash stand-in
  const addUser = (req, res, next) => { const u = req.get("x-test-user"); req.user = u ? users.get(u) || null : null; next(); };
  app.set("views", path.join(repo, "views"));
  app.set("view engine", "ejs");
  app.use((req, res, next) => { res.locals.ogBase = "http://test"; next(); });
  const isBotToken = (t) => t === "bot";
  require(path.join(repo, "adminweb")).register(app, { addUser });
  require(path.join(repo, "feedweb")).register(app, { addUser, isBotToken });
  require(path.join(repo, "pepecontrol")).register(app, { addUser, isBotToken });
  require(path.join(repo, "pads")).register(app);
  require(path.join(repo, "roomsweb")).register(app, { addUser, isBotToken });
  require(path.join(repo, "mainstage")).register(app, { addUser, isBotToken, noTimers: true });
  require(path.join(repo, "bridge")).register(app, { addUser, isBotToken });
  require(path.join(repo, "payments")).register(app, { addUser });
  server = app.listen(0);
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => { if (server) server.close(); });

const get = (url, who) => fetch(base + url, { redirect: "manual", headers: who ? { "x-test-user": who.userId } : {} });
async function page(url, who) {
  const r = await get(url, who);
  return { status: r.status, location: r.headers.get("location"), html: r.status === 200 ? await r.text() : "" };
}

const SECTIONS = ["/admin", "/admin/users", "/admin/economy", "/admin/games", "/admin/cosmetics", "/admin/bridge", "/admin/pepe", "/admin/system"];

test("gate: /admin and every section are Admin + Staff only (others go to /login, as /admin/panel did)", async () => {
  for (const url of SECTIONS) {
    for (const who of [null, U.pleb]) {
      const r = await page(url, who);
      assert.equal(r.status, 302, url + " for " + (who ? who.username : "anon"));
      assert.equal(r.location, "/login");
    }
    for (const who of [U.staff, U.admin]) {
      const r = await page(url, who);
      assert.equal(r.status, 200, url + " for " + who.username);
      assert.match(r.html, /class="adm-side"/, url + " renders in the shell");
      assert.match(r.html, /\/public\/css\/admin\.css\?v=4/);
      assert.match(r.html, /\/public\/js\/admin-shell\.js\?v=2/);
      assert.match(r.html, /aria-current="page"/, url + " marks its section");
    }
  }
});

test("old URLs: /admin/panel -> /admin (same gate first), aliases, /rooms/admin", async () => {
  let r = await page("/admin/panel", null);
  assert.equal(r.status, 302); assert.equal(r.location, "/login");
  r = await page("/admin/panel", U.pleb);
  assert.equal(r.status, 302); assert.equal(r.location, "/login");
  for (const who of [U.staff, U.admin]) {
    r = await page("/admin/panel", who);
    assert.equal(r.status, 302); assert.equal(r.location, "/admin");
  }
  for (const [from, to] of [["/admin/feed", "/feed/admin"], ["/admin/pads", "/pads/admin"], ["/admin/stage", "/stage/admin"], ["/admin/shop", "/shop/admin"], ["/rooms/admin", "/pads/admin"]]) {
    r = await page(from, U.admin);
    assert.ok(r.status === 301 || r.status === 302, from);
    assert.equal(r.location, to, from);
  }
  // the old one-page anchors are forwarded by the Overview
  r = await page("/admin", U.admin);
  for (const a of ["#welcome-admin", "#stale-admin"]) assert.ok(r.html.includes("'" + a + "': '/admin/users" + a + "'"), a);
});

test("feed / pads / stage admin keep their own gates and render inside the shell", async () => {
  let r = await page("/feed/admin", U.pleb);
  assert.equal(r.status, 403, "feed admin: non-staff still get 403");
  r = await page("/feed/admin", null);
  assert.equal(r.status, 403);
  for (const url of ["/pads/admin", "/stage/admin"]) {
    for (const who of [null, U.pleb]) { r = await page(url, who); assert.equal(r.status, 302, url); assert.equal(r.location, "/login"); }
  }
  for (const who of [U.staff, U.admin]) {
    r = await page("/feed/admin", who);
    assert.equal(r.status, 200);
    assert.match(r.html, /class="adm-side"/);
    for (const id of ["urgent", "users", "bans", "settings", "faCfg", "faBan"]) assert.ok(r.html.includes('id="' + id + '"'), "feed admin #" + id);
    assert.equal(r.html.includes('id="dms"'), who === U.admin, "reported DMs: admins only, as before");
    assert.equal(r.html.includes('id="audit"'), who === U.admin, "access log: admins only, as before");
    assert.equal(r.html.includes('href="#dms"'), who === U.admin, "the nav doesn't offer admin-only anchors to staff");
    r = await page("/pads/admin", who);
    assert.equal(r.status, 200);
    for (const id of ["front", "owners", "royalties", "frontForm", "fcForm", "addForm", "royForm"]) assert.ok(r.html.includes('id="' + id + '"'), "pads admin #" + id);
    r = await page("/stage/admin", who);
    assert.equal(r.status, 200);
    for (const id of ["open", "settings", "bans", "log", "events", "cutAll", "cfg", "banForm", "saState"]) assert.ok(r.html.includes('id="' + id + '"'), "stage admin #" + id);
  }
});

test("overview: tiles by role - admin-only data never reaches Staff", async () => {
  const a = await page("/admin", U.admin);
  for (const id of ["tilePepe", "tileReserve", "tileLoans", "tileReports", "tileStage", "tileStale", "alerts"]) assert.ok(a.html.includes('id="' + id + '"'), "admin sees " + id);
  const s = await page("/admin", U.staff);
  for (const id of ["tileReports", "tileStage", "alerts"]) assert.ok(s.html.includes('id="' + id + '"'), "staff sees " + id);
  for (const id of ["tilePepe", "tileReserve", "tileLoans", "tileStale"]) assert.ok(!s.html.includes('id="' + id + '"'), "staff doesn't see " + id);
  // the Pepe control panel (needs a fresh Admin class from the DB + the CSRF helper)
  assert.match((await page("/admin/pepe", U.admin)).html, /id="pepeCtl"/);
  assert.doesNotMatch((await page("/admin/pepe", U.staff)).html, /id="pepeCtl"/);
  assert.match((await page("/admin/bridge", U.admin)).html, /id="cmdRows"/);
  assert.doesNotMatch((await page("/admin/bridge", U.staff)).html, /id="cmdRows"/);
  // CL2: the chat archive card (chatlog.admin: admins, privacy-locked)
  assert.match((await page("/admin/bridge", U.admin)).html, /id="clSwitches"/);
  assert.doesNotMatch((await page("/admin/bridge", U.staff)).html, /id="clSwitches"/);
  // wave 2 WP-5: the Evidence clips card (chatlog.see_through: admins only - never staff); review fix WP5-ACC-1: its export form only
  // while evidence clips can be made (evidence.effective()) - dark by default, the card says the export is off
  const evAdm = (await page("/admin/bridge", U.admin)).html;
  assert.match(evAdm, /id="evidence"[\s\S]*id="exOff"/, "dark: the card, with the export off");
  assert.doesNotMatch(evAdm, /id="exForm"/, "dark: no export form");
  const EVM = require(path.join(repo, "evidence"));
  const keepEff = EVM.effective;
  EVM.effective = () => true;
  try {
    assert.match((await page("/admin/bridge", U.admin)).html, /id="evidence"[\s\S]*id="exForm"/, "on: the export form");
    assert.doesNotMatch((await page("/admin/bridge", U.staff)).html, /id="evRows"|id="exForm"/);
  } finally { EVM.effective = keepEff; }
  assert.doesNotMatch((await page("/admin/bridge", U.staff)).html, /id="evRows"|id="exForm"/);
  // CL7: deletion by tier (the retention purge's report) is on that card
  assert.match((await page("/admin/bridge", U.admin)).html, /id="clPurgeRows"[\s\S]*\/api\/admin\/chatlog\/purge/);
  assert.doesNotMatch((await page("/admin/bridge", U.staff)).html, /id="clPurgeRows"/);
  // mic retention (micrec.js): the Mic recordings card - its switch for admins (chatlog.admin) only
  assert.match((await page("/admin/bridge", U.admin)).html, /id="mrSwitch"[\s\S]*\/api\/admin\/micrec\/switch/);
  assert.doesNotMatch((await page("/admin/bridge", U.staff)).html, /id="mrSwitch"/);
  // pttlimits (the owner 2026-11-08): the Push-to-talk clips card - its current values and form for site admins (pads.config), staff
  // see the card without the form; the help line says what it covers
  const ptA = (await page("/admin/bridge", U.admin)).html, ptS = (await page("/admin/bridge", U.staff)).html;
  assert.match(ptA, /id="pttlimits"[\s\S]*id="ptForm"[\s\S]*\/api\/admin\/pttlimits/, "admins: the card, its form and its API");
  assert.match(ptA, /applies to everyone's 🎙 push-to-talk clips into Camfrog rooms/);
  // (relaymic: + the release tail, 0-1000 ms, 400 by default)
  for (const [name, value, lo, hi] of [["gap_s", 30, 0, 600], ["burst", 3, 1, 30], ["max_secs", 30, 3, 120], ["tail_ms", 400, 0, 1000]]) {
    const m = ptA.match(new RegExp('<input[^>]*name="' + name + '"[^>]*>'));
    assert.ok(m, "the " + name + " field");
    assert.match(m[0], new RegExp('value="' + value + '"'), name + " shows its current value");
    assert.match(m[0], new RegExp('min="' + lo + '"'), name + " min");
    assert.match(m[0], new RegExp('max="' + hi + '"'), name + " max");
  }
  // relaymic: the tail on iPhone / iPad is a switch, off by default (the release stays inside the gesture there until tested)
  const ios = ptA.match(/<input[^>]*name="tail_ios"[^>]*>/);
  assert.ok(ios && /type="checkbox"/.test(ios[0]) && !/checked/.test(ios[0]), "the iOS tail switch, off: " + (ios && ios[0]));
  assert.match(ptA, /id="ptNow"[^>]*>[^<]*release tail 400 ms \(not on iPhone \/ iPad\)/, "the Now line says the tail");
  // pttlimits review fix 1: whether Pepe follows them - an older Pepe charges a clip over his own 30 s, so the card says the site keeps
  // clips to 30 s until he says he follows each job's limits (no Pepe in this test: not yet)
  assert.match(ptA, /id="ptPepe"[^>]*>[^<]*Pepe hasn't said he follows these yet[^<]*at most 30 s/, "admins: Pepe's part, not yet");
  assert.match(ptS, /id="pttlimits"/, "staff: the card");
  assert.doesNotMatch(ptS, /id="ptForm"/, "...without the form");
  // CL6: chat takedowns (chatlog.read_all: Staff and up) - the per-login tool, holds, the staff audit; the reported chat lines queue
  for (const who of [U.staff, U.admin]) {
    const b = (await page("/admin/bridge", who)).html;
    for (const id of ["takedowns", "tdWho", "tdRoom", "tdHolds", "tdViews"]) assert.ok(b.includes('id="' + id + '"'), "takedowns #" + id);
    const f = await page("/feed/admin", who);
    assert.equal(f.status, 200);
    assert.ok(f.html.includes('id="chatlines"'), "the reported chat lines queue");
    assert.ok(f.html.includes("/public/js/chatlog-reports.js"));
  }
});

test("control inventory: every control of the old /admin/panel is on its section page, same endpoints", async () => {
  const where = {
    "/admin/users": ["classEditForm", "userClassUsername", "userClass", "classEditStatus", "classListForm", "classAction", "className", "classListStatus", "classList",
                     "xpTransferForm", "xpUsername", "xpAmount", "xpStatus", "welcome-admin", "welcome-config", "welcome-stats", "welcome-recent",
                     "stale-admin", "stale-dates", "stale-counts", "stale-vias"],
    "/admin/economy": ["pointsTransferForm", "pointsUsername", "pointsAmount", "transferStatus", "redemption-codes", "code", "points", "uses_allowed", "expiration_date",
                       "codeStatus", "redemptionCodesList",
                       "twitchcp", "tcpForm", "tcpRows", "tcpCap", "tcpDaily", "tcpSeen"],     // 1.99afh: the Twitch channel-point allowlist (twitchcp.js)
    "/admin/games": ["casino-roulette", "casinoRlT", "rlForm", "rlStatus", "manualSpinForm", "spinUsername", "spin", "spinStatus", "jackpotForm", "jackpotAmount", "jackpotStatus",
                     "pvp", "pvpForm", "pvpQuiet", "pvpMax", "pvpWin",     // 1.99yc: the duel / brawl knobs (pvpcfg.js)
                     "pvpStake", "pvpDays", "pvpLevel", "pvpSheet", "pvpGap"],     // 1.99aco: the win-streak anti-farming knobs
    "/admin/cosmetics": ["badges", "name", "description", "points", "icon", "requirement", "badgeStatus", "badgesList"],
  };
  for (const [url, ids] of Object.entries(where)) {
    const h = (await page(url, U.admin)).html;
    for (const id of ids) assert.ok(h.includes('id="' + id + '"'), url + " has #" + id);
  }
  // the welcome bonus form keeps every setting the API takes
  const users = (await page("/admin/users", U.admin)).html;
  for (const n of ["enabled", "amount", "min_level", "min_days", "min_age_hours", "ip_max", "ip_window_days", "expire_days", "connect_amount"]) assert.ok(users.includes('name="' + n + '"'), "welcome " + n);
  // the form actions the script rewrites, and every endpoint the old inline scripts called
  assert.ok(users.includes('action="/api/u/username/class/update"'));
  assert.ok((await page("/admin/economy", U.admin)).html.includes('action="/api/admin/transfer/username"'));
  // PO-0b: an Admin who isn't a Pepe owner gets the note instead of the grant form
  const notOwner = (await page("/admin/economy", U.admin2)).html;
  assert.ok(!notOwner.includes('id="pointsTransferForm"') && notOwner.includes("Pepe owners only"), "the grant form is an owner's");
  const js = fs.readFileSync(path.join(repo, "public/js/admin-panel.js"), "utf8");
  for (const ep of ["/api/admin/welcome", "/api/admin/welcome/config", "/api/admin/welcome/pay", "/api/admin/stale", "/api/classes", "/api/classes/edit", "/api/admin/update-level",
                    "/api/admin/redemption-codes", "/api/badges", "/api/g/wheel/spin", "/api/g/wheel/jackpot"]) assert.ok(js.includes("'" + ep), "admin-panel.js calls " + ep);
  assert.ok(js.includes("set_level") && js.includes("body.confirm = true") && js.includes("uses_allowed") && js.includes("new FormData(badges)"), "same request bodies");
  assert.ok(!fs.existsSync(path.join(repo, "views/adminPanel.ejs")), "the old one-page view is gone (its route redirects)");
});

test("overview data: alerts, countdown, no crash on an empty database", async () => {
  const A = require(path.join(repo, "adminweb"));
  const o = await A.overview(U.admin);
  assert.equal(o.isAdmin, true);
  assert.ok(Array.isArray(o.alerts));
  assert.ok(o.alerts.some((a) => /Reserve balance never synced/.test(a.text)), "an unsynced Reserve is flagged");
  const s = await A.overview(U.staff);
  assert.equal(s.pepe, null); assert.equal(s.reserve, null); assert.equal(s.loans, null); assert.equal(s.stale, null);
  const d = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  assert.ok([3, 4].includes(A.daysUntil(d)));
  assert.equal(A.daysUntil("nonsense"), null);
});

test("1.99ada: /admin/economy's 💸 payout recipe card - Admins see it after Activity -> pad vaults; the form is live only for a Pepe owner", async () => {
  const SR = require(path.join(repo, "staffroles"));
  await SR.init();
  let h = (await page("/admin/economy", U.admin2)).html;
  assert.match(h, /id="recipe-cfg"/);
  assert.ok(h.indexOf('id="activitypads"') < h.indexOf('id="recipe-cfg"') && h.indexOf('id="recipe-cfg"') < h.indexOf('id="pools"'), "right after the Activity -> pad vaults card");
  assert.match(h, /id="rcfgNotOwner"/, "an Admin with no Pepe owner role: read-only");
  assert.match(h, /id="rcfgSave" disabled/);
  assert.match(h, /data-csrf="[^"]+"/, "the step-up's CSRF token");
  await runQuery("UPDATE users SET camfrogUsername = 'BossFrog' WHERE userId = ?", [U.admin2.userId]);
  await runQuery("INSERT INTO pepe_roles (login, role, ts) VALUES ('bossfrog', 'owner', 1)");
  try {
    h = (await page("/admin/economy", U.admin2)).html;
    assert.doesNotMatch(h, /id="rcfgNotOwner"/);
    assert.match(h, /id="rcfgSave">/, "a Pepe owner gets the live form");
    assert.match(h, /data-edit="1"/);
  } finally {
    await runQuery("DELETE FROM pepe_roles WHERE login = 'bossfrog'");
    await runQuery("UPDATE users SET camfrogUsername = NULL WHERE userId = ?", [U.admin2.userId]);
  }
  h = (await page("/admin/economy", U.staff)).html;
  assert.match(h, /id="recipe-cfg"/);
  assert.doesNotMatch(h, /id="rcfgForm"/, "Staff: no form (econ.telemetry_policy is Admins')");
});

test("1.99app econ flows: /admin/economy points Admins at /admin/economy/flows (the #reserve card, the nav sub-link, #elsewhere); Staff get none of it", async () => {
  let h = (await page("/admin/economy", U.admin)).html;
  assert.match(h, /id="flowsPointer"><span aria-hidden="true">📊<\/span> <a href="\/admin\/economy\/flows">Daily PAT flows ›<\/a>/);
  assert.ok(h.indexOf('id="reserve"') < h.indexOf('id="flowsPointer"') && h.indexOf('id="flowsPointer"') < h.indexOf('id="donations"'), "in the Reserve card");
  assert.match(h, /href="\/admin\/economy\/flows">Flows \(daily\)</, "the nav sub-link");
  assert.match(h, /<li><b>Vault flows<\/b> - his table of each vault's share of all Reserve outflows\. Every vault's flows, per New York day, are also on the website: <a href="\/admin\/economy\/flows">/);
  h = (await page("/admin/economy", U.staff)).html;
  assert.doesNotMatch(h, /\/admin\/economy\/flows/, "Staff (no econ.telemetry_policy): no link to a page that says Admins only");
  assert.match(h, /<li><b>Vault flows<\/b> - his table of each vault's share of all Reserve outflows\.<\/li>/);
});

test("the nav marks a sub-link to the page drawn (navPage) as the current page, its section as the current section", async () => {
  const ejs = require("ejs");
  const nav = (locals) => ejs.renderFile(path.join(repo, "views", "partials", "admin-nav.ejs"), Object.assign({ can: () => true }, locals));
  const count = (s, re) => (String(s).match(re) || []).length;
  // /admin/economy/flows and /admin/casino/owed: their sub-link (sidebar and sub-bar), nothing else
  for (const [section, here, label] of [["economy", "/admin/economy/flows", "Flows (daily)"], ["games", "/admin/casino/owed", "Owed casino PAT"]]) {
    const h = await nav({ section, navPage: here });
    assert.equal(h.split(`href="${here}" aria-current="page">${label}<`).length - 1, 2, here);
    assert.equal(count(h, /aria-current="page"/g), 2, here + ": only that sub-link");
    assert.equal(count(h, /aria-current="true"/g), 1, here + ": its section");
  }
  // a page drawn under a section with no sub-link of its own (the tournament manager): its section only, as before
  let h = await nav({ section: "games", navPage: "/admin/casino/mtt" });
  assert.equal(count(h, /aria-current=/g), 1);
  assert.match(h, /href="\/admin\/games" aria-current="true">/);
  // a section's own page: the section link is the page; no sub-link is
  h = await nav({ section: "economy" });
  assert.equal(count(h, /aria-current="page"/g), 1);
  assert.match(h, /<a href="\/admin\/economy" aria-current="page">/);
  assert.match(h, /href="\/admin\/economy\/flows">Flows \(daily\)</);
  // the look: the same as the sub-link of the card you're reading (admin-shell.js's .on), on the sub-bar the hover's
  const css = fs.readFileSync(path.join(repo, "public", "css", "admin.css"), "utf8");
  assert.match(css, /\.adm-sub a\.on, \.adm-sub a\[aria-current="page"\] \{ box-shadow: inset 2px 0 0 var\(--ds-green\); \}/);
  assert.match(css, /\.adm-subbar a:hover, \.adm-subbar a\[aria-current="page"\] \{ border-color: var\(--ds-green\)/);
});

test("/admin/payments (Donations & purchases): the admin area's gate, then payments.view - Admins only; Economy and the nav point at it for Admins only", async () => {
  for (const who of [null, U.pleb]) {
    const r = await page("/admin/payments", who);
    assert.equal(r.status, 302, "payments for " + (who ? who.username : "anon"));
    assert.equal(r.location, "/login");
  }
  let r = await page("/admin/payments", U.staff);
  assert.equal(r.status, 200);
  assert.match(r.html, /Admins only\./);
  assert.ok(!r.html.includes("admin-payments.js") && !r.html.includes('id="pmRows"'), "Staff: no script, no data");
  assert.ok(!r.html.includes('href="/admin/payments"'), "Staff: no nav entry");
  for (const who of [U.admin, U.admin2]) {
    r = await page("/admin/payments", who);
    assert.equal(r.status, 200);
    assert.match(r.html, /class="adm-side"/);
    assert.match(r.html, /<a href="\/admin\/payments" aria-current="page">/);
    assert.match(r.html, /<script src="\/public\/js\/admin-payments\.js\?v=2" defer><\/script>/);
  }
  // the nav entry comes right after Economy, for Admins only; the other pages point at it
  let h = (await page("/admin/economy", U.admin)).html;
  assert.ok(h.indexOf('href="/admin/economy"') < h.indexOf('href="/admin/payments"'), "after Economy");
  assert.match(h, /<a href="\/admin\/payments"><span class="ic" aria-hidden="true">💵<\/span><span class="lb">Donations &amp; purchases<\/span><\/a>/);
  assert.match(h, /id="paymentsPointer"><span aria-hidden="true">💵<\/span> <a href="\/admin\/payments">Donations &amp; purchases ›<\/a>/);
  assert.ok(h.indexOf('id="donations"') < h.indexOf('id="paymentsPointer"'), "in the Donations card");
  assert.match(h, /is on the website: <a href="\/admin\/payments">Donations &amp; purchases<\/a>\./, "and in #elsewhere");
  h = (await page("/admin/economy", U.staff)).html;
  assert.doesNotMatch(h, /\/admin\/payments/, "Staff (no payments.view): no link to a page that says Admins only");
});

test("the nav: the Donations & purchases entry and its anchors; hidden without payments.view", async () => {
  const ejs = require("ejs");
  const nav = (locals) => ejs.renderFile(path.join(repo, "views", "partials", "admin-nav.ejs"), Object.assign({ can: () => true }, locals));
  const count = (s, re) => (String(s).match(re) || []).length;
  let h = await nav({ section: "payments" });
  assert.equal(count(h, /aria-current="page"/g), 1);
  assert.match(h, /<a href="\/admin\/payments" aria-current="page"><span class="ic" aria-hidden="true">💵<\/span><span class="lb">Donations &amp; purchases<\/span><\/a>/);
  for (const [href, label] of [["#totals", "Totals"], ["#list", "All payments"], ["#attention", "Needs a look"], ["#alerts", "Alerts"]]) {
    assert.equal(count(h, new RegExp(`href="${href}">${label}<`, "g")), 2, href);
  }
  h = await nav({ section: "economy", can: (k) => k !== "payments.view" });
  assert.ok(!h.includes("/admin/payments"));
  h = await nav({ section: "economy" });
  const keys = [...h.matchAll(/<li class="[^"]*">\s*<a href="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(keys[keys.indexOf("/admin/economy") + 1], "/admin/payments", "right after Economy");
});
