// 1.99apv north pole: a buy-in's charge and its answer.
//   * /api/wager/charge and /payout (index.js) with a key: the wallet row and the stored answer are ONE transaction (idemclaim.js). An
//     answer that can't be stored takes the move back; a claim whose process died before that is free again after a minute, and the same
//     key then moves the PAT once - it used to answer 409 "in_progress" for good, with the PAT taken or not. Claims of the other routes
//     (and those from before this version) keep answering 409
//   * the charge answers `at` = the wallet row's own second, also to a repeat (what /api/pools/move takes as charged_at: northpole-pool)
// The routes are index.js's own text, run on a temporary database. Made-up accounts.
//   node --test test/northpole-charge.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "northpole-charge-test-")));
delete process.env.STAGING;
process.env.SECRET_KEY = "test-secret";
const express = require("express");
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const ledger = require(path.join(repo, "ledger"));
const patroutes = require(path.join(repo, "patroutes"));
const siteBan = require(path.join(repo, "siteban"));
const P = require(path.join(repo, "pools"));

let base, server;
const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.assign({ password: "bot" }, body)) })
  .then(async (r) => ({ status: r.status, body: await r.json() }));
const buyin = (key, over) => post("/api/wager/charge", Object.assign({ username: "alice", amount: 1000, reason: "heist-buyin", idempotency_key: key }, over));
const wallet = async (id = "u1") => (await getQuery("SELECT points_balance AS b FROM users WHERE userId = ?", [id]))[0].b;
const rows = async () => (await getQuery("SELECT COUNT(*) AS n FROM transactions"))[0].n;
const claim = async (key) => (await getQuery("SELECT status, body FROM idempotency_keys WHERE key = ?", [key]))[0];

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, casino_banned INTEGER DEFAULT 0)`);
  await runQuery("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT, type TEXT, points INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, counterparty TEXT)");
  await runQuery("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)");
  await runQuery("CREATE TABLE supply_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), pools TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
  await runQuery("INSERT INTO users (userId, username, password, points_balance, camfrogUsername) VALUES ('u1', 'alice', 'x', 100000, 'alice'), ('u2', 'bob', 'x', 500, 'bob')");
  await P.init();
  await patroutes.init();
  const src = fs.readFileSync(path.join(repo, "index.js"), "utf8");
  const from = src.indexOf("// ── Idempotency for bot money routes ──"), to = src.indexOf("// ── Casino ban ──");
  assert.ok(from > 0 && to > from, "the routes' text");
  const app = express();
  app.use(express.json());
  const req = (m) => require(m.startsWith("./") ? path.join(repo, m) : m);
  new Function("app", "require", "runQuery", "getQuery", "isBotToken", "ledger", "patroutes", "siteBan", "resolveCounterparty", src.slice(from, to))(
    app, req, runQuery, getQuery, (t) => t === "bot", ledger, patroutes, siteBan, async () => null);
  // another keyed route, claimed the ordinary way
  const other = new Function("app", "require", "runQuery", "getQuery", "isBotToken", "ledger", "patroutes", "siteBan", "resolveCounterparty", src.slice(from, to) + "\nreturn idemBegin;")(
    express(), req, runQuery, getQuery, (t) => t === "bot", ledger, patroutes, siteBan, async () => null);
  app.post("/other", async (q, r) => { const i = await other(q, r, "other"); if (!i.replay) { i.done(200, { ok: true }); r.json({ ok: true }); } });
  P.register(app, { isBotToken: (t) => t === "bot", addUser: (a, b, next) => next() });
  server = app.listen(0);
  base = "http://127.0.0.1:" + server.address().port;
  await getQuery("SELECT 1 FROM idempotency_keys").catch(() => new Promise((r) => setImmediate(r)));
});
test.after(() => server && server.close());

test("a keyed buy-in is taken once; the answer says when, and a repeat hears the same", async () => {
  const b0 = await wallet(), n0 = await rows();
  const a = await buyin("npbuy-t-1");
  assert.equal(a.status, 200);
  const row = (await getQuery("SELECT transactionId, CAST(strftime('%s', timestamp) AS INTEGER) AS s FROM transactions ORDER BY rowid DESC LIMIT 1"))[0];
  assert.deepEqual(a.body, { ok: true, at: row.s }, "the wallet row's own second");
  const again = await buyin("npbuy-t-1");
  assert.deepEqual([again.status, again.body], [200, { ok: true, at: row.s, replayed: true }]);
  assert.deepEqual([await wallet(), await rows()], [b0 - 1000, n0 + 1]);
  const poor = await buyin("npbuy-t-2", { username: "bob" });
  assert.deepEqual([poor.status, poor.body], [402, { ok: false, error: "insufficient" }]);
  assert.deepEqual((await buyin("npbuy-t-2", { username: "bob" })).body, { ok: false, error: "insufficient", replayed: true });
  assert.equal(await wallet("u2"), 500);
  const none = await buyin(undefined);
  assert.equal(none.status, 200, "no key: charged like before");
  assert.equal(await wallet(), b0 - 2000);
});

test("an answer that can't be stored takes the charge back: no PAT gone without an answer, and the key can be used again", async () => {
  for (const [what, call, sign] of [["charge", (k) => buyin(k), -1], ["routed charge", (k) => buyin(k, { reason: "heist-gear", route: { flow: "heist_gear", payer: "alice" } }), -1],
                                    ["payout", (k) => post("/api/wager/payout", { username: "alice", amount: 1000, reason: "heist-refund", idempotency_key: k }), 1]]) {
    const key = `np-torn-${what.replace(/ /g, "-")}`, b0 = await wallet(), n0 = await rows();
    await runQuery("CREATE TRIGGER torn BEFORE UPDATE ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'no room'); END");
    const r = await call(key);
    await runQuery("DROP TRIGGER torn");
    assert.equal(r.status, 500, what);
    assert.deepEqual([await wallet(), await rows()], [b0, n0], `${what}: nothing moved`);
    assert.equal((await getQuery("SELECT COUNT(*) AS n FROM pat_route_intents WHERE key = ?", [key]))[0].n, 0, what);
    assert.equal(await claim(key), undefined, `${what}: the key is free`);
    const ok = await call(key);
    assert.equal(ok.status, 200, `${what}: ${JSON.stringify(ok.body)}`);
    assert.equal((await call(key)).body.replayed, true);
    assert.deepEqual([await wallet(), await rows()], [b0 + sign * 1000, n0 + 1], `${what}: once`);
  }
});

test("a claim whose process died: 409 while it's fresh, after a minute the same key simply runs - once, whoever asks", async () => {
  const dead = (key, age, mark) => runQuery("INSERT INTO idempotency_keys (key, endpoint, body, created_at) VALUES (?, 'wager/charge', ?, datetime('now', ?))", [key, mark, `-${age} seconds`]);
  const b0 = await wallet(), n0 = await rows();
  await dead("npbuy-t-dead", 20, "tx");
  let r = await buyin("npbuy-t-dead");
  assert.deepEqual([r.status, r.body], [409, { ok: false, error: "in_progress" }], "it may still be running");
  await runQuery("UPDATE idempotency_keys SET created_at = datetime('now', '-61 seconds') WHERE key = 'npbuy-t-dead'");
  const all = await Promise.all([1, 2, 3].map(() => buyin("npbuy-t-dead")));
  assert.deepEqual(all.map((x) => x.status).filter((s) => s === 200).length >= 1, true, JSON.stringify(all));
  assert.ok(all.every((x) => x.status === 200 || x.body.error === "in_progress"), JSON.stringify(all));
  assert.equal((await buyin("npbuy-t-dead")).body.replayed, true);
  assert.deepEqual([await wallet(), await rows()], [b0 - 1000, n0 + 1], "charged once");
  // one that was only slow, not dead: it finds the answer already there and takes its own move back
  const IC = require(path.join(repo, "idemclaim"));
  await assert.rejects(IC.commit("npbuy-t-dead", "wager/charge", async () => { await ledger.postOrThrow("u1", -1000, "heist-buyin"); return { status: 200, body: { ok: true } }; }), /can't be stored/);
  assert.deepEqual([await wallet(), await rows()], [b0 - 1000, n0 + 1]);
  // a claim from before this version, or another route's: nobody knows whether it moved something
  await dead("npbuy-t-old", 86400, null);
  assert.equal((await buyin("npbuy-t-old")).status, 409);
  await dead("np-other", 86400, null);
  assert.equal((await post("/other", { idempotency_key: "np-other" })).status, 409);
  assert.equal((await post("/other", { idempotency_key: "np-other-2" })).status, 200);
  assert.deepEqual([await wallet(), await rows()], [b0 - 1000, n0 + 1]);
});
