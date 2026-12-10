// 1.99apt review - the owed BOOK's clock (casino/owedbook.js due / tick / retry / refresh) never stops and never runs every tick:
//   * a failed read of the clock backs off RETRY_MS (it used to clear the clock: nothing retried until another share was owed)
//   * a boot tick ({all: true}) that fails before it reads the clock still leaves one - due RETRY_MS later, the new item announced then
//   * an error BEFORE an item's transaction (here: its escrow hold's read) moves that item's `next` on like a refusal - one log line,
//     never a retry + a log line every 250 ms tick (the review's money-1 / recovery-1; the budget case: casino-owedstall-mtt.test.js 8)
//   * an item whose refusal can't even be recorded (the book can't be written) waits RETRY_MS too: one line per try, not per tick
// Faults are injected by wrapping dbUtils' exports BEFORE owedbook.js takes them (no service, no game: the book alone).
//   NODE_PATH=G:/PATV/node_modules node --test test/casino-owedstall-clock.test.js      (uses a temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "casino-owedstall-clock-"));
process.chdir(tmp);
process.env.SECRET_KEY = "test-secret";
const DB = require(path.join(repo, "dbUtils"));
const fault = { clockRead: 0, saidWrite: 0, holdRead: 0, againWrite: 0 };
const ioerr = () => Object.assign(new Error("SQLITE_IOERR: disk I/O error"), { code: "SQLITE_IOERR" });
const realGet = DB.getQuery, realRun = DB.runQuery;
DB.getQuery = (sql, p) => {
  if (fault.clockRead > 0 && /SELECT MIN\(next\)/.test(sql)) { fault.clockRead -= 1; return Promise.reject(ioerr()); }
  if (fault.holdRead > 0 && /FROM escrow_holds WHERE id = \?/.test(sql)) { fault.holdRead -= 1; return Promise.reject(ioerr()); }
  return realGet(sql, p);
};
DB.runQuery = (sql, p) => {
  if (fault.saidWrite > 0 && /SET said_at/.test(sql)) { fault.saidWrite -= 1; return Promise.reject(ioerr()); }
  if (fault.againWrite > 0 && /SET tries = tries \+ 1, code = \?, next = \?/.test(sql)) { fault.againWrite -= 1; return Promise.reject(ioerr()); }
  return realRun(sql, p);
};
const { runQuery, getQuery } = DB;
const OB = require(path.join(repo, "casino", "owedbook"));
const ESC = require(path.join(repo, "escrow", "ledger"));
const alerts = [];
OB.hooks.alert = async (a) => { alerts.push(a); return { ok: true }; };

const R = OB.RETRY_MS;
const t0 = Date.UTC(2026, 11, 10, 15, 0, 0);
const WHEEL = "c0ffee0001", GONE = "p-gone-01";
const wheelItem = (n) => ({ key: `crl:${WHEEL}:s${n}:${GONE}:pay`, game: "roulette", holder: WHEEL, kind: "payout", what: `spin ${n} payout`, uid: GONE,
                            amount: 500, held: "book", spin: `crl:${WHEEL}:s${n}`, type: "roulette payout" });
const rowOf = async (key) => (await getQuery("SELECT * FROM casino_owed WHERE key = ?", [key]))[0];
const capture = async (fn) => {
  const lines = [], ce = console.error, cw = console.warn, cl = console.log;
  console.error = (...a) => lines.push(a.join(" "));
  console.warn = (...a) => lines.push(a.join(" "));
  console.log = (...a) => lines.push(a.join(" "));
  try { await fn(); } finally { console.error = ce; console.warn = cw; console.log = cl; }
  return lines;
};
/** a fresh process's book: no rows, the clock at its module defaults */
async function fresh() {
  Object.assign(fault, { clockRead: 0, saidWrite: 0, holdRead: 0, againWrite: 0 });
  await runQuery("DELETE FROM casino_owed");
  OB._mem.next = null;
  OB._mem.unsaid = false;
  alerts.length = 0;
}
/** the 250 ms ticks of service.js tickOnce for `ms`: -> how many of them ran the book */
async function ticks(from, ms) {
  let ran = 0;
  for (let t = from; t < from + ms; t += 250) if (OB.due(t)) { ran += 1; await OB.tick(t).catch(() => {}); }
  return ran;
}

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, archived_at INTEGER)`);
  await runQuery(`CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL,
                  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await runQuery("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)");
  await ESC.init();
  await OB.ensure();
});

