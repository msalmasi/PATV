// 1.99apt - a roulette payout or refund to an account that is gone is OWED (casino/roulette.js, casino/rlstore.js + casino/owedbook.js,
// held 'book' under the spin's key prefix): the spin lands for everyone else (no 250 ms "Wheel settlement pending" loop), Pepe's lobby
// wheel lands and rotates, a close completes, every boot path (reconcile / audit / strays / an older build's intent) completes; the book
// pays it once by its own key when the account is back, or an owner redirects / writes it off (the casino-rl harness).
//   NODE_PATH=G:/PATV/node_modules node --test test/casino-owedstall-rl.test.js      (uses a temp DB)
"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const h = require("./fixtures/casino-rl-harness");
const { svc, sql, rows, act, cash, held, house, room, lobby, tick, expect, fair, actor, repo } = h;
const path = require("node:path");
const alerts = [];
require(path.join(repo, "opsalerts")).alert = async (a) => { alerts.push(a); return { ok: true }; };

const away = new Map();
async function gone(uid) {
  away.set(uid, await cash(uid));
  await sql("DELETE FROM users WHERE userId = ?", [uid]);
}
async function back(uid) {
  await sql("INSERT INTO users (userId,username,displayname,camfrogUsername,points_balance) VALUES (?,?,?,?,?)",
            [uid, actor(uid).username, actor(uid).name, actor(uid).camfrog, away.get(uid) || 0]);
  away.delete(uid);
}
/** wallets (+ the accounts set aside) + the casino tables (live lines + the owed book: supply.casinoHeld) + the House */
const total = async () => (await h.total()) + [...away.values()].reduce((s, v) => s + v, 0);
const book = (where, args) => rows(`SELECT * FROM casino_owed${where ? " WHERE " + where : ""} ORDER BY since, key`, args || []).catch(() => []);
const capture = async (fn) => {
  const lines = [], ce = console.error, cw = console.warn, cl = console.log;
  console.error = (...a) => lines.push(a.join(" "));
  console.warn = (...a) => lines.push(a.join(" "));
  console.log = (...a) => lines.push(a.join(" "));
  try { await fn(); } finally { console.error = ce; console.warn = cw; console.log = cl; }
  return lines;
};
const pocketOf = (T) => fair.spinPocket(T.round.seed, T.client_seed, T.round.no);
/** b (and d) bet the pocket straight up, c bets a losing number -> {n, p} */
async function spinBets(T) {
  const p = pocketOf(T), n = T.round.no;
  expect(await act(T, "b", "bet", p + " 100"));       // returns 3,600
  expect(await act(T, "c", "bet", ((p + 1) % 37) + " 500"));
  expect(await act(T, "d", "bet", p + " 200"));       // returns 7,200
  return { n, p };
}

test.before(async () => {
  await h.initialize();
  await sql("ALTER TABLE users ADD COLUMN archived_at INTEGER").catch(() => {});
  await sql("CREATE TABLE IF NOT EXISTS feed_bans (user_id TEXT NOT NULL, room_id TEXT NOT NULL DEFAULT '', username TEXT, reason TEXT, by TEXT, at INTEGER, until INTEGER, PRIMARY KEY (user_id, room_id))");
  await sql("CREATE TABLE IF NOT EXISTS account_deletions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, state TEXT NOT NULL, requested_at INTEGER NOT NULL, execute_at INTEGER NOT NULL, requested_by TEXT)");
  await require(path.join(repo, "adminaudit")).init();
});
test.beforeEach(async () => {
  for (const uid of [...away.keys()]) await back(uid);
  await sql("DELETE FROM casino_owed").catch(() => {});
  await sql("DELETE FROM admin_audit").catch(() => {});
  alerts.length = 0;
  await h.fresh();
});
test.after(() => svc.stop());

test("1: a spin whose winner is gone lands ONCE - the others paid, the House legs as with everyone present, the gone payout a book row (spin R); the next window opens; supply conserved", async () => {
  const T = await room();
  const t0 = await total();
  const { n } = await spinBets(T);
  await tick(25000);
  assert.equal(T.eng.phase, "spinning");
  await gone("b");
  await tick(8000);
  assert.equal(T.eng.phase, "result", "landed");
  const R = `crl:${T.id}:s${n}`;
  assert.equal(await cash("c"), 500000 - 500);
  assert.equal(await cash("d"), 500000 - 200 + 7200);
  assert.equal(away.get("b"), 500000 - 100, "nothing reached the gone account");
  assert.equal((await rows("SELECT COUNT(*) AS n FROM transactions WHERE transactionId = ?", [`${R}:b:pay`]))[0].n, 0);
  const legs = await rows("SELECT jackpotId, amount FROM jackpot_rakes WHERE spinId = ? ORDER BY jackpotId", [R]);
  assert.deepEqual(legs.map((l) => [l.jackpotId, l.amount]), [[`${R}:house+`, 500], [`${R}:house-`, -10500]], "the House legs as with everyone paid");
  const b = await book();
  assert.deepEqual(b.map((r) => [r.key, r.game, r.holder, r.kind, r.held, r.spin, r.amount, r.type, r.state]),
                   [[`${R}:b:pay`, "roulette", T.id, "payout", "book", R, 3600, "roulette payout", "owed"]]);
  assert.equal(b[0].what, `spin ${n} payout`);
  assert.equal((await rows("SELECT COUNT(*) AS n FROM casino_rl_lines WHERE table_id = ? AND round_no = ? AND state = 'settled'", [T.id, n]))[0].n, 3);
  assert.equal(await held(), 3600, "the owed payout is at the casino tables (the book)");
  assert.equal(await total(), t0, "supply total unchanged");
  await tick(5000);
  assert.equal(T.round.no, n + 1, "the next spin is committed");
  expect(await act(T, "c", "bet", "red 100"));
  assert.equal(T.eng.phase, "betting", "the next betting window opens");
});

