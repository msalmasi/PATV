// 1.99apt - the OWED BOOK on the owner's tool (casino/owedbook.js, casino/owed.js install, casino/owedweb.js; the casino-owed-admin.test.js
// harness: an express app with the real routes, a Pepe owner + the password step-up, a temp DB):
//   * /api/casino/admin/owed lists the book's items of all three games (a Sit & Go refund in its escrow hold, a tournament's guaranteed
//     share in the incentive budget, a roulette payout in the book) beside a blackjack table's T.owed item - never an account id; the
//     /admin/games badge counts them; a tournament id passes the routes' table check
//   * 1.99aoj's rules on a book item: retry = casino admins; redirect / write-off = a Pepe owner + the step-up, a reason, the recipient
//     named exactly, never archived, a banned one only with locked_ok; idempotent per idem; E_CHANGED; E_LANDED; one audit row per action
//   * exactly once: a retry and a redirect raced under the mutex - one lands; a redirect after the book's own retry paid it - E_LANDED
//   * PAT conserved through owe -> paid / redirected / written off for each holder (escrow, book, budget)
//   NODE_PATH=G:/PATV/node_modules node --test test/casino-owedstall-book.test.js      (uses a temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "casino-owedstall-book-"));
process.chdir(tmp);
delete process.env.STAGING;
delete process.env.PEPE_CONTROL_SECRET;
process.env.SECRET_KEY = "test-secret";
const express = require("express");
const bcrypt = require("bcrypt");
const { runQuery, getQuery, tx } = require(path.join(repo, "dbUtils"));
const E = require(path.join(repo, "casino", "bjengine"));
const svc = require(path.join(repo, "casino", "service"));
const SUP = require(path.join(repo, "supply"));
const ESC = require(path.join(repo, "escrow", "ledger"));
const MONEY = require(path.join(repo, "casino", "money"));
const BUD = require(path.join(repo, "casino", "mttbudget"));
const CFG = require(path.join(repo, "policy", "config"));
require(path.join(repo, "casino", "veil"))._hooks.kind = async () => null;
require(path.join(repo, "casino", "rewards")).hooks.updateLevel = async () => {};
const funding = require(path.join(repo, "funding"));
const alerts = [];
require(path.join(repo, "opsalerts")).alert = async (a) => { alerts.push(a); return { ok: true }; };
const OB = () => require(path.join(repo, "casino", "owedbook"));      // (lazily: each test drives the routes first)

let NOW = Date.UTC(2026, 11, 10, 15, 0, 0);                             // after H2b (a guaranteed share can be paid)
svc.S.hooks.now = () => NOW;
let k = 0;
const ID = { ann: "p-ann-01", bob: "p-bob-02", cat: "p-cat-03", dan: "p-dan-04", eve: "p-eve-05", frank: "p-frank-06", own: "p-own-09", adm: "p-adm-08" };
const mk = (uid, name) => ({ uid, name, username: name.toLowerCase(), camfrog: null, via: "web", iph: null, admin: false });
const bob = mk(ID.bob, "Bob"), eve = mk(ID.eve, "Eve");
const A = (who, verb, args, opts) => { svc.S.rate.clear(); return svc.act(who, verb, args || [], opts || {}, "ob-" + ++k); };
const ok = (r) => { assert.ok(r && r.ok, r && (r.reply || r.error || JSON.stringify(r))); return r; };
const bal = async (uid) => ((await getQuery("SELECT points_balance AS b FROM users WHERE userId = ?", [uid]))[0] || {}).b;
const house = async () => (await getQuery("SELECT COALESCE(SUM(amount),0) AS t FROM jackpot_rakes"))[0].t;
const wallets = async () => (await getQuery("SELECT COALESCE(SUM(points_balance),0) AS t FROM users"))[0].t;
const escrow = async () => ((await getQuery("SELECT COALESCE(SUM(amount),0) AS t FROM escrow_holds WHERE state = 'held'").catch(() => [{ t: 0 }]))[0] || { t: 0 }).t;
const incentives = async () => { try { return (await getQuery("SELECT COALESCE(SUM(balance),0) AS t FROM pools WHERE key = 'incentives'"))[0].t; } catch (e) { return 0; } };
const keys = async (key) => (await getQuery("SELECT points FROM transactions WHERE transactionId = ?", [key])).map((r) => r.points);
const audits = async () => (await getQuery("SELECT * FROM admin_audit WHERE action = 'casino_owed' ORDER BY id")).map((r) => Object.assign(r, { detail: JSON.parse(r.detail) }));
const away = new Map();
async function gone(uid) { away.set(uid, (await bal(uid)) || 0); await runQuery("DELETE FROM users WHERE userId = ?", [uid]); }
async function back(uid, name) {
  await runQuery("INSERT INTO users (userId, username, displayname, password, points_balance) VALUES (?, ?, ?, 'x', ?)", [uid, name.toLowerCase(), name, away.get(uid) || 0]);
  away.delete(uid);
}
/** every PAT there is: wallets (+ set aside), the House, the casino tables (+ the owed book), escrow holds, the incentive pool */
const total = async () => (await wallets()) + Array.from(away.values()).reduce((s, v) => s + v, 0) + (await house()) + (await SUP.casinoHeld()) + (await escrow()) + (await incentives());
const capture = async (fn) => {
  const errs = [], ce = console.error, cw = console.warn;
  console.error = (...a) => errs.push(a.join(" "));
  console.warn = (...a) => errs.push(a.join(" "));
  try { await fn(); } finally { console.error = ce; console.warn = cw; }
  return errs;
};
/** the budget service stub (casino-mtt-budget.test.js's): one keyed spend - incentives down, wallets up */
const stub = {
  calls: [], throwNext: null,
  async spendInTx(b) {
    this.calls.push(JSON.parse(JSON.stringify(b)));
    if (this.throwNext) { const e = this.throwNext; this.throwNext = null; throw e; }
    const done = await getQuery("SELECT result FROM stub_spends WHERE key = ?", [b.key]);
    if (done.length) return JSON.parse(done[0].result);
    const total2 = b.legs.reduce((s, l) => s + l.amount, 0);
    await runQuery("UPDATE pools SET balance = balance - ? WHERE key = 'incentives'", [total2]);
    for (const l of b.legs) await require(path.join(repo, "ledger")).post(l.userId, l.amount, l.reason, { resolveMerged: true });
    await runQuery("INSERT INTO stub_spends (key, amount, result) VALUES (?, ?, ?)", [b.key, total2, JSON.stringify({ ok: true })]);
    return { ok: true };
  },
  async remaining() { return 10000000; },
  async weekOf(at) { return BUD.weekFallback(at); },
};
BUD._hooks.budget = stub;

