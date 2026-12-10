// 1.99apt - a scheduled tournament (MTT) never waits for one account that is gone (casino/mtt.js + casino/owedbook.js; the
// test/fixtures/mtt-harness.js set-up, the budget service stubbed as in casino-mtt-budget.test.js):
//   * the finish settles at once - the present payees paid, the gone prize owed in a new TNY hold; a guaranteed / freeroll leg of a gone
//     winner is NOT spent (owed, held 'budget'): the present legs in one spend, the owed leg paid by its own key when the account is back
//     (a terminal refusal: the next try under :a1); the start, a cancel and a void with a gone entrant complete, its refund owed; the
//     owner's cancel of a budget item moves nothing; a redirect pays from the budget; an old build's stuck 'finishing' finishes at boot
//   * (review) a budget item whose budget service throws is tried again on the owed clock, not every tick; an admin's refund of a gone
//     entrant (S6) is owed, never a failed refund
//   NODE_PATH=G:/PATV/node_modules node --test test/casino-owedstall-mtt.test.js      (uses a temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness } = require("./fixtures/mtt-harness");
const h = harness("casino-owedstall-mtt");
const { svc, MT, getQuery, runQuery } = h;
const BUD = require(path.join(h.repo, "casino", "mttbudget"));
const CFG = require(path.join(h.repo, "policy", "config"));
const SEAT = require(path.join(h.repo, "casino", "mttseat"));
SEAT.newSeed = () => "c3".repeat(32);
const opsalerts = require(path.join(h.repo, "opsalerts"));
const alerts = [];
opsalerts.alert = async (a) => { alerts.push(a); return { ok: true }; };
const staffroles = require(path.join(h.repo, "staffroles"));
staffroles.ownerOf = async (u) => (u && u.userId === "ad" ? { userId: "ad", username: "ada" } : null);

const AFTER = Date.UTC(2026, 11, 13, 15, 0, 0);          // after H2b
/** the budget service stub (as casino-mtt-budget.test.js): one keyed spend - incentives down, wallets up, its answer recorded */
const stub = {
  calls: [], terminal: null, room: 10000000, multiLeg: true,
  async spendInTx(b) {
    this.calls.push(JSON.parse(JSON.stringify(b)));
    const done = await getQuery("SELECT result FROM stub_spends WHERE key = ?", [b.key]);
    if (done.length) return JSON.parse(done[0].result);
    if (this.terminal) {
      const r = { ok: false, terminal: true, code: this.terminal };
      await runQuery("INSERT INTO stub_spends (key, amount, result) VALUES (?, 0, ?)", [b.key, JSON.stringify(r)]);
      return r;
    }
    const legs = b.legs;
    const total = legs.reduce((s, l) => s + l.amount, 0);
    await runQuery("UPDATE pools SET balance = balance - ? WHERE key = 'incentives'", [total]);
    for (const l of legs) {
      const p = await require(path.join(h.repo, "ledger")).post(l.userId, l.amount, l.reason || "tournament guarantee", { resolveMerged: true });
      if (!p.ok) throw Object.assign(new Error("E_NO_ACCOUNT"), { code: "E_NO_ACCOUNT" });
    }
    await runQuery("INSERT INTO stub_spends (key, amount, result) VALUES (?, ?, ?)", [b.key, total, JSON.stringify({ ok: true })]);
    return { ok: true };
  },
  async remaining() { return this.room; },
  async weekOf(at) { return BUD.weekFallback(at); },
};
async function own(owner, paused) {
  await CFG.init();
  await runQuery(`INSERT INTO policy_ownership (feature, owner, paused) VALUES ('budget', ?, ?) ON CONFLICT(feature) DO UPDATE SET owner = excluded.owner, paused = excluded.paused`, [owner, paused ? 1 : 0]);
  CFG.forget();
}
const away = new Map();
async function gone(uid) { away.set(uid, await h.bal(uid)); await runQuery("DELETE FROM users WHERE userId = ?", [uid]); }
async function back(uid) {
  const p = h.byUid[uid];
  await runQuery("INSERT INTO users (userId, username, displayname, password, points_balance, level, createdAt) VALUES (?, ?, ?, 'x', ?, 10, '2026-01-01 00:00:00')",
                 [uid, p.username, p.name, away.get(uid) || 0]);
  away.delete(uid);
}
const total = async () => (await h.total()) + Array.from(away.values()).reduce((s, v) => s + v, 0);
const book = async (where, args) => getQuery(`SELECT * FROM casino_owed${where ? " WHERE " + where : ""} ORDER BY since, key`, args || []).catch(() => []);
const refused = async (M) => (await getQuery("SELECT COUNT(*) AS n FROM casino_mtt_log WHERE tid = ? AND kind = 'finish refused'", [M.id]))[0].n;
const capture = async (fn) => {
  const lines = [], ce = console.error, cw = console.warn, cl = console.log;
  console.error = (...a) => lines.push(a.join(" "));
  console.warn = (...a) => lines.push(a.join(" "));
  console.log = (...a) => lines.push(a.join(" "));
  try { await fn(); } finally { console.error = ce; console.warn = cw; console.log = cl; }
  return lines;
};
const later = async (ms) => { h.NOW += ms; await svc.tickOnce(); };

