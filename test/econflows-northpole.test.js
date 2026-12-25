// 1.99apv north pole: the holiday heist on the daily PAT flows (econflows.js), opened on December 25 and closed when January 5 is over: thirteen
// New York days with jobs, a month and a year ending in between, a crew forming over New Year's midnight, and the closing sweep on another
// day than the opening - every day by itself and all of them together at 0. Among them one New York day with everything the event does -
// the Fed's mint and grant, the buy-ins, the loot at the door and on a bail, a payout that never arrived, a called-off lobby (the buy-ins
// went back before they reached the vault), the gear (the ordinary heist_gear route), the closing sweep - in the shapes Pepe and
// fed/service.js send. Nothing is left unexplained: R = 0, no category off, no flow unknown, no wallet row unclassified.
// Both ways a sweep can be sent (one move with two legs, or a :out / :in pair) and a move Pepe left without a name are covered.
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-northpole.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "econflows-northpole-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.ECONFLOWS_JOB = "0";
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const FX = require(path.join(__dirname, "fixtures", "econflows-prod-shape"));
const EF = require(path.join(repo, "econflows"));
const R = require(path.join(repo, "econflows-rules"));
const P = require(path.join(repo, "pools"));
const PAGE = require(path.join(repo, "public", "js", "admin-econflows.js"));
const at = FX.at, sqlTs = FX.sqlTs;

const OPEN = "2026-12-25", DAY = "2027-01-04", LAST = "2027-01-05", DAY2 = "2027-01-06", DAY3 = "2027-01-07";
const dayAfter = (d) => new Date(Date.parse(d + "T12:00:00Z") + 86400000).toISOString().slice(0, 10);
const DAYS = [];
for (let d = OPEN; d <= DAY3; d = dayAfter(d)) DAYS.push(d);
const EVE = "2026-12-31", NEWYEAR = "2027-01-01";
const LOOT = (d) => 100000 + Number(d.slice(8));
let n = 0, left = 0;
async function T(user, type, points, ms, bonus) {
  const id = `np-${++n}`;
  await runQuery("INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES (?, ?, ?, ?, ?)", [id, user, bonus ? "bonus win" : type, points, sqlTs(ms)]);
  if (bonus) await runQuery("INSERT INTO bonus_winners (bonusId, type, userId, transactionId, amount, timestamp) VALUES (?, ?, ?, ?, ?, ?)", [`npb-${n}`, type, user, id, points, sqlTs(ms)]);
  await runQuery("UPDATE users SET points_balance = points_balance + ? WHERE userId = ?", [points, user]);
}
async function MV(key, { kind = "move", flow = null, why = null, via = "pepe" }, legs, ms) {
  await runQuery("INSERT INTO pool_moves (key, kind, flow, why, via, ts, net, legs, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
                 [key, kind, flow, why === null ? flow : why, via, ms, legs.reduce((s, l) => s + l[1], 0), JSON.stringify(legs)]);
  for (let i = 0; i < legs.length; i++) {
    const [p, a] = legs[i];
    const cur = (await getQuery("SELECT balance FROM pools WHERE key = ?", [p]))[0];
    const after = (cur ? cur.balance : 0) + a;
    await runQuery("INSERT INTO pool_move_legs (move_key, i, pool, amount, after, ts) VALUES (?, ?, ?, ?, ?, ?)", [key, i, p, a, after, ms]);
    await runQuery("INSERT INTO pools (key, label, balance, updated) VALUES (?, NULL, ?, 0) ON CONFLICT(key) DO UPDATE SET balance = excluded.balance", [p, after]);
  }
}
const day = async (d) => (await EF.serve({ from: d, to: d })).days[0];
const clean = (d) => assert.deepEqual([d.recon.residual, d.recon.by_cat, d.recon.unmapped_flows, d.recon.unclassified, d.recon.supply.gap],
                                      [0, [], { n: 0, amount: 0 }, { n: 0, cr: 0, dr: 0 }, 0]);