const SNG_T = "a1b2c3d4e5", WHEEL = "c0ffee0001", MTT_M = "m0a1b2c3d4";
const TWO = ["Ts", "Js", "9h", "Qd", "Kd", "7d", "Kc"];   // two players both win 1000 on 1000 (casino-owed-admin's round 1)
async function fresh() {
  svc.stop();
  svc.S.hooks.shoe = null;
  svc.S.rate.clear();
  for (const t of ["casino_tables", "casino_events", "casino_rounds", "casino_actions", "transactions", "reserve_claims", "casino_settings", "admin_audit",
                   "feed_bans", "account_deletions", "escrow_holds", "escrow_moves", "casino_owed", "stub_spends", "casino_mtt_entries"]) {
    await runQuery(`DELETE FROM ${t}`).catch(() => {});
  }
  await runQuery("DELETE FROM users");
  const pw = await bcrypt.hash("pw-right", 4);
  for (const [id, name, cls, cf] of [[ID.ann, "Ann", "pleb", null], [ID.bob, "Bob", "pleb", null], [ID.cat, "Cat", "pleb", null], [ID.dan, "Dan", "pleb", null],
                                     [ID.eve, "Eve", "pleb", null], [ID.frank, "Frank", "pleb", null], [ID.own, "Owner", "Admin", "own_cf"], [ID.adm, "Adminy", "Admin", "adm_cf"]]) {
    await runQuery("INSERT INTO users (userId, username, displayname, password, class, camfrogUsername, points_balance) VALUES (?, ?, ?, ?, ?, ?, 100000)",
                   [id, name.toLowerCase(), name, pw, cls, cf]);
  }
  away.clear();
  alerts.length = 0;
  stub.calls = [];
  require(path.join(repo, "siteban")).forget();
  await runQuery("DELETE FROM jackpot_rakes");
  await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, amount) VALUES ('seed', 'seed', 10000000)");
  await runQuery("INSERT OR REPLACE INTO pools (key, label, balance) VALUES ('incentives', 'x', 50000000)");
  funding.sync({});
  NOW += 3600e3;
  await svc.boot({ tick: false });
  for (const [kk, v] of [["bj_enabled", "1"], ["hm_enabled", "1"]]) await svc.setSetting(kk, v, "test");
}