async function base(o = {}) {
  h.NOW = Math.max(h.NOW, AFTER);
  await h.fresh(Object.assign({}, o, { settings: Object.assign({ mtt_guarantees: "on" }, o.settings || {}) }));
  await runQuery("CREATE TABLE IF NOT EXISTS stub_spends (key TEXT PRIMARY KEY, amount INTEGER, result TEXT)");
  await runQuery("DELETE FROM stub_spends");
  await require(path.join(h.repo, "pools")).init();
  await runQuery("INSERT OR REPLACE INTO pools (key, label, balance) VALUES ('incentives', 'x', 50000000)");
  await runQuery("DELETE FROM casino_owed").catch(() => {});
  Object.assign(stub, { calls: [], terminal: null, room: 10000000, multiLeg: true });
  BUD._hooks.budget = stub;
  alerts.length = 0;
  for (const uid of Array.from(away.keys())) await back(uid);
  await own("site", false);
}
/** over - or stuck finishing (the stall before 1.99apt: its settle refused again and again) */
const ended = (m) => !["running", "finishing"].includes(m.status) || (m.status === "finishing" && !!m.finish && m.finish.tries >= 2);
/** play until two are left (one aggressor and at most one caller a hand: one bust at a time), take one of them away, play it out
 *  -> {M, u (the gone one), gen} */
async function finalTwoGone(M, pick) {
  await h.toStart(M);
  assert.equal(M.status, "running");
  await h.drive(M, { policy: h.policy(0.6, 1), until: (m) => m.live_n <= 2 || m.status !== "running" });
  assert.equal(M.live_n, 2, "two left");
  const two = await h.entries(M, "state = 'playing'");
  const e = pick ? pick(two) : two[0];
  await gone(e.user_id);
  await h.drive(M, { policy: h.allIn(), until: ended });
  return { u: e.user_id, gen: e.gen };
}
const P = () => h.players;

test.before(async () => {
  await h.setup(30);
  await runQuery("ALTER TABLE users ADD COLUMN archived_at INTEGER").catch(() => {});
  await runQuery("CREATE TABLE IF NOT EXISTS feed_bans (user_id TEXT NOT NULL, room_id TEXT NOT NULL DEFAULT '', username TEXT, reason TEXT, by TEXT, at INTEGER, until INTEGER, PRIMARY KEY (user_id, room_id))");
  await runQuery("CREATE TABLE IF NOT EXISTS account_deletions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, state TEXT NOT NULL, requested_at INTEGER NOT NULL, execute_at INTEGER NOT NULL, requested_by TEXT)");
  await require(path.join(h.repo, "ledger")).ensure();
});
test.after(() => svc.stop());

