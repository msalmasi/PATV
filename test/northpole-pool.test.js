// 1.99apv north pole: the vault of the holiday heist (pool "northpole"), end to end on the real services:
//   * "does this site know the pool?" - /api/fed/bot/state says which pools take a grant, BEFORE Pepe mints anything
//   * mint (into the Reserve) -> grant (Reserve -> northpole), both keyed: a replay moves nothing, a second key would be a second grant
//   * grants only: no Fed loan into it, no mint straight into it, and it is never one of the Treasury's vaults
//   * the buy-ins, the loot, a called-off payout and the closing sweep are plain pool moves: nothing is created or lost on the way
//   * the name on the supply page, its layer, and the grant's row on the admin page
//   * twelve days of it: counted once in the supply, in the right layer, over the turn of the year; the Fed's and the vaults' daily, weekly and
//     Monday runs plan the same whether it is full or empty
//   * /api/pools/move takes charged_at for a heist's buy-ins and nothing else: booked at that second only when a New York midnight lies
//     between, at most 20 minutes ago, never ahead of now
//   NODE_PATH=G:/PATV/node_modules node --test test/northpole-pool.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "northpole-pool-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.SECRET_KEY = "test-secret";
process.env.DB_BACKUP_DIR = path.join(tmp, "backups");
const express = require("express");
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const P = require(path.join(repo, "pools"));
const ES = require(path.join(repo, "econstore"));
const CC = require(path.join(repo, "capital", "core"));
const C = require(path.join(repo, "policy", "core"));
const E = require(path.join(repo, "policy", "engines"));
const A = require(path.join(repo, "policy", "apply"));
const F = require(path.join(repo, "fed", "service"));
const SL = require(path.join(repo, "supplylayers"));

const M = 1000000;
const T0 = Date.UTC(2026, 11, 26, 18, 0) / 1000;               // fixed: never the real clock
F._setClock(() => T0 * 1000);
C._setClock(() => T0 * 1000);
const POOLS = { reserve: 7 * M, bank: 3 * M, mm: 1 * M, fortknox: 5 * M, heist: 1 * M, incentives: 4 * M, vaultfloat: 0 };
const sha = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const supply = async () => (await getQuery("SELECT COALESCE(SUM(points_balance),0) AS w FROM users"))[0].w + (await A.base());

let base, server, opn = 0;
const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.assign({ password: "bot" }, body)) })
  .then(async (r) => ({ status: r.status, body: await r.json() }));