// ── the web routes (casino/owedweb.js + the step-up nonce) ──
let base, server;
async function call(p, who, body, extra) {
  const headers = Object.assign({ "content-type": "application/json", "x-test-user": who || "", "X-Requested-With": "fetch", origin: base }, extra || {});
  const r = await fetch(base + p, body === undefined ? { redirect: "manual", headers } : { method: "POST", redirect: "manual", headers, body: JSON.stringify(body) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (e) { j = null; }
  return { status: r.status, body: j, text };
}
const list = async (who) => (await call("/api/casino/admin/owed", who || ID.adm)).body;
const nonce = async (who) => (await call("/api/admin/stepup/nonce", who, { for: "casino_owed" })).body.nonce;
let ik = 0;
const idem = () => "owedbook-" + ++ik;
async function ownerAct(op, it, fields, who) {
  const n = await nonce(who || ID.own);
  return call("/api/casino/admin/owed/" + op, who || ID.own, Object.assign({ table: it.table, item: it.id, amount: it.amount, idem: idem(), nonce: n, password: "pw-right" }, fields || {}));
}
const retry = (it, who, i) => call("/api/casino/admin/owed/retry", who === undefined ? ID.adm : who, { table: it.table, item: it.id, amount: it.amount, idem: i || idem() });

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, casino_banned INTEGER DEFAULT 0, level INTEGER DEFAULT 0, avatar TEXT, archived_at INTEGER,
                  created_at TEXT)`);
  await runQuery(`CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL,
                  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await runQuery("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)");
  await runQuery("CREATE TABLE user_roles (userId TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (userId, role))");
  await runQuery("CREATE TABLE welcome_bonus (userId TEXT PRIMARY KEY, dup_of TEXT)");
  await runQuery("CREATE TABLE badges (badgeId TEXT PRIMARY KEY, name TEXT, description TEXT, icon TEXT, points INTEGER, requirement TEXT, pat INTEGER DEFAULT 0)");
  await runQuery("CREATE TABLE classes (classId TEXT PRIMARY KEY, class TEXT)");
  await runQuery("CREATE TABLE feed_bans (user_id TEXT NOT NULL, room_id TEXT NOT NULL DEFAULT '', username TEXT, reason TEXT, by TEXT, at INTEGER, until INTEGER, PRIMARY KEY (user_id, room_id))");
  await runQuery("CREATE TABLE account_deletions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, state TEXT NOT NULL, requested_at INTEGER NOT NULL, execute_at INTEGER NOT NULL, requested_by TEXT)");
  await runQuery("CREATE TABLE stub_spends (key TEXT PRIMARY KEY, amount INTEGER, result TEXT)");
  await funding.init();
  await ESC.init();
  await require(path.join(repo, "pools")).init();
  await CFG.init();
  await runQuery("INSERT INTO policy_ownership (feature, owner, paused) VALUES ('budget', 'site', 0) ON CONFLICT(feature) DO UPDATE SET owner = 'site', paused = 0");
  CFG.forget();
  const SR = require(path.join(repo, "staffroles"));
  await SR.init();
  await runQuery("INSERT INTO pepe_roles (login, role, ts) VALUES ('own_cf', 'owner', 1), ('adm_cf', 'admin', 1)");
  await require(path.join(repo, "pepecontrol")).init();
  await require(path.join(repo, "adminaudit")).init();
  const app = express();
  app.use(express.json());
  app.set("views", path.join(repo, "views"));
  app.set("view engine", "ejs");
  app.use((req, res, next) => { req.flash = () => []; res.locals.ogBase = "http://test"; next(); });
  const addUser = async (req, res, next) => {
    const u = req.get("x-test-user");
    req.user = u ? (await getQuery("SELECT userId, username, class FROM users WHERE userId = ?", [u]))[0] || null : null;
    next();
  };
  require(path.join(repo, "casino", "owedweb")).register(app, { addUser });
  app.post("/api/admin/stepup/nonce", addUser, (req, res) => require(path.join(repo, "stepup")).nonceRoute(req, res));
  require(path.join(repo, "adminweb")).register(app, { addUser });
  server = app.listen(0);
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => { svc.stop(); if (server) server.close(); });

/** the four kinds of owed item, each made the way its game makes it: Eve's blackjack payout (a table's T.owed), Ann's Sit & Go entry
 *  refund (her entry hold, left held), Cat's roulette payout (the book), Dan's tournament guaranteed share (the budget, not spent) */
async function four() {
  // (first the routes: they take a tournament's id - before 1.99apt a body naming one was "Bad request" - then the book, lazily)
  const probe = await call("/api/casino/admin/owed/retry", ID.adm, { table: MTT_M, item: "0123456789abcdef", amount: 5, idem: idem() });
  assert.equal(probe.status, 409, "a tournament's id passes the table check: " + probe.text);
  const t = ok(await A(bob, "start", [], { room: null })).table;
  svc.S.hooks.shoe = (T) => (Object.keys(T.eng.bets).length >= 2 ? TWO : TWO.slice(0, 5)).concat(E.makeShoe(6));
  ok(await A(bob, "bet", ["1000"], { table: t }));
  ok(await A(eve, "bet", ["1000"], { table: t }));
  ok(await A(bob, "deal", [], { table: t }));
  await gone(ID.eve);
  await capture(async () => { ok(await A(bob, "stand", [], { table: t })); ok(await A(eve, "stand", [], { table: t })); });
  let hid = null;
  await tx(async () => {
    const h = await ESC.holdInTx({ key: `tny:${SNG_T}:${ID.ann}:enter:1`, account: await ESC.accountFor({ userId: ID.ann }), amount: 1100, ref: `TNY-${SNG_T}`,
                                   reason: "sit & go entry", cp: "sit & go a1b2c3", via: "site", casino: true });
    hid = h.hid;
  });
  await gone(ID.ann);
  await tx(async () => {
    await OB().oweInTx({ key: `tny:${SNG_T}:${ID.ann}:refund:1`, game: "sng", holder: SNG_T, kind: "refund", what: "entry refund (called off)", uid: ID.ann, amount: 1100,
                         held: "escrow", hid, type: "sit & go refund", meta: { cp: "sit & go a1b2c3" } }, NOW);
    // (a roulette line's 2,000: the stake left Cat's wallet, its payout is owed - the PAT moves from the wallet into the book)
    await MONEY.charge(`crl:${WHEEL}:s4:${ID.cat}:b1`, ID.cat, 2000, "roulette bet");
    await OB().oweInTx({ key: `crl:${WHEEL}:s4:${ID.cat}:pay`, game: "roulette", holder: WHEEL, kind: "payout", what: "spin 4 payout", uid: ID.cat, amount: 2000,
                         held: "book", spin: `crl:${WHEEL}:s4`, type: "roulette payout" }, NOW);
  });
  await gone(ID.cat);
  await gone(ID.dan);
  await tx(() => OB().oweInTx({ key: `tny:${MTT_M}:overlay:${ID.dan}:1`, game: "mtt", holder: MTT_M, kind: "overlay", what: "tournament #7 · 1st place guaranteed share",
                                uid: ID.dan, amount: 5000, held: "budget", grp: "roomgames", type: "tournament guarantee", meta: { no: 7, gen: 1 } }, NOW));
  const items = (await list()).items;
  const by = (g) => items.find((x) => x.game === g);
  return { t, bj: by("bj"), sng: by("sng"), rl: by("roulette"), mtt: by("mtt"), hid, items };
}