test("2: Pepe's lobby wheel - the same spin lands, then its rotation: the successor opens and takes the stream slot", async () => {
  const L = lobby();
  const admin = { ...actor("a"), admin: true };
  expect(await svc.stream(L.id, true, admin, false, true));
  const t0 = await total();
  await spinBets(L);
  await tick(25000);
  await gone("b");
  await tick(8000);
  assert.equal(L.eng.phase, "result", "the lobby wheel landed");
  assert.equal((await book()).length, 1);
  await tick(25 * 3600 * 1000);                          // a day: the lobby rotates
  const N = lobby();
  assert.ok(N && N.id !== L.id, "a fresh lobby wheel");
  assert.equal(L.status, "closed");
  assert.equal(L.successor, N.id);
  assert.equal(svc.S.stream.table, N.id, "the stream slot handed over");
  assert.equal(await total(), t0);
});

test("3: a close with a gone player's live line - the wheel closes; the line's refund (L:refund) is owed, the others refunded", async () => {
  const T = await room();
  const t0 = await total();
  expect(await act(T, "b", "bet", "red 200"));
  expect(await act(T, "c", "bet", "black 300"));
  const L = (await rows("SELECT key FROM casino_rl_lines WHERE table_id = ? AND user_id = 'b'", [T.id]))[0].key;
  await gone("b");
  const lines = await capture(async () => {
    const r = await act(T, "a", "end");
    assert.ok(r.ok, r.reply);
    for (let i = 0; i < 20; i++) await tick(250);
  });
  assert.equal(T.status, "closed", "closed");
  assert.equal(await cash("c"), 500000);
  assert.deepEqual((await book()).map((r) => [r.key, r.kind, r.amount, r.type, r.what]), [[`${L}:refund`, "refund", 200, "roulette refund (end)", `spin ${T.round.no} refund (end)`]]);
  assert.equal((await rows("SELECT state FROM casino_rl_lines WHERE key = ?", [L]))[0].state, "refunded");
  assert.equal(lines.filter((l) => /roulette deadline|refund pending/.test(l)).length, 0);
  assert.equal(await total(), t0);
});

test("4: boot - a gone player's live row of an earlier spin (reconcile), of a closed wheel (audit), a stray stake (strays), an older build's intent: boot completes, each owed, the other rows resolved in the same boot", async () => {
  const T = await room();
  const t0 = await total();
  const n = T.round.no;
  svc.stop();
  const debit = async (uid, key, amount) => {
    await sql("INSERT INTO transactions (transactionId,userId,type,points) VALUES (?,?,?,?)", [key, uid, "roulette bet", -amount]);
    await sql("UPDATE users SET points_balance = points_balance - ? WHERE userId = ?", [amount, uid]);
  };
  const live = (table, round, uid, opno, amount) =>
    sql("INSERT INTO casino_rl_lines (key,table_id,round_no,user_id,opno,bets,amount,state,created) VALUES (?,?,?,?,?,'[]',?,'live',?)",
        [`crl:${table}:s${round}:${uid}:b${opno}`, table, round, uid, opno, amount, h.time()]);
  // (a) an earlier spin's live rows on this open wheel (never landed); (b) a wheel that is gone
  for (const [table, round, uid, opno, amount] of [[T.id, 0, "b", 90, 300], [T.id, 0, "c", 91, 150], ["deadwheel1", 3, "b", 1, 250], ["deadwheel1", 3, "c", 2, 120]]) {
    await debit(uid, `crl:${table}:s${round}:${uid}:b${opno}`, amount);
    await live(table, round, uid, opno, amount);
  }
  // (c) a stake debit of the open spin with no row; (d) an older build's intent for another one
  await debit("b", `crl:${T.id}:s${n}:b:b80`, 400);
  await debit("b", `crl:${T.id}:s${n}:b:b81`, 500);
  await sql("UPDATE casino_tables SET state = json_set(state, '$.intent', json(?)) WHERE id = ?", [JSON.stringify({ key: `crl:${T.id}:s${n}:b:b81`, uid: "b", amount: 500 }), T.id]);
  await gone("b");
  const lines = await capture(async () => { await svc.boot({ tick: false }); for (let i = 0; i < 8; i++) await tick(250); });
  const W = svc.getTable(T.id);
  assert.ok(W && W.status === "open", "the wheel is back in play");
  assert.equal(W.intent, null, "the intent finished");
  assert.equal(lines.filter((l) => /pending|roulette deadline|recover/.test(l) && /Error|pending/.test(l)).length, 0, lines.filter((l) => /pending/.test(l)).join("\n"));
  const b = await book();
  assert.deepEqual(b.map((r) => [r.key, r.amount, r.type, r.holder]).sort(), [
    [`crl:${T.id}:s${n}:b:b80:refund`, 400, "roulette refund (restart)", T.id],
    [`crl:${T.id}:s${n}:b:b81:refund`, 500, "roulette refund (restart)", T.id],
    [`crl:${T.id}:s0:b:b90:refund`, 300, "roulette refund (audit)", T.id],
    ["crl:deadwheel1:s3:b:b1:refund", 250, "roulette refund (audit)", "deadwheel1"],
  ].sort());
  assert.equal(await cash("c"), 500000, "the present player's rows were refunded in the same boot");
  assert.equal((await rows("SELECT COUNT(*) AS n FROM casino_rl_lines WHERE state = 'live'"))[0].n, 0, "no live row left");
  assert.equal(await total(), t0, "the stray stakes are back in the supply (owed)");
});