test("1: a failed read of the clock backs off RETRY_MS - the clock never stops (the item is tried again then)", async () => {
  await fresh();
  const it = wheelItem(1);
  await OB.oweInTx(it, t0);
  await capture(() => OB.tick(t0));                    // announced; not due yet
  assert.deepEqual([OB._mem.next, OB._mem.unsaid], [t0 + R, false]);
  const t = t0 + R;
  assert.equal(OB.due(t), true);
  fault.clockRead = 1;
  const lines = await capture(() => OB.tick(t));       // still missing: tries 1; then the clock's read fails
  assert.equal((await rowOf(it.key)).tries, 1);
  assert.equal(OB._mem.next, t + R, "the clock backs off - it is never cleared");
  assert.equal(OB.due(t + 250), false, "no 250 ms loop");
  assert.equal(OB.due(t + R), true, "due again after RETRY_MS");
  assert.equal(lines.filter((l) => /owed book/.test(l)).length, 1, lines.join("\n"));
  await capture(() => OB.tick(t + R));
  assert.equal((await rowOf(it.key)).tries, 2, "tried again");
  assert.equal(OB._mem.next, t + 2 * R);
});

test("2: a boot tick ({all: true}) that fails before it reads the clock still leaves one: nothing every 250 ms, due RETRY_MS later, the new item announced then", async () => {
  await fresh();
  const it = wheelItem(2);
  await OB.oweInTx(it, t0);
  OB._mem.next = null;                                 // (a new process: it never saw that share being owed)
  OB._mem.unsaid = false;
  fault.saidWrite = 1;
  const tb = t0 + 1000;
  let threw = null;
  await capture(async () => { try { await OB.tick(tb, { all: true }); } catch (e) { threw = e; } });
  assert.ok(threw, "the boot tick failed");
  assert.equal(OB.due(tb + 250), false, "no 250 ms loop");
  assert.equal(OB.due(tb + R), true, "the process has a clock");
  assert.equal(await ticks(tb + 250, R - 250), 0);
  await capture(() => OB.tick(tb + R));
  const row = await rowOf(it.key);
  assert.ok(row.said_at != null, "announced");
  assert.equal(row.tries, 1, "tried");
  assert.equal(OB._mem.next, tb + 2 * R);
});

test("3: review money-1 / recovery-1 - an error before an item's transaction (its escrow hold's read) moves its clock on like a refusal: one line, no retry every tick", async () => {
  await fresh();
  const it = { key: `tny:a1b2c3d4e5:${GONE}:refund:1`, game: "sng", holder: "a1b2c3d4e5", kind: "refund", what: "entry refund (called off)", uid: GONE,
               amount: 1100, held: "escrow", hid: "h-clock-1", type: "sit & go refund" };
  await OB.oweInTx(it, t0);
  await capture(() => OB.tick(t0));
  const t = t0 + R;
  fault.holdRead = 1;
  const lines = await capture(() => OB.tick(t));
  const row = await rowOf(it.key);
  assert.deepEqual([row.state, row.tries, row.code, Number(row.next)], ["owed", 1, "SQLITE_IOERR", t + R]);
  assert.equal(OB.due(t + 250), false, "no 250 ms loop");
  assert.equal(lines.filter((l) => /\[casino\] owed/.test(l)).length, 1, lines.join("\n"));
  let more;
  const quiet = await capture(async () => { more = await ticks(t + 250, R - 250); });
  assert.deepEqual([more, quiet.length], [0, 0]);
  // the next try (the read works again; the account is still gone): its refusal as ever - no line
  const next = await capture(() => OB.tick(t + R));
  assert.deepEqual([(await rowOf(it.key)).tries, (await rowOf(it.key)).code, next.length], [2, "E_TARGET_NOT_FOUND", 0]);
});

test("4: an item whose refusal can't even be recorded (the book can't be written) waits RETRY_MS too - one line per try, not per tick", async () => {
  await fresh();
  const it = wheelItem(4);
  await OB.oweInTx(it, t0);
  await capture(() => OB.tick(t0));
  const t = t0 + R;
  fault.againWrite = 1;
  const lines = await capture(() => OB.tick(t));
  assert.equal(lines.filter((l) => /\[casino\] owed/.test(l)).length, 1, lines.join("\n"));
  assert.equal((await rowOf(it.key)).tries, 0, "nothing recorded");
  assert.equal(OB.due(t + 250), false, "no 250 ms loop");
  assert.equal(OB.due(t + R), true);
  await capture(() => OB.tick(t + R));
  assert.equal((await rowOf(it.key)).tries, 1, "recorded at the next try");
});