test("1: the list - the book's items of all three games beside a blackjack table's; no account id anywhere; the badge counts them; a tournament id passes the routes' table check", async () => {
  await fresh();
  // (the routes take a tournament's id: before 1.99apt a body naming one was "Bad request")
  const probe = await call("/api/casino/admin/owed/retry", ID.adm, { table: MTT_M, item: "0123456789abcdef", amount: 5, idem: idem() });
  assert.equal(probe.status, 409, probe.text);
  assert.equal(probe.body.code, "E_GONE");
  const t0 = await total();
  const o = await four();
  const r = await call("/api/casino/admin/owed", ID.adm);
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 4, JSON.stringify(r.body.items));
  assert.deepEqual(r.body.items.map((x) => x.game).sort(), ["bj", "mtt", "roulette", "sng"]);
  assert.deepEqual([o.sng.table, o.sng.url, o.sng.kind, o.sng.what, o.sng.amount, o.sng.writeoff_to, o.sng.source],
                   [SNG_T, `/casino/holdem/t/${SNG_T}`, "refund", "entry refund (called off)", 1100, "house", "book"]);
  assert.deepEqual([o.rl.table, o.rl.url, o.rl.what, o.rl.amount, o.rl.writeoff_to], [WHEEL, `/casino/roulette/t/${WHEEL}`, "spin 4 payout", 2000, "house"]);
  assert.deepEqual([o.mtt.table, o.mtt.url, o.mtt.what, o.mtt.amount, o.mtt.writeoff_to], [MTT_M, `/casino/holdem/mtt/${MTT_M}`, "tournament #7 · 1st place guaranteed share", 5000, "budget"]);
  assert.deepEqual([o.bj.what, o.bj.amount, o.bj.writeoff_to], ["round 1 payout", 2000, "house"]);
  for (const x of r.body.items) {
    assert.deepEqual([x.member.name, x.member.missing], [null, true]);
    assert.match(x.member.ref, /^[0-9a-f]{8}$/);
    assert.match(x.id, /^[0-9a-f]{16}$/);
    assert.equal(x.code, "E_TARGET_NOT_FOUND");
  }
  for (const uid of Object.values(ID)) assert.ok(!r.text.includes(uid), `no account id in the answer (${uid})`);
  assert.ok(!r.text.includes(":refund:1") && !r.text.includes(":pay"), "nor an item's key");
  const pg = await call("/admin/casino/owed", ID.adm);
  assert.equal(pg.status, 200);
  for (const uid of Object.values(ID).filter((x) => x !== ID.adm)) assert.ok(!pg.text.includes(uid), `no account id on the page (${uid})`);
  assert.deepEqual(await svc.OW.summary(), { n: 4, amount: 2000 + 1100 + 2000 + 5000 });
  assert.match((await call("/admin/games", ID.adm)).text, /id="casinoOwedBadge">4</);
  // an account that is back shows by its username
  await back(ID.cat, "Cat");
  assert.equal((await list()).items.find((x) => x.game === "roulette").member.name, "cat");
  await gone(ID.cat);
  assert.equal(await total(), t0);
});