test("5: logged once - 10 s of 250 ms ticks around the landing: no 'roulette deadline' line, one owed line, one ops alert", async () => {
  const T = await room();
  await spinBets(T);
  await tick(25000);
  await gone("b");
  const lines = await capture(async () => { for (let i = 0; i < 40; i++) await tick(250); });
  assert.equal(T.eng.phase, "result");
  assert.equal(lines.filter((l) => /roulette deadline|settlement pending/.test(l)).length, 0);
  const owed = lines.filter((l) => /\[casino\] owed: /.test(l));
  assert.equal(owed.length, 1, owed.join("\n"));
  assert.match(owed[0], /roulette .* spin \d+ payout - 3,600 PAT to an account that is gone \([0-9a-f]{8}\)/);
  assert.equal(alerts.filter((a) => a.source === "casino_owed").length, 1);
});

test("6: back -> the book pays R:<u>:pay once; another owed payout redirected (R:<u>:pay:redirect, 'roulette payout (redirected)'); a third written off (House R:<u>:pay:writeoff, spin R)", async () => {
  const T = await room();
  const t0 = await total();
  const owner = { userId: "a", username: "playera" };
  const spins = [];
  for (let i = 0; i < 3; i++) {
    if (away.has("b")) await back("b");               // (Bob bets, then his account is gone before the spin lands - three times)
    const { n } = await spinBets(T);
    await tick(25000);
    await gone("b");
    await tick(8000);
    assert.equal(T.eng.phase, "result");
    spins.push(`crl:${T.id}:s${n}`);
    await tick(5000);
  }
  const items = await book();
  assert.deepEqual(items.map((r) => r.key), spins.map((R) => `${R}:b:pay`));
  const OB = require(path.join(repo, "casino", "owedbook"));          // (lazily: after the landings - the base build never gets here)
  // the third: written off to the House under its spin
  const wo = items[2];
  let r = await svc.OW.act("writeoff", owner, { table: T.id, item: OB.itemId(wo), amount: wo.amount, idem: "owedstall-rl-1", reason: "account purged for good" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual((await rows("SELECT spinId, amount FROM jackpot_rakes WHERE jackpotId = ?", [`${wo.key}:writeoff`])).map((x) => [x.spinId, x.amount]), [[spins[2], 3600]]);
  // the second: redirected to Cat
  const rd = items[1];
  const c0 = await cash("c");
  r = await svc.OW.act("redirect", owner, { table: T.id, item: OB.itemId(rd), amount: rd.amount, idem: "owedstall-rl-2", to: "playerc", reason: "member's new account" });
  assert.ok(r.ok, JSON.stringify(r));
  const tx = (await rows("SELECT userId, type, points FROM transactions WHERE transactionId = ?", [`${rd.key}:redirect`]))[0];
  assert.deepEqual([tx.userId, tx.type, tx.points], ["c", "roulette payout (redirected)", 3600]);
  assert.equal(await cash("c"), c0 + 3600);
  // the first: Bob is back - paid by its own key on the book's clock, once
  await back("b");
  const b0 = await cash("b");
  await tick(10 * 60 * 1000 + 1);
  const pay = await rows("SELECT userId, type, points FROM transactions WHERE transactionId = ?", [`${items[0].key}`]);
  assert.deepEqual(pay.map((x) => [x.userId, x.type, x.points]), [["b", "roulette payout", 3600]]);
  assert.equal(await cash("b"), b0 + 3600);
  assert.deepEqual((await book()).map((x) => x.state), ["paid", "redirected", "written_off"]);
  for (let i = 0; i < 3; i++) await tick(10 * 60 * 1000 + 1);
  assert.equal(await cash("b"), b0 + 3600, "paid once");
  assert.equal((await rows("SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'casino_owed'"))[0].n, 2, "one audit row per action");
  assert.equal(await total(), t0);
});