test.before(async () => {
  await FX.build({ runQuery, getQuery });
  await EF.init();
  EF._setWarn(() => {});
  EF._setClock(() => Date.parse("2027-01-09T20:00:00Z"));
  // the Fed: mint 20M into the Reserve, grant it to the pool (fed/service.js: a :in leg, then a :out / :in pair)
  await MV("fedmint-northpole-2026-mint:in", { flow: "fed-mint", via: "fed" }, [["reserve", 20000000]], at(OPEN, 17));
  await MV("fedgrant-northpole-2026-grant:out", { flow: "reserve fund", via: "fed" }, [["reserve", -20000000]], at(OPEN, 17, 1));
  await MV("fedgrant-northpole-2026-grant:in", { flow: "reserve fund", via: "fed" }, [["northpole", 20000000]], at(OPEN, 17, 1));
  // a job every evening of the other days: two in, one away with the haul (100,000 + the day of the month)
  for (const d of DAYS.filter((x) => x <= LAST && x !== DAY)) {
    for (const u of ["u1", "u2"]) await T(u, "heist-buyin", -1000, at(d, 20));
    await MV(`pv-np-${d}-in`, { flow: "heist buy-ins" }, [["northpole", 2000]], at(d, 20, 3));
    await MV(`pv-np-${d}-out`, { flow: "heist loot" }, [["northpole", -LOOT(d)]], at(d, 20, 14));
    await T("u1", "heist-vault", LOOT(d), at(d, 20, 14), true);
  }
  // a crew that forms over New Year's midnight: two buy-ins charged on the 31st, one on the 1st, all booked when it sets off at 0:01:10 - as
  // two moves through the real /api/pools/move code, the older one with the time of its last charge
  await T("u1", "heist-buyin", -1000, at(EVE, 23, 58, 50));
  await T("u2", "heist-buyin", -1000, at(EVE, 23, 59, 40));
  await T("u3", "heist-buyin", -1000, at(NEWYEAR, 0, 0, 15));
  await P.init();
  await P._setMeta("live", true);
  P._forgetLive();
  const real = Date.now;
  Date.now = () => at(NEWYEAR, 0, 1, 10);
  try {
    for (const [key, amount, charged] of [["npin-t-ny-y", 2000, at(EVE, 23, 59, 40)], ["npin-t-ny", 1000, at(NEWYEAR, 0, 0, 15)]]) {
      const r = await P.move({ key, legs: [["northpole", amount]], flow: "heist buy-ins", why: "heist buy-ins", chargedAt: charged / 1000 });
      assert.equal(r.ok, true, JSON.stringify(r));
    }
  } finally { Date.now = real; }
  await MV("pv-np-ny-out", { flow: "heist loot" }, [["northpole", -400000]], at(NEWYEAR, 0, 14));
  await T("u3", "heist-vault", 400000, at(NEWYEAR, 0, 14), true);
  // the last job is still under way when January 5 ends: its loot is paid on the 6th, then the vault is swept
  for (const u of ["u1", "u3"]) await T(u, "heist-buyin", -1000, at(LAST, 23, 50));
  await MV("pv-np-end-in", { flow: "heist buy-ins" }, [["northpole", 2000]], at(LAST, 23, 53));
  await MV("pv-np-end-out", { flow: "heist loot" }, [["northpole", -90000]], at(DAY2, 0, 4));
  await T("u3", "heist-vault", 90000, at(DAY2, 0, 4), true);
  // the gear, routed like all heist gear
  await T("u1", "heist-gear", -2500, at(DAY, 10));
  await MV("charge:np-gear-1", { kind: "charge", flow: "heist_gear", why: "heist-gear" }, [["fortknox", 1250], ["room:pad-a", 1250]], at(DAY, 10));
  // a called-off lobby: the buy-ins never reached the vault
  await T("u3", "heist-buyin", -1000, at(DAY, 11));
  await T("u3", "heist-refund", 1000, at(DAY, 11, 3));
  // a job: three buy-ins, one bails with a haul, one gets through the door, one payout never arrives and goes back
  for (const u of ["u1", "u2", "u3"]) await T(u, "heist-buyin", -1000, at(DAY, 12));
  await MV("pv-np-buy", { flow: "heist buy-ins" }, [["northpole", 3000]], at(DAY, 12, 2));
  await MV("pv-np-bail", { flow: "heist loot" }, [["northpole", -120000]], at(DAY, 12, 10));
  await T("u1", "heist-bail", 120000, at(DAY, 12, 10), true);
  await MV("pv-np-door", { flow: "heist loot" }, [["northpole", -640000]], at(DAY, 12, 14));
  await T("u2", "heist-vault", 640000, at(DAY, 12, 14), true);
  await MV("pv-np-lost", { flow: "heist loot" }, [["northpole", -50000]], at(DAY, 12, 14, 5));
  await MV("pv-np-back", { flow: "heist loot returned" }, [["northpole", 50000]], at(DAY, 12, 14, 9));
  // the sweep on the 6th as one keyed move (a rest the day after that as a pair)
  left = (await getQuery("SELECT balance FROM pools WHERE key = 'northpole'"))[0].balance;
  await MV("northpole-2026-sweep", { flow: "northpole sweep" }, [["northpole", -(left - 243000)], ["reserve", left - 243000]], at(DAY2, 0, 5));
  await MV("northpole-2026-t1-sweep:out", { flow: "northpole sweep" }, [["northpole", -243000]], at(DAY3, 9, 30));
  await MV("northpole-2026-t1-sweep:in", { flow: "northpole sweep" }, [["reserve", 243000]], at(DAY3, 9, 30));
});