const op = (name, args, opKey) => post("/api/fed/bot/op", { op: name, op_key: opKey || `np-${name}-${++opn}`, args }).then((r) => r.body);
const MINT = { amount: 20 * M, policy: "admin", key: "northpole-2026-mint", dest: "reserve", reason: "the North Pole heist's one-off grant", actor: "boss" };
const GRANT = { key: "northpole-2026-grant", pool: "northpole", amount: 20 * M, reason: "the North Pole heist's vault", actor: "boss", ack_floor: true };

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, level INTEGER DEFAULT 0, created_at TEXT, casino_banned INTEGER DEFAULT 0)`);
  await runQuery("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT, type TEXT, points INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, counterparty TEXT)");
  await runQuery("CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)");
  await runQuery("CREATE TABLE supply_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), pools TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
  await runQuery("INSERT INTO users (userId, username, password, points_balance, camfrogUsername) VALUES ('u1', 'alice', 'x', 100000, 'alice')");
  await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount) VALUES ('seed', 's', NULL, ?)", [20 * M]);
  await runQuery("INSERT INTO supply_snapshot (id, pools) VALUES (1, '[]')");
  await P.init();
  await require(path.join(repo, "funding")).init();
  await P._setMeta("enabled", true);
  const payload = JSON.stringify({ v: 1, source: "pepe", pools: POOLS, docs: {}, routes: {}, econ_cfg: {}, econ_cfg_log: [], catalog: {} });
  await P.importFromPepe({ key: "pc-np-test", payload, digest: sha(payload),
                           totals: { sum: Object.values(POOLS).reduce((t, v) => t + v, 0), count: Object.keys(POOLS).length, per_pool: POOLS } });
  await CC.init();
  await CC.putDoc("vaults", { v: { house: { total: 10 * M, holders: { protocol: 10 * M }, basis: 8 * M }, bank: { total: 3 * M, holders: { protocol: 3 * M }, basis: 3 * M },
                                   mm: { total: 1 * M, holders: { protocol: 1 * M }, basis: 1 * M } }, auto: { total: 0, holders: {} }, queue: {}, epochs: [], seq: 0, inited: 1, insured: [] });
  await CC.setMeta("live", true);
  CC.forgetLive();
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  const deps = { isBotToken: (t) => t === "bot", addUser: (req, res, next) => next() };
  P.register(app, deps);
  ES.register(app, deps);
  require(path.join(repo, "policy", "scheduler")).register(app, deps);
  F.register(app, deps);
  server = app.listen(0);
  base = "http://127.0.0.1:" + server.address().port;
  await post("/api/policy/bot/config", { cfg: { econ_cfg: Object.assign({}, E.DEFAULTS, { fed_floor: 50 * M, fed_ceiling: 150 * M, mintcap_total: 100 * M, mintcap_loan: -1,
    fedloan_cap: 10 * M, heist_cap_mode: "fixed", fortknox_cap: 15 * M, room_vault_cap: 50 * M }), consts: E.CONSTS, flags: { layers: true, tr_live: true }, tz: "America/New_York", journal: [], days_done: [] } });
  const x = { v: 1, fed_mints: {}, fed_grants: {}, fed_loans: {}, fed_loan_repaid: {}, flash_repaid: {}, fed_loan_seq: 0 };
  await F.setMeta("enabled", true);
  const p = JSON.stringify(x);
  const r = await post("/api/fed/admin/import", { key: "fc-np-1", payload: p, digest: sha(p), totals: F.totalsOf(x) });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
});
test.after(() => server && server.close());

test("Pepe can tell BEFORE he mints that this site takes the grant: /api/fed/bot/state lists the pools a grant may go to", async () => {
  const st = (await post("/api/fed/bot/state", {})).body;
  assert.equal(st.live, true);
  assert.ok(Array.isArray(st.fund_pools) && st.fund_pools.includes("northpole"), JSON.stringify(st.fund_pools));
  // every listed pool really is one a grant takes, and one that isn't listed is refused
  for (const p of st.fund_pools) {
    const r = await op("grant", { key: `np-probe-${p}`, pool: p, amount: 999 * M, reason: "only asking, too much for the Fed", ack_floor: true });
    assert.ok(["E_FED_SHORT", "E_POOL_CAP"].includes(r.code), `${p}: ${JSON.stringify(r)}`);
  }
  assert.equal((await op("grant", { key: "np-probe-other", pool: "southpole", amount: 1, reason: "there is no such pool here", ack_floor: true })).code, "E_POOL");
});

test("a grant's pool is a word of the list: a list, an object or a word every object knows is refused", async () => {
  const s0 = await supply();
  let i = 0;
  for (const pool of [["northpole"], { toString: "northpole" }, "constructor", "toString", "__proto__", "hasOwnProperty", " northpole", "Northpole", true, null, 0]) {
    const r = await op("grant", { key: `np-odd-pool-${++i}`, pool, amount: 1000, reason: "not one of the pools a grant takes", ack_floor: true });
    assert.deepEqual([r.ok, r.code], [false, "E_POOL"], JSON.stringify(pool));
  }
  assert.equal(await supply(), s0);
});

test("grants only: no mint straight into it, no Fed loan to it", async () => {
  const s0 = await supply();
  let r = await op("mint", Object.assign({}, MINT, { key: "np-mint-wrong", dest: "northpole" }));
  assert.equal(r.ok, false);
  assert.equal(r.code, "E_DEST");
  r = await op("loan_open", { vault: "northpole", amount: 1 * M, reason: "a loan to Santa's vault, no" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "E_LOAN");
  assert.equal(await P.balance("northpole"), 0);
  assert.equal(await supply(), s0);
});

test("the mint lands in the Reserve, the grant moves exactly that into Santa's vault; a replay of either moves nothing more", async () => {
  const s0 = await supply(), fed0 = await P.balance("reserve");
  assert.equal((await op("grant", GRANT)).code, "E_FED_SHORT", "never opens unfunded: the Reserve can't pay it yet");
  assert.equal((await op("mint", MINT)).ok, true);
  assert.equal(await P.balance("reserve"), fed0 + 20 * M);
  let r = await op("grant", Object.assign({}, GRANT, { ack_floor: false }));
  assert.equal(r.code, "E_FLOOR_ACK", "below its floor the Reserve wants the second confirm, like every grant");
  r = await op("grant", GRANT, "grant-northpole-2026-grant");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.rec.conserved, true);
  assert.equal(await P.balance("northpole"), 20 * M);
  assert.equal(await P.balance("reserve"), fed0, "the Reserve ends where it began");
  // replayed: the same request, and the same grant under a fresh request key (Pepe restarted)
  assert.equal((await op("grant", GRANT, "grant-northpole-2026-grant")).ok, true);
  assert.equal((await op("grant", GRANT)).dup, true);
  assert.equal((await op("mint", MINT)).dup, true);
  assert.equal(await P.balance("northpole"), 20 * M);
  assert.equal(await P.balance("reserve"), fed0);
  assert.equal(await supply(), s0 + 20 * M, "minted once");
});

test("the names: Santa's vault on the supply page, in the layer of the other vaults heists rob; the grant's row on the admin page", async () => {
  const row = (await P.supplyRows([])).find((x) => x.key === "vault:northpole");
  assert.equal(row.amount, 20 * M);
  assert.match(row.label, /^🎅 Santa's vault/);
  assert.equal(SL.layerOf("vault:northpole"), SL.layerOf("vault:fortknox"));
  assert.equal(SL.layerOf("vault:northpole"), "incentive");
  const view = await ES.adminView();
  const g = view.fed_journal.find((x) => x.id === "grant:northpole-2026-grant");
  assert.deepEqual([g.amount, g.pool, g.state, g.reason], [20 * M, "northpole", "done", GRANT.reason]);
});

test("the supply counts the vault once, whatever Pepe's own list still says about it, in the layer of the other heist vaults", async () => {
  const total = (rows) => rows.reduce((t, r) => t + r.amount, 0);
  const plain = await P.supplyRows([]);
  // Pepe pushes his pools too: his copy of the vault (any age, any amount) is dropped for the site's row
  const both = await P.supplyRows([{ key: "vault:northpole", label: "Santa", amount: 19 * M }, { key: "vault:reserve", label: "Fed", amount: 1 }]);
  assert.deepEqual(both.filter((r) => r.key === "vault:northpole").map((r) => r.amount), [20 * M]);
  assert.equal(total(both), total(plain));
  assert.equal(total(plain), (await P.total()).amount, "the site's rows are the pools, no more");
  const layers = SL.group(both);
  assert.equal(total(layers), total(both));
  assert.equal(layers.find((l) => l.key === "incentive").amount, total(both.filter((r) => ["vault:incentives", "vault:fortknox", "vault:heist", "vault:northpole"].includes(r.key))));
});

test("the Fed's and the vaults' runs never see it: the epoch, the daily run and the Monday points run plan the same with 20M in the vault as with none", async () => {
  const GA = require(path.join(repo, "policy", "gather"));
  const did = "2026-12-28", eid = "2026-W53", mon = Date.UTC(2026, 11, 28, 4, 0) / 1000;
  const plans = async () => {
    const i = [await GA.epoch(mon, eid), await GA.daily(mon, did), await GA.monetary(mon, did, true)];
    return { inputs: i, plans: [E.planEpoch(i[0]), E.planDaily(i[1]), E.planMonetary(i[2])] };
  };
  const full = await plans();
  assert.ok(full.inputs.every((x) => x.pools.reserve > 0 && !("northpole" in x.pools)), "no input names the vault");
  assert.ok(full.plans.every((p) => p.legs.length > 0), "real plans, each with something to move: " + JSON.stringify(full.plans.map((p) => p.legs.length)));
  assert.equal(await P.balance("northpole"), 20 * M);
  await runQuery("UPDATE pools SET balance = 0 WHERE key = 'northpole'");
  const empty = await plans();
  await runQuery("UPDATE pools SET balance = ? WHERE key = 'northpole'", [20 * M]);
  assert.deepEqual(empty, full);
  assert.ok(full.plans.every((p) => !JSON.stringify(p).includes("northpole")), "and no leg goes there or comes from there");
});

test("the daily supply record over the turn of the year: the 20M is minted once, on the day it was, and January starts from what's there", async () => {
  const SH = require(path.join(repo, "supplyhistory")), EP = require(path.join(repo, "econpage"));
  const day = (d) => Date.parse(d + "T18:00:00Z");
  const supplyOf = (vault, wallets) => {
    const rows = [{ key: "wallets", label: "w", amount: wallets }, { key: "vault:reserve", label: "r", amount: 80 * M }, ...(vault ? [{ key: "vault:northpole", label: "n", amount: vault }] : [])];
    return { total: rows.reduce((t, r) => t + r.amount, 0), circulating: wallets, rows, layers: SL.group(rows) };
  };
  const mint = { "2026-12-25": { admin: 20 * M } };
  const mon = (month, minted) => SH.cleanMonetary({ band: { fed: 80 * M, floor: 25 * M, ceiling: 150 * M, action: "hold" }, mints: mint, mtd: { admin: { minted, cap: 50 * M } }, month });
  try {
    for (const [d, vault, wallets, m] of [["2026-12-24", 0, 400 * M, ["2026-12", 0]], ["2026-12-25", 20 * M, 400 * M, ["2026-12", 20 * M]], ["2026-12-31", 9 * M, 411 * M, ["2026-12", 20 * M]],
                                          ["2027-01-01", 8 * M, 412 * M, ["2027-01", 0]], ["2027-01-06", 0, 420 * M, ["2027-01", 0]]]) {
      SH._setClock(() => day(d));
      await SH.record(supplyOf(vault, wallets), mon(...m));
    }
    const rows = Object.fromEntries((await getQuery("SELECT day, total, layers, mints, mtd_inflation_pct AS pct FROM supply_history ORDER BY day")).map((r) => [r.day, r]));
    assert.deepEqual(Object.values(rows).map((r) => (JSON.parse(r.mints || "{}").admin || 0)), [0, 20 * M, 0, 0, 0], "one day has it, however often Pepe repeats his list");
    assert.equal(JSON.parse(rows["2026-12-31"].layers).incentive, 9 * M);
    assert.deepEqual([rows["2026-12-31"].total, rows["2027-01-01"].total, rows["2027-01-06"].total], [500 * M, 500 * M, 500 * M], "what leaves the vault is in the wallets: the total doesn't move");
    assert.deepEqual([rows["2026-12-31"].pct, rows["2027-01-01"].pct, rows["2027-01-06"].pct], [4.1667, 0, 0], "December grew by the grant, January didn't");
    const live = await EP.live({ patSupply: async () => supplyOf(0, 420 * M) });
    assert.equal(live.month.minted, 20 * M, "/economy: minted in the last 30 days, once");
  } finally { SH._setClock(null); }
});

test("a day at the North Pole on the pools: buy-ins in, loot out, a payout returned, what's left swept back - once", async () => {
  const start = await P.balance("northpole"), fed0 = await P.balance("reserve"), all0 = await A.base();
  const mv = (key, legs, why) => post("/api/pools/move", { key, legs, flow: why, why }).then((r) => r.body);
  assert.equal((await mv("pv-np-1", [["northpole", 3000]], "heist buy-ins")).ok, true);
  assert.equal((await mv("pv-np-2", [["northpole", -650000]], "heist loot")).ok, true);
  assert.equal((await mv("pv-np-3", [["northpole", 50000]], "heist loot returned")).ok, true);
  const left = start + 3000 - 650000 + 50000;
  assert.equal(await P.balance("northpole"), left);
  const over = await mv("pv-np-4", [["northpole", -(left + 1)]], "heist loot");
  assert.equal(over.ok, false, "it never pays more than it holds");
  const sweep = () => mv("northpole-2026-sweep", [["northpole", -left], ["reserve", left]], "northpole sweep");
  assert.equal((await sweep()).ok, true);
  assert.equal((await sweep()).ok, true, "asked again after a lost answer");
  assert.equal(await P.balance("northpole"), 0);
  assert.equal(await P.balance("reserve"), fed0 + left);
  assert.equal(await A.base(), all0 + 3000 - 650000 + 50000, "the pools moved by the buy-ins and the loot alone");
  assert.equal((await P.supplyRows([])).some((x) => x.key === "vault:northpole"), false, "an empty vault is no row on the supply page");
});

test("/economy: a tile for Santa's vault while it holds something, none before the event and after it closed", async () => {
  const econ = (pools) => require("ejs").renderFile(path.join(repo, "views", "economy.ejs"), { user: null, treasury: null, roomVaults: null, ogBase: "http://t",
    live: { supply: { total: 5e8, circulating: 5e8, burned: { total: 0 }, layers: [] }, pools, fed: 8e7, band: { floor: 5e7, ceiling: 15e7 }, incentives: { balance: 1e7, budgets: {}, remaining: {}, share: null },
            fortknox: 9e6, history: [], month: { minted: 0, burned: 0, change: 0 } } }, { views: [path.join(repo, "views")] });
  const on = await econ({ "vault:northpole": 12345678 });
  const tile = on.slice(on.indexOf("🎅"), on.indexOf("🎅") + 300);
  assert.match(tile, /Santa(&#39;|')s vault<\/b><span class="v">12\.3M<\/span><small>what the holiday heist at the North Pole robs<\/small>/);
  for (const p of [{}, { "vault:northpole": 0 }]) assert.doesNotMatch(await econ(p), /🎅/);
});

test("charged_at: a heist's buy-ins are booked on the New York day they were charged, everything else now", async () => {
  const real = Date.now;
  const MID = Date.parse("2027-01-01T05:00:00Z");              // New Year in New York
  let t = MID + 95e3, n = 0;
  const leg = async (charged_at, over = {}) => {
    const key = `np-back-${++n}`;
    const r = await post("/api/pools/move", Object.assign({ key, legs: [["northpole", 2000]], flow: "heist buy-ins", why: "heist buy-ins", charged_at }, over));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const l = (await getQuery("SELECT l.ts, m.ts AS mts FROM pool_move_legs l JOIN pool_moves m ON m.key = l.move_key WHERE l.move_key = ? ORDER BY l.i", [key]))[0];
    assert.equal(l.ts, l.mts, "the move and its leg say the same");
    return l.ts;
  };
  Date.now = () => t;
  try {
    const before = MID / 1000 - 40;
    assert.equal(await leg(before), before * 1000, "charged 40 s before midnight");
    assert.equal(await leg(before + 0.9), before * 1000);
    assert.equal(await leg(MID / 1000 + 10), t, "charged on the same day: booked now");
    assert.equal(await leg(undefined), t);
    for (const bad of [0, -5, "1798779560", true, [before], null, 1e30, before * 1000, t / 1000 + 60]) assert.equal(await leg(bad), t, JSON.stringify(bad));
    assert.equal(await leg(before, { flow: "heist loot returned" }), t, "no other flow");
    assert.equal(await leg(before, { flow: undefined }), t);
    assert.equal(await leg(before, { legs: [["northpole", 2000], ["reserve", 500], ["northpole", -100]] }), t, "never when PAT leaves a pool");
    assert.equal(await leg(before, { kind: "admin" }), t);
    t = before * 1000 + 20 * 60000;
    assert.equal(await leg(before), before * 1000, "20 minutes ago");
    t += 1000;
    assert.equal(await leg(before), t, "longer than that: the day's books are about to close");
    assert.equal((await getQuery("SELECT updated FROM pools WHERE key = 'northpole'"))[0].updated, t, "the pool's own clock is always now");
  } finally { Date.now = real; }
});