test("1: a finish with a gone payee settles at once (no 'finish refused'), the others paid, the gone prize owed in a new TNY hold", async () => {
  await base();
  const t0 = await total();
  const M = await h.schedule({ buyin: 1000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(0, 4));
  const { u, gen } = await finalTwoGone(M);
  assert.ok(["settled", "done"].includes(M.status), "settled at once: " + M.status);
  assert.equal(await refused(M), 0, "never refused");
  const pay = M.finish.payouts.find((p) => p.user_id === u && p.gen === gen);
  assert.ok(pay && pay.escrow > 0, "the gone one was paid a place");
  const other = M.finish.payouts.find((p) => p.escrow > 0 && p.user_id !== u);
  assert.equal(await h.bal(other.user_id), 1000000 - 1100 + other.escrow, "the present payee paid");
  const key = `tny:${M.id}:finish`;
  const hold = (await getQuery("SELECT * FROM escrow_holds WHERE key = ?", [`${key}:${u}:${gen}:hold`]))[0];
  assert.deepEqual([hold.state, hold.via, hold.kind, hold.user_id, hold.amount], ["held", "owed", "TNY", u, pay.escrow]);
  const rows = await book();
  assert.deepEqual(rows.map((r) => [r.key, r.game, r.holder, r.kind, r.held, r.hid, r.amount, r.type]),
                   [[`${key}:${u}:${gen}`, "mtt", M.id, "prize", "escrow", hold.id, pay.escrow, "tournament prize"]]);
  assert.match(rows[0].what, new RegExp(`^tournament #${M.no} · (1st|2nd) place prize$`));
  const mv = JSON.parse((await getQuery("SELECT result FROM escrow_moves WHERE key = ?", [key]))[0].result);
  assert.deepEqual(mv.owed, [[u, pay.escrow, hold.id]]);
  assert.ok(!("fees" in mv) && !("kept" in mv));
  assert.equal((await getQuery("SELECT jackpotId, amount FROM jackpot_rakes WHERE spinId = ?", [`escrow:TNY-${M.id}`])).map((r) => r.amount).join(), "400", "the House: the fee leg only");
  const e = (await h.entries(M, "user_id = ? AND gen = ?", [u, gen]))[0];
  assert.deepEqual([e.state, e.prize], ["spent", pay.escrow], "the entry row as today");
  assert.equal(await h.held(), pay.escrow);
  assert.equal(await total(), t0);
});

test("2: a guaranteed buy-in with a gone winner - the present legs in ONE spend (tny:<m>:overlay), incentives down by O - Y only; the gone leg a budget item; back -> its own spend; a terminal refusal -> the next try under :a1", async () => {
  await base();
  const t0 = await total(), inc0 = await h.incentives();
  const M = await h.schedule({ buyin: 1000, guarantee: 20000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(4, 8));
  const { u, gen } = await finalTwoGone(M);
  assert.ok(["settled", "done"].includes(M.status), "settled at once: " + M.status);
  assert.equal(M.finish.overlay.amount, 16000);
  assert.equal(M.finish.overlay.state, "paid");
  const Y = M.finish.payouts.find((p) => p.user_id === u && p.gen === gen).overlay;
  assert.ok(Y > 0);
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].key, `tny:${M.id}:overlay`);
  assert.equal(stub.calls[0].legs.reduce((s, l) => s + l.amount, 0), 16000 - Y, "the present legs only");
  assert.ok(stub.calls[0].legs.every((l) => l.userId !== u));
  assert.equal(inc0 - (await h.incentives()), 16000 - Y, "the gone leg was never spent");
  const okey = `tny:${M.id}:overlay:${u}:${gen}`;
  let row = (await book("key = ?", [okey]))[0];
  assert.deepEqual([row.held, row.grp, row.amount, row.kind, row.type, row.state], ["budget", "roomgames", Y, "overlay", "tournament guarantee", "owed"]);
  assert.equal((await h.entries(M, "user_id = ? AND gen = ?", [u, gen]))[0].overlay_due, Y, "overlay_due stays until it is paid");
  assert.deepEqual(M.finish.overlay.owed, [{ user_id: u, gen, amount: Y, key: okey }]);
  assert.equal(await total(), t0);
  // back, but the budget refuses it for good: the refusal is recorded under the item's key, the item stays owed with attempt 1
  await back(u);
  stub.terminal = "E_BUDGET_REFUSED";
  await later(10 * 60e3 + 1);
  row = (await book("key = ?", [okey]))[0];
  assert.deepEqual([row.state, row.attempt, row.code], ["owed", 1, "E_BUDGET_REFUSED"]);
  assert.equal(stub.calls[stub.calls.length - 1].key, okey);
  stub.terminal = null;
  const before = await h.bal(u);
  await later(10 * 60e3 + 1);
  row = (await book("key = ?", [okey]))[0];
  assert.equal(row.state, "paid");
  assert.equal(stub.calls[stub.calls.length - 1].key, `${okey}:a1`, "the next try took a new key");
  assert.deepEqual(stub.calls[stub.calls.length - 1].legs.map((l) => [l.userId, l.amount, l.reason]), [[u, Y, "tournament guarantee"]]);
  assert.equal(await h.bal(u), before + Y);
  assert.equal(inc0 - (await h.incentives()), 16000, "the whole overlay spent - once");
  const e = (await h.entries(M, "user_id = ? AND gen = ?", [u, gen]))[0];
  assert.deepEqual([e.overlay, e.overlay_due], [Y, 0]);
  for (let i = 0; i < 3; i++) await later(10 * 60e3 + 1);
  assert.equal(await h.bal(u), before + Y, "paid once");
  assert.equal(await total(), t0);
});