test("2: the rules on a book item - retry = casino admins; redirect / write-off = a Pepe owner + the step-up + a reason; the recipient named exactly, never archived, a banned one only with locked_ok; idem; E_CHANGED; E_LANDED; one audit row per action", async () => {
  await fresh();
  await runQuery("INSERT INTO users (userId, username, displayname, password, points_balance, archived_at) VALUES ('p-zed-07', 'zed', 'Zed', 'x', 0, 1)");
  await runQuery("INSERT INTO users (userId, username, displayname, password, points_balance) VALUES ('p-kim-10', 'Kim', 'Kim', 'x', 0), ('p-kim-11', 'kim', 'kim', 'x', 0)");
  const t0 = await total();
  const o = await four();
  const it = o.rl;
  // retry: a member no, signed out no; a casino admin yes - still refused (Cat is gone), audited
  assert.equal((await retry(it, ID.bob)).status, 403);
  assert.equal((await retry(it, "")).status, 401);
  const r1 = await retry(it);
  assert.deepEqual([r1.status, r1.body.code], [409, "E_REFUSED"]);
  assert.match(r1.body.error, /E_TARGET_NOT_FOUND/);
  // redirect / write-off: an admin who isn't an owner, a missing nonce, a wrong password, a short reason - refused before anything moves
  assert.deepEqual([(await ownerAct("redirect", it, { to: "bob", reason: "member's new account" }, ID.adm)).body.code], ["owner_only"]);
  assert.equal((await call("/api/casino/admin/owed/writeoff", ID.own, { table: it.table, item: it.id, amount: it.amount, idem: idem(), reason: "purged for good", password: "pw-right" })).body.code, "nonce");
  assert.equal((await ownerAct("writeoff", it, { reason: "purged for good", password: "pw-wrong" })).body.code, "password");
  assert.equal((await ownerAct("writeoff", it, { reason: "short" })).status, 400);
  // the recipient: unknown, ambiguous, archived, the original account, banned (then locked_ok)
  assert.equal((await ownerAct("redirect", it, { to: "nobody-here", reason: "member's new account" })).status, 404);
  assert.equal((await ownerAct("redirect", it, { to: "KIM", reason: "member's new account" })).body.code, "E_TO_AMBIGUOUS");
  assert.equal((await ownerAct("redirect", it, { to: "zed", reason: "member's new account", locked_ok: true })).body.code, "E_TO_ARCHIVED");
  await runQuery("INSERT INTO feed_bans (user_id, room_id, reason, by, at, until) VALUES (?, '', 'spam', 'mod', 1, NULL)", [ID.frank]);
  require(path.join(repo, "siteban")).forget();
  const lk = await ownerAct("redirect", it, { to: "frank", reason: "member's new account" });
  assert.deepEqual([lk.status, lk.body.code, lk.body.lock], [409, "E_TO_LOCKED", "ban"]);
  // a wrong amount: E_CHANGED; nothing has moved so far
  assert.equal((await ownerAct("redirect", it, { to: "frank", reason: "member's new account", locked_ok: true, amount: 1999 })).body.code, "E_CHANGED");
  assert.equal(await total(), t0);
  assert.equal((await audits()).length, 1, "only the retry that was tried is in the log");
  // locked_ok: paid - once per idem (the same idem answers the same, nothing more moves)
  const n = await nonce(ID.own);
  const body = { table: it.table, item: it.id, amount: it.amount, idem: idem(), to: "frank", reason: "member's new account", locked_ok: true, nonce: n, password: "pw-right" };
  const f0 = await bal(ID.frank);
  const r2 = await call("/api/casino/admin/owed/redirect", ID.own, body);
  assert.equal(r2.status, 200, r2.text);
  assert.match(r2.body.message, /Paid 2,000 PAT to frank/);
  const again = await call("/api/casino/admin/owed/redirect", ID.own, Object.assign({}, body, { nonce: await nonce(ID.own) }));
  assert.equal(again.body.replayed, true);
  assert.equal(await bal(ID.frank), f0 + 2000);
  assert.deepEqual(await keys(`crl:${WHEEL}:s4:${ID.cat}:pay:redirect`), [2000]);
  // settled: the same item again (another idem) - E_LANDED, nothing moves
  const lt = await ownerAct("writeoff", it, { reason: "purged for good" });
  assert.deepEqual([lt.status, lt.body.code], [409, "E_LANDED"]);
  const au = await audits();
  assert.equal(au.length, 2, "one row per action: the retry, the redirect");
  assert.deepEqual([au[1].detail.op, au[1].detail.game, au[1].detail.table, au[1].detail.outcome, au[1].detail.to, au[1].detail.to_id, au[1].detail.to_lock, au[1].detail.ledger_key],
                   ["redirect", "roulette", WHEEL, "done", "frank", ID.frank, "ban", `crl:${WHEEL}:s4:${ID.cat}:pay:redirect`]);
  assert.equal(au[1].reason, "member's new account");
  assert.equal(await total(), t0);
});