test("every day from the opening to the day after the close reconciles by itself: over the month, the year and the last job past midnight", async () => {
  let open = 0;
  for (const dd of DAYS) {
    const d = await day(dd);
    assert.equal(d.day || dd, dd);
    clean(d);
    const np = d.vaults.northpole;
    assert.equal(np.open, open, `${dd}: opens with what the day before closed with`);
    open = np.close;
    assert.equal(d.recon.mints || 0, dd === OPEN ? 20000000 : 0, `${dd}: minted once, on the opening day`);
    const grant = np.rows.filter((r) => r[3] === "reserve fund").map((r) => [r[0], r[2], r[4], r[5]]);
    assert.deepEqual(grant, dd === OPEN ? [["vault", "policy", 20000000, 0]] : [], `${dd}: the grant is the Reserve's, never the players'`);
  }
  assert.equal(open, 0, "nothing stays behind");
});

test("a crew that forms over midnight: each buy-in counts on the day it left the wallet, in the vault too", async () => {
  const buyins = async (dd) => { const d = await day(dd); clean(d); return d.vaults.northpole.rows.find((r) => r[3] === "heist buy-ins")[4]; };
  assert.deepEqual([await buyins(EVE), await buyins(NEWYEAR)], [2000 + 2000, 2000 + 1000]);
});

test("the whole event as one range: every PAT that came out of the vault went to a player or back to the Reserve", async () => {
  const s = await EF.serve({ from: OPEN, to: DAY3 });
  assert.equal(s.days.length, 14);
  assert.deepEqual(s.days.map((d) => d.recon.residual), DAYS.map(() => 0));
  const sum = (flow, i) => s.days.reduce((t, d) => t + ((d.vaults.northpole.rows.filter((r) => r[3] === flow)).reduce((x, r) => x + r[i], 0)), 0);
  assert.equal(20000000 + sum("heist buy-ins", 4) + sum("heist loot returned", 4), sum("heist loot", 5) + sum("northpole sweep", 5));
  assert.equal(sum("northpole sweep", 5), left);
});

test("the whole North Pole day reconciles: buy-ins, loot, a bail, a returned payout, a refund, the gear - 0 unexplained", async () => {
  const d = await day(DAY);
  clean(d);
  const np = d.vaults.northpole;
  assert.equal(np.close - np.open, 3000 - 120000 - 640000);
  const by = Object.fromEntries(np.rows.map((r) => [`${r[0]}/${r[3]}`, [r[2], r[4], r[5]]]));
  assert.deepEqual(by["players/heist buy-ins"], ["heists", 3000, 0]);
  assert.deepEqual(by["players/heist loot"], ["heists", 0, 810000]);
  assert.deepEqual(by["players/heist loot returned"], ["heists", 50000, 0]);
  assert.equal(np.rows.length, 3, JSON.stringify(np.rows));
  assert.ok(!d.recon.mints, "no mint on this day");
  assert.equal(d.players.tot.net, -2500 - 3000 + 760000, "what the players spent on gear and buy-ins against what they got away with");
});

test("the sweep is vault to vault: it is no player's and it is no unknown flow, sent as one move or as a pair", async () => {
  const cls = R.flowCat("northpole sweep");
  assert.deepEqual([cls.cat, cls.cp, cls.known], ["policy", "vault", true]);
  for (const [dd, amt] of [[DAY2, left - 243000], [DAY3, 243000]]) {
    const d = await day(dd);
    clean(d);
    assert.deepEqual(d.vaults.northpole.rows.filter((r) => r[3] !== "heist loot").map((r) => [r[0], r[2], r[3], r[4], r[5]]), [["vault", "policy", "northpole sweep", 0, amt]]);
    assert.equal(d.players.tot.net, dd === DAY2 ? 90000 : 0, "only the last job's loot is a player's");
  }
  assert.equal((await getQuery("SELECT balance FROM pools WHERE key = 'northpole'"))[0].balance, 0);
});

test("the vault has a name of its own on the flows page, next to the other vaults heists rob", () => {
  assert.match(R.holderLabel("northpole"), /^🎅 .*North Pole/);
  assert.equal(R.HOLDERS.northpole.side, "vault");
  assert.equal(R.UNTAGGED.pools.northpole, "players", "a move Pepe left without a name is the players', as for the casino vault and Fort Knox");
  const src = fs.readFileSync(path.join(repo, "public", "js", "admin-econflows.js"), "utf8");
  for (const v of ["ORDER", "CANON"]) {
    const list = src.slice(src.indexOf(`var ${v} = [`), src.indexOf("];", src.indexOf(`var ${v} = [`)));
    assert.ok(list.includes("'northpole'"), `${v} places it`);
  }
  assert.ok(PAGE, "the page script loads");
});