test("3: a freeroll whose winner is gone: no escrow at all; the gone leg owed (budget); the rest paid", async () => {
  await base();
  const t0 = await total(), inc0 = await h.incentives();
  const M = await h.schedule({ buyin: 0, guarantee: 20000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(8, 12));
  const { u, gen } = await finalTwoGone(M);
  assert.ok(["settled", "done"].includes(M.status));
  assert.equal(await h.held(), 0, "no holds");
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM escrow_holds WHERE ref = ?", [`TNY-${M.id}`]))[0].n, 0);
  const Y = M.finish.payouts.find((p) => p.user_id === u && p.gen === gen).overlay;
  const rows = await book();
  assert.deepEqual(rows.map((r) => [r.key, r.held, r.amount]), [[`tny:${M.id}:overlay:${u}:${gen}`, "budget", Y]]);
  assert.equal(inc0 - (await h.incentives()), 20000 - Y);
  assert.equal(await total(), t0);
});

test("4: the start with a gone registrant starts on its tick (no per-tick error), the entry refunded-owed; below the minimum it is cancelled at once with that entry owed", async () => {
  await base();
  const t0 = await total();
  const M = await h.schedule({ buyin: 1000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(12, 15));
  const gu = P()[14].uid;
  const hid = (await h.entries(M, "user_id = ?", [gu]))[0].hold_id;
  await gone(gu);
  const lines = await capture(async () => { await h.toStart(M); for (let i = 0; i < 20; i++) await later(250); });
  assert.equal(M.status, "running", "started on its tick");
  assert.equal(lines.filter((l) => /\[mtt\].*(tick|cancel failed)/.test(l) || /\[casino\] mtt:/.test(l)).length, 0, lines.filter((l) => /tick|failed/.test(l)).slice(0, 3).join("\n"));
  const e = (await h.entries(M, "user_id = ?", [gu]))[0];
  assert.deepEqual([e.state, e.refund_key], ["refunded", `tny:${M.id}:${gu}:refund:1`]);
  assert.equal((await getQuery("SELECT state FROM escrow_holds WHERE id = ?", [hid]))[0].state, "held", "its entry hold stays held");
  assert.deepEqual((await book()).map((r) => [r.key, r.kind, r.held, r.hid, r.amount, r.type]), [[`tny:${M.id}:${gu}:refund:1`, "refund", "escrow", hid, 1100, "tournament refund"]]);
  assert.equal(await total(), t0);
  // below the minimum: cancelled at once - the others refunded, the gone entry owed
  const M2 = await h.schedule({ buyin: 1000, min_entries: 3, max_entries: 20 });
  await h.reg(M2, P().slice(15, 18));
  const g2 = P()[17].uid;
  await gone(g2);
  await h.toStart(M2);
  assert.equal(M2.status, "cancelled", "cancelled at once");
  assert.deepEqual([await h.bal(P()[15].uid), await h.bal(P()[16].uid)], [1000000, 1000000]);
  assert.equal((await book("holder = ?", [M2.id])).map((r) => r.key).join(), `tny:${M2.id}:${g2}:refund:1`);
  assert.equal(await total(), t0);
});

test("5: an admin's cancel of a running one and the owner's void of one stuck finishing, each with a gone entrant: completes; the gone refund owed", async () => {
  await base();
  const t0 = await total();
  const M = await h.schedule({ buyin: 1000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(18, 21));
  await h.toStart(M);
  assert.equal(M.status, "running");
  const gu = P()[19].uid;
  await gone(gu);
  const r = await svc.locked(() => MT.admin("cancel", h.admin, M, { confirm: true, reason: "test" }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual([r.refunds, r.total, r.owed], [3, 2200, 1]);
  assert.equal(M.status, "cancelled");
  assert.deepEqual([await h.bal(P()[18].uid), await h.bal(P()[20].uid)], [1000000, 1000000]);
  assert.equal((await book("holder = ?", [M.id])).map((x) => x.key).join(), `tny:${M.id}:${gu}:refund:1`);
  // stuck finishing (an old build's refused settle - here a crash inside the finish's transaction), then voided by the owner
  const M2 = await h.schedule({ buyin: 1000, min_entries: 2, max_entries: 20 });
  await h.reg(M2, P().slice(21, 24));
  const g2 = P()[22].uid;
  await h.toStart(M2);
  svc.S.hooks.crash = "mtt:finish:in-tx";
  await h.drive(M2, { policy: h.allIn(), until: (m) => m.status === "finishing" && m.finish && m.finish.tries >= 1 });
  svc.S.hooks.crash = null;
  await gone(g2);
  const v = await svc.locked(() => MT.admin("void", h.admin, M2, { confirm: true, reason: "stuck test" }));
  assert.ok(v.ok, JSON.stringify(v));
  assert.equal(v.owed, 1);
  assert.equal(M2.status, "cancelled");
  assert.equal((await book("holder = ?", [M2.id])).map((x) => x.key).join(), `tny:${M2.id}:${g2}:refund:1`);
  assert.equal(await total(), t0);
});

test("6: the owner cancels a budget item - nothing moves (incentives keep Y), overlay_due 0, audited; another one redirected - paid from the budget to the named account", async () => {
  await base();
  const t0 = await total();
  const M = await h.schedule({ buyin: 1000, guarantee: 20000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(24, 28));
  await h.toStart(M);
  await h.drive(M, { policy: h.policy(0.6, 1), until: (m) => m.live_n <= 2 || m.status !== "running" });
  const two = await h.entries(M, "state = 'playing'");
  await gone(two[0].user_id);
  await gone(two[1].user_id);                          // both paid places gone: two budget items
  await h.drive(M, { policy: h.allIn(), until: ended });
  assert.ok(["settled", "done"].includes(M.status), "settled at once: " + M.status);
  const items = await book("held = 'budget'");
  assert.equal(items.length, 2);
  const inc1 = await h.incentives();
  const OB = require(path.join(h.repo, "casino", "owedbook"));
  const owner = { userId: "ad", username: "ada" };
  const [a, b] = items;
  let r = await svc.OW.act("writeoff", owner, { table: M.id, item: OB.itemId(a), amount: a.amount, idem: "owedstall-mtt-1", reason: "account purged for good" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(r.message, /stays in the incentive budget/);
  assert.equal(await h.incentives(), inc1, "nothing moved");
  assert.equal((await book("key = ?", [a.key]))[0].state, "written_off");
  assert.equal((await h.entries(M, "user_id = ?", [a.uid]))[0].overlay_due, 0);
  const au = (await getQuery("SELECT detail, reason FROM admin_audit WHERE action = 'casino_owed'")).map((x) => Object.assign(JSON.parse(x.detail), { reason: x.reason }));
  assert.equal(au.length, 1);
  assert.deepEqual([au[0].op, au[0].game, au[0].table, au[0].amount, au[0].outcome, au[0].reason], ["writeoff", "mtt", M.id, a.amount, "done", "account purged for good"]);
  const w = P()[29];
  const wb = await h.bal(w.uid);
  r = await svc.OW.act("redirect", owner, { table: M.id, item: OB.itemId(b), amount: b.amount, idem: "owedstall-mtt-2", to: w.username, reason: "member's new account" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(await h.bal(w.uid), wb + b.amount);
  assert.equal(inc1 - (await h.incentives()), b.amount, "paid from the incentive budget");
  const last = stub.calls[stub.calls.length - 1];
  assert.match(last.key, new RegExp(`^${b.key}:redirect:[0-9a-f]{12}$`));
  assert.deepEqual(last.legs.map((l) => [l.userId, l.amount, l.reason]), [[w.uid, b.amount, "tournament guarantee"]]);
  assert.equal((await book("key = ?", [b.key]))[0].state, "redirected");
  assert.equal(await total(), t0, "conserved (the cancelled share is still in the pool)");
});

test("7: deploy restart - a tournament left 'finishing' by a refused settle (the old build's state) finishes at the first boot", async () => {
  await base();
  const t0 = await total();
  const M = await h.schedule({ buyin: 1000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(0, 3));
  await h.toStart(M);
  svc.S.hooks.crash = "mtt:finish:in-tx";             // the settle refused (rolled back) - what 1.99apr did for a gone payee
  await h.drive(M, { policy: h.allIn(), until: (m) => m.status === "finishing" && m.finish && m.finish.tries >= 1 });
  svc.S.hooks.crash = null;
  const plan = await h.entries(M, "state = 'playing'");
  await gone(plan[0].user_id);                          // the winner's account is gone
  const mtts = await h.restart();
  const M2 = mtts.get(M.id);
  await later(60e3 + 1);                                // (MTT.RETRY_MS: the finish's retry clock)
  assert.ok(["settled", "done"].includes(M2.status), M2.status);
  assert.equal((await book()).filter((r) => r.uid === plan[0].user_id && r.kind === "prize").length, 1);
  assert.equal(await total(), t0);
});

test("8: review money-1 - a budget item whose account is back while the budget service can't answer (remaining() throws) is tried again on the owed clock: once, not every 250 ms tick, one log line; paid once the service answers", async () => {
  await base();
  const t0 = await total();
  const OB = require(path.join(h.repo, "casino", "owedbook"));
  const M = await h.schedule({ buyin: 0, guarantee: 20000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(8, 12));
  const { u, gen } = await finalTwoGone(M);
  const okey = `tny:${M.id}:overlay:${u}:${gen}`;
  let row = (await book("key = ?", [okey]))[0];
  assert.equal(row.held, "budget");
  await later(1000);                                    // (announced)
  await back(u);
  const remaining = stub.remaining;
  let asked = 0;
  stub.remaining = async () => { asked += 1; throw Object.assign(new Error("the economy settings can't be read"), { code: "E_CFG_MISSING" }); };
  let lines;
  try {
    row = (await book("key = ?", [okey]))[0];
    h.NOW = Math.max(h.NOW, Number(row.next) - 1);
    lines = await capture(async () => { for (let i = 0; i < 40; i++) await later(250); });      // 10 s of 250 ms ticks
  } finally { stub.remaining = remaining; }
  row = (await book("key = ?", [okey]))[0];
  assert.equal(asked, 1, "asked once - not on every tick");
  assert.deepEqual([row.state, row.tries, row.code], ["owed", 1, "E_CFG_MISSING"]);
  assert.ok(Number(row.next) > h.NOW, "the next try is on the owed clock");
  assert.equal(OB.due(h.NOW), false);
  const owedLines = lines.filter((l) => /\[casino\] owed/.test(l));
  assert.ok(owedLines.length <= 1, "one line at most:\n" + owedLines.join("\n"));
  // the service answers again: paid by its own key at the next try, once
  const before = await h.bal(u), Y = row.amount;
  await later(10 * 60e3 + 1);
  assert.equal((await book("key = ?", [okey]))[0].state, "paid");
  assert.equal(await h.bal(u), before + Y);
  assert.equal(stub.calls[stub.calls.length - 1].key, okey);
  assert.equal(await total(), t0);
});

test("9: review tests-1 (stall S6) - an admin's refund of a registered entry whose account is gone (unregister -> refundEntryInTx): ok, its refund owed in the entry hold; paid by its own key when the account is back", async () => {
  await base();
  const t0 = await total();
  const M = await h.schedule({ buyin: 1000, min_entries: 2, max_entries: 20 });
  await h.reg(M, P().slice(0, 3));
  const list = await h.entries(M);
  const gu = list[1].user_id, hid = list[1].hold_id;
  await gone(gu);
  const r = await svc.locked(() => MT.admin("refund", h.admin, M, { n: 2 }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.owed, 1100);
  const rk = `tny:${M.id}:${gu}:refund:1`;
  assert.deepEqual((await book()).map((x) => [x.key, x.game, x.holder, x.kind, x.held, x.hid, x.amount, x.type, x.state]),
                   [[rk, "mtt", M.id, "refund", "escrow", hid, 1100, "tournament refund", "owed"]]);
  assert.equal((await getQuery("SELECT state FROM escrow_holds WHERE id = ?", [hid]))[0].state, "held", "its entry hold stays held");
  const e = (await h.entries(M, "user_id = ?", [gu]))[0];
  assert.deepEqual([e.state, e.refund_key], ["refunded", rk]);
  assert.equal(M.reg_n, 2);
  assert.deepEqual([await h.bal(list[0].user_id), await h.bal(list[2].user_id)], [1000000 - 1100, 1000000 - 1100], "the others stay registered");
  assert.equal(await total(), t0);
  await back(gu);
  const before = await h.bal(gu);
  await later(10 * 60e3 + 1);
  assert.equal((await book("key = ?", [rk]))[0].state, "paid");
  assert.equal((await getQuery("SELECT state FROM escrow_holds WHERE id = ?", [hid]))[0].state, "refunded");
  assert.equal(await h.bal(gu), before + 1100);
  for (let i = 0; i < 2; i++) await later(10 * 60e3 + 1);
  assert.equal(await h.bal(gu), before + 1100, "paid once");
  assert.equal(await total(), t0);
});