test("3: exactly once - a retry and a redirect raced under the mutex: one lands; a redirect after the book's own retry paid it: E_LANDED", async () => {
  for (const order of ["retry-first", "redirect-first"]) {
    await fresh();
    const t0 = await total();
    const o = await four();
    await back(ID.cat, "Cat");
    const owner = { userId: ID.own, username: "owner" };
    const doRetry = () => svc.OW.act("retry", { userId: ID.adm, username: "adminy" }, { table: o.rl.table, item: o.rl.id, amount: o.rl.amount, idem: idem() });
    const doRedirect = () => svc.OW.act("redirect", owner, { table: o.rl.table, item: o.rl.id, amount: o.rl.amount, idem: idem(), to: "bob", reason: "member's new account" });
    const [a, b] = order === "retry-first" ? await Promise.all([doRetry(), doRedirect()]) : (await Promise.all([doRedirect(), doRetry()])).reverse();
    const paid = (await keys(`crl:${WHEEL}:s4:${ID.cat}:pay`)).length, redirected = (await keys(`crl:${WHEEL}:s4:${ID.cat}:pay:redirect`)).length;
    assert.equal(paid + redirected, 1, `${order}: one of them landed (${JSON.stringify([a, b])})`);
    assert.ok((a.ok && b.code === "E_LANDED") || (b.ok && a.code === "E_LANDED"), JSON.stringify([a, b]));
    assert.equal(await total(), t0);
  }
  // the account back: the book's own retry pays it on its clock - a redirect from the page drawn before: E_LANDED
  await fresh();
  const t1 = await total();
  const o = await four();
  await back(ID.ann, "Ann");
  NOW += 10 * 60e3 + 1;
  await svc.tickOnce();
  assert.equal(await bal(ID.ann), 100000, "the entry refunded by its own key");
  const lt = await ownerAct("redirect", o.sng, { to: "bob", reason: "member's new account" });
  assert.deepEqual([lt.status, lt.body.code], [409, "E_LANDED"]);
  assert.match(lt.body.error, /reached the original account/);
  assert.equal(await total(), t1);
  // a budget item's redirect the budget service doesn't take right now (a non-terminal answer: nothing recorded) - refused, still owed
  stub.throwNext = Object.assign(new Error("transient"), { code: "E_BUSY" });
  const i0 = await incentives(), b0 = await bal(ID.bob);
  const r = await svc.OW.act("redirect", { userId: ID.own, username: "owner" }, { table: o.mtt.table, item: o.mtt.id, amount: o.mtt.amount, idem: idem(), to: "bob", reason: "member's new account" });
  assert.deepEqual([r.ok, r.code], [false, "E_TO_REFUSED"]);
  assert.match(r.error, /E_BUSY/);
  assert.deepEqual([await incentives(), await bal(ID.bob)], [i0, b0], "nothing moved");
  assert.equal((await getQuery("SELECT state FROM casino_owed WHERE key = ?", [`tny:${MTT_M}:overlay:${ID.dan}:1`]))[0].state, "owed");
  assert.equal((await audits()).filter((a) => a.detail.op === "redirect" && a.detail.outcome === "refused" && a.detail.code === "E_BUSY").length, 1);
  assert.equal(await total(), t1);
});

test("4: PAT conserved through owe -> paid / redirected / written off for each holder (escrow, book, budget); the step-up's lock-out after five wrong passwords", async () => {
  await fresh();
  const t0 = await total();
  const held0 = await SUP.casinoHeld();
  const o = await four();
  assert.equal(await total(), t0, "owing moves no PAT out of the supply");
  assert.equal(await SUP.casinoHeld(), held0 + 2000 + 2000, "the roulette item is at the casino tables (the book), beside the blackjack one");
  // escrow: written off - the hold's settle, its fee leg to the House under the tournament's escrow spin
  const h0 = await house();
  let r = await ownerAct("writeoff", o.sng, { reason: "account purged for good" });
  assert.equal(r.status, 200, r.text);
  assert.match(r.body.message, /went back to the House/);
  const wk = `tny:${SNG_T}:${ID.ann}:refund:1:writeoff`;
  assert.deepEqual((await getQuery("SELECT spinId, amount FROM jackpot_rakes WHERE jackpotId = ?", [`esc-${wk}-0`])).map((x) => [x.spinId, x.amount]), [[`escrow:TNY-${SNG_T}`, 1100]]);
  assert.deepEqual((await getQuery("SELECT state, done_key FROM escrow_holds WHERE id = ?", [o.hid])).map((x) => [x.state, x.done_key]), [["spent", wk]]);
  assert.equal(await house(), h0 + 1100);
  assert.equal(await total(), t0);
  // book: redirected to Bob
  const b0 = await bal(ID.bob);
  r = await ownerAct("redirect", o.rl, { to: "bob", reason: "member's new account" });
  assert.equal(r.status, 200, r.text);
  assert.equal(await bal(ID.bob), b0 + 2000);
  assert.equal((await getQuery("SELECT type FROM transactions WHERE transactionId = ?", [`crl:${WHEEL}:s4:${ID.cat}:pay:redirect`]))[0].type, "roulette payout (redirected)");
  assert.equal(await SUP.casinoHeld(), held0 + 2000, "the book holds nothing more");
  assert.equal(await total(), t0);
  // budget: Dan is back - paid by its own spend on the retry; incentives down by exactly his share
  await back(ID.dan, "Dan");
  const i0 = await incentives(), d0 = await bal(ID.dan);
  r = await retry(o.mtt);
  assert.equal(r.status, 200, r.text);
  assert.equal(await bal(ID.dan), d0 + 5000);
  assert.equal(i0 - (await incentives()), 5000);
  assert.equal(stub.calls[stub.calls.length - 1].key, `tny:${MTT_M}:overlay:${ID.dan}:1`);
  assert.equal(await total(), t0);
  assert.deepEqual((await getQuery("SELECT state FROM casino_owed ORDER BY key")).map((x) => x.state).sort(), ["paid", "redirected", "written_off"]);
  // (last: the owner's lock-out - five wrong passwords in 15 minutes, then 429 even with the right one)
  let last = null;
  for (let i = 0; i < 6; i++) last = await ownerAct("writeoff", o.bj, { reason: "account purged for good", password: i < 5 ? "pw-wrong" : "pw-right" });
  assert.equal(last.status, 429, last.text);
  assert.equal(await total(), t0);
});

// ── 5: econflows (econflows.js atOpenTable, econflows-rules.js) - the econflows-tables.test.js harness: a tiny in-memory database ──
test("5: econflows - a roulette spin with a book item older than 24 h counts in flight (R + ΔF = 0) and nets to 0 after the write-off; redirected tournament / roulette credits keep their base rule's category", async () => {
  const sqlite3 = require("sqlite3");
  const EF = require(path.join(repo, "econflows"));
  const JF = require(path.join(repo, "jackpotflows"));
  const R = require(path.join(repo, "econflows-rules"));
  async function db(rows, owed) {
    const d = new sqlite3.Database(":memory:");
    const run = (sql, p = []) => new Promise((res, rej) => d.run(sql, p, (e) => (e ? rej(e) : res())));
    await run("CREATE TABLE users (userId TEXT PRIMARY KEY, points_balance INTEGER DEFAULT 0)");
    await run("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL, timestamp DATETIME)");
    await run("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL, timestamp DATETIME)");
    await run("CREATE TABLE wheel_spins (spinId TEXT PRIMARY KEY, result TEXT)");
    await run("INSERT INTO users (userId, points_balance) VALUES ('u1', 1000000), ('u2', 1000000)");
    for (const r of rows.slice().sort((a, b) => a[4] - b[4])) {
      if (r[0] === "W") await run("INSERT INTO transactions VALUES (?, ?, ?, ?, ?)", [r[1], r[2], r[3], r[5], JF.sqlTs(r[4])]);
      else await run("INSERT INTO jackpot_rakes VALUES (?, ?, NULL, ?, ?)", [r[1], r[2], r[5], JF.sqlTs(r[4])]);
    }
    if (owed) {
      await run("CREATE TABLE casino_owed (key TEXT PRIMARY KEY, game TEXT, holder TEXT, held TEXT, state TEXT, amount INTEGER)");
      for (const [key, state] of owed) await run("INSERT INTO casino_owed (key, game, holder, held, state, amount) VALUES (?, 'roulette', 'w1', 'book', ?, 20000)", [key, state]);
    }
    return (sql, p = []) => new Promise((res, rej) => d.all(sql, p, (e, x) => (e ? rej(e) : res(x))));
  }
  const H = 3600000, M = JF.nyMidnight("2027-03-10"), DAY1 = "2027-03-09", DAY2 = "2027-03-10";
  const fx = (doc) => [doc._r, doc._f.open.casino_tables, doc._f.close.casino_tables, doc._r + doc.recon.inflight_site.delta];
  // spin 3 at wheel w1: u1 bet 10,000 and won 20,000 back - owed (her account was gone); the House paid its 10,000 profit leg
  const spin = [["W", "crl:w1:s3:u1:b1", "u1", "roulette bet", M - 2 * H, -10000], ["H", "crl:w1:s3:house-", "crl:w1:s3", "", M - 2 * H + 30000, -10000]];
  try {
    EF._setClock(() => M + 3 * 24 * H);                // its newest leg is days old, the wheel long closed
    let r = await EF.computeSpan([DAY1, DAY2], { q: await db(spin) });
    assert.deepEqual(fx(r.docs.get(DAY1)), [-20000, 0, 0, -20000], "with no owed item it is Unexplained");
    r = await EF.computeSpan([DAY1, DAY2], { q: await db(spin, [["crl:w1:s3:u1:pay", "owed"]]) });
    assert.deepEqual(fx(r.docs.get(DAY1)), [-20000, 0, 20000, 0], "owed in the book: in flight at the tables");
    assert.deepEqual(fx(r.docs.get(DAY2)), [0, 20000, 20000, 0]);
    // the owner wrote it off on DAY2: the House leg under the spin nets the round to 0
    const wo = spin.concat([["H", "crl:w1:s3:u1:pay:writeoff", "crl:w1:s3", "", M + 2 * H, 20000]]);
    r = await EF.computeSpan([DAY1, DAY2], { q: await db(wo, [["crl:w1:s3:u1:pay", "written_off"]]) });
    assert.deepEqual(fx(r.docs.get(DAY1)), [-20000, 0, 20000, 0]);
    assert.deepEqual(fx(r.docs.get(DAY2)), [20000, 20000, 0, 0], "settled: nothing left in flight");
  } finally { EF._setClock(null); }
  // the redirected labels: each classified as its base rule
  for (const [x, base0, ctx] of [["sit & go prize (redirected)", "sit & go prize", { link: "escrow" }], ["tournament refund (redirected)", "tournament refund", { link: "escrow" }],
                                 ["sit & go refund (redirected)", "sit & go refund", { link: "escrow" }], ["tournament prize (redirected)", "tournament prize", { link: "escrow" }],
                                 ["roulette payout (redirected)", "roulette payout", {}], ["roulette refund (redirected)", "roulette refund (end)", {}]]) {
    assert.deepEqual(R.walletClass(x, 1000, ctx), R.walletClass(base0, 1000, ctx), x);
    assert.notEqual(R.walletBase(x).cat, "other", x);
  }
});

test("5b: econflows - an owed Sit & Go prize (a new TNY hold via owed, the finish's record without fees / kept) keeps R at 0: owed, then paid by its own key or written off", async () => {
  const sqlite3 = require("sqlite3");
  const EF = require(path.join(repo, "econflows"));
  const JF = require(path.join(repo, "jackpotflows"));
  const M = JF.nyMidnight("2027-03-10"), H = 3600000, DAY = "2027-03-09";
  const t = "abcdef0123", ref = "TNY-" + t, t0 = M - 10 * H, t1 = M - 5 * H, t2 = M - H;
  async function day(then) {
    const d = new sqlite3.Database(":memory:");
    const run = (sql, p = []) => new Promise((res, rej) => d.run(sql, p, (e) => (e ? rej(e) : res())));
    await run("CREATE TABLE users (userId TEXT PRIMARY KEY, points_balance INTEGER DEFAULT 0)");
    await run("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL, timestamp DATETIME)");
    await run("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL, timestamp DATETIME)");
    await run("CREATE TABLE wheel_spins (spinId TEXT PRIMARY KEY, result TEXT)");
    await run(`CREATE TABLE escrow_holds (id TEXT PRIMARY KEY, key TEXT UNIQUE, ref TEXT, kind TEXT, login TEXT, username TEXT, user_id TEXT NOT NULL, amount INTEGER NOT NULL,
               reason TEXT, cp TEXT, state TEXT NOT NULL DEFAULT 'held', created INTEGER NOT NULL, done_at INTEGER, done_key TEXT, txid TEXT, via TEXT)`);
    await run("CREATE TABLE escrow_moves (key TEXT PRIMARY KEY, op TEXT NOT NULL, ref TEXT, ts INTEGER NOT NULL, amount INTEGER NOT NULL DEFAULT 0, via TEXT, result TEXT)");
    await run("INSERT INTO users VALUES ('u1', 1000000), ('u2', 1000000), ('u3', 1000000)");
    let i = 0;
    for (const u of ["u1", "u2", "u3"]) {                   // three entries of 1,100, spent by the one settle
      i += 1;
      await run("INSERT INTO transactions VALUES (?, ?, 'sit & go entry', -1100, ?)", ["tx-" + u, u, JF.sqlTs(t0)]);
      await run("INSERT INTO escrow_holds (id, key, ref, kind, user_id, amount, state, created, done_at, done_key, txid, via) VALUES (?, ?, ?, 'TNY', ?, 1100, 'spent', ?, ?, ?, ?, 'site')",
                ["s" + i, `tny:${t}:${u}:enter:1`, ref, u, t0, t1, `tny:${t}:finish`, "tx-" + u]);
    }
    // the finish: Ann's 1st prize paid, the House fee, Cat's 2nd prize owed in a new hold (u3's account gone)
    await run("INSERT INTO transactions VALUES ('tx-prize', 'u1', 'sit & go prize', 1950, ?)", [JF.sqlTs(t1)]);
    await run("INSERT INTO jackpot_rakes VALUES (?, ?, NULL, 300, ?)", [`esc-tny:${t}:finish-0`, `escrow:${ref}`, JF.sqlTs(t1)]);
    await run("INSERT INTO escrow_holds (id, key, ref, kind, user_id, amount, state, created, via) VALUES ('s4', ?, ?, 'TNY', 'u3', 1050, 'held', ?, 'owed')", [`tny:${t}:finish:u3:hold`, ref, t1]);
    await run("INSERT INTO escrow_moves VALUES (?, 'settle', ?, ?, 3300, 'casino', ?)", [`tny:${t}:finish`, ref, t1, JSON.stringify({ ok: true, held: 3300, fee: 300, paid: [["u1", 1950]], owed: [["u3", 1050, "s4"]] })]);
    if (then === "paid") {
      await run("UPDATE escrow_holds SET state = 'refunded', done_at = ?, done_key = ? WHERE id = 's4'", [t2, `tny:${t}:finish:u3`]);
      await run("INSERT INTO transactions VALUES ('tx-owed', 'u3', 'sit & go prize', 1050, ?)", [JF.sqlTs(t2)]);
      await run("INSERT INTO escrow_moves VALUES (?, 'refund', ?, ?, 1050, 'casino', ?)", [`tny:${t}:finish:u3`, ref, t2, JSON.stringify({ ok: true, txid: "tx-owed", why: "owed" })]);
    }
    if (then === "writeoff") {
      await run("UPDATE escrow_holds SET state = 'spent', done_at = ?, done_key = ? WHERE id = 's4'", [t2, `tny:${t}:finish:u3:writeoff`]);
      await run("INSERT INTO jackpot_rakes VALUES (?, ?, NULL, 1050, ?)", [`esc-tny:${t}:finish:u3:writeoff-0`, `escrow:${ref}`, JF.sqlTs(t2)]);
      await run("INSERT INTO escrow_moves VALUES (?, 'settle', ?, ?, 1050, 'casino', ?)", [`tny:${t}:finish:u3:writeoff`, ref, t2,
                JSON.stringify({ ok: true, held: 1050, paid: [], fees: [["jackpot", 1050]], kept: 0, holds: ["s4"] })]);
    }
    const q = (sql, p = []) => new Promise((res, rej) => d.all(sql, p, (e, x) => (e ? rej(e) : res(x))));
    const doc = (await EF.computeSpan([DAY], { q })).docs.get(DAY);
    return [doc._r, doc._r + doc.recon.inflight_site.delta];
  }
  try {
    EF._setClock(() => M + 30 * 24 * H);
    for (const then of ["owed", "paid", "writeoff"]) assert.deepEqual(await day(then), [0, 0], then);
  } finally { EF._setClock(null); }
});
