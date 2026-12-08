// test/fixtures/econflows-prod-shape.js — 1.99app econ flows: a synthetic database in the SHAPE of fourteen New York days of the
// live economy (2026-11-21 .. 2026-12-04), for test/econflows.test.js. Amounts only: each total of the 14-day evidence (wallet types,
// pool moves, House rows, stash moves) is spread over the days (remainders on the last day), with generic ids (u1.., room:pad-a,
// room:pad-b, gang:g1, market:94 ..). Nothing here names a real account, pad or gang.
//
// The main window balances on every day except 11-27: the heist buy-ins on the wallets are 250 PAT more than the casino vault /
// Fort Knox took (the evidence's untagged heist moves) - R = -250 for the range, by_cat = heists alone.
// Before the window (October) are the cutovers (pools 10-11, stashes 10-11, lotto 10-13, escrow 10-15 / rollback 10-16 /
// re-import 10-17, gangs 10-20, capital 10-21) and small scenarios the tests read on their own days:
//   10-11 the pools import (book)                 10-15..10-17 an escrow hold imported, returned, re-imported
//   10-24 a summer cut-off leg at 04:00:00.000Z   10-25 a flash claim + its House prize, a wheel reseed claim, a house_adjust
//   10-25/26 a queued claim paid the next day; a dropped (queued 9) claim
//   10-27 claim + undo (row deleted); a player claim settled on 10-28
//   10-29 the wallet overrides (Room Wars, an escrow-typed credit with a bonus row, an unlinked escrow-typed debit, a keyed refund)
//   10-30 a move with an unmapped flow; the room-payout rule pairing the pads' payout excess with a same-day gang credit
//         (gc-rw-*, "room payout: gang")
//   11-01 / 11-02 rows around the 25-hour fall-back day; the 50M bounty hold (created 11-01, refunded on 11-26)
//   11-08 / 11-12 a gang's deposit and disband (its pools row is deleted by the test)    11-14 a turf-inbox leg Pepe spilled to the vaults
//   11-15 mic challenge prizes (prize holds) next to a room payout                        11-16 Pepe's House adjusts for heist buy-ins / loot
// The window's gang moves use Pepe's real key shapes: gc-rw-<tx>:<leg> credits, gd-rw-<tx>:<leg> debits (Room Wars upkeep: the
// gang-upkeep rule).
"use strict";

const DAYS = [];
function ny0(day) {
  const [y, m, d] = day.split("-").map(Number);
  for (const h of [4, 5, 3, 6]) {
    const t = Date.UTC(y, m - 1, d, h);
    const f = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
    if (f(t) === day && f(t - 1) !== day) return t;
  }
  return Date.UTC(y, m - 1, d, 5);
}
for (let i = 0; i < 14; i++) DAYS.push(new Date(Date.UTC(2026, 10, 21 + i)).toISOString().slice(0, 10));
/** ms of New York day `d` (an index into DAYS, or a date) at hh:mm:ss New York time */
const at = (d, hh, mm = 0, ss = 0) => ny0(typeof d === "number" ? DAYS[d] : d) + ((hh * 60 + mm) * 60 + ss) * 1000;
const sqlTs = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
/** total -> n parts (floor), the remainder on the last */
function sp(total, n = 14) {
  const b = Math.floor(total / n);
  const out = new Array(n).fill(b);
  out[n - 1] = total - b * (n - 1);
  return out;
}

const USERS = [["u1", "player-one"], ["u2", "player-two"], ["u3", "player-three"], ["u4", "player-four"], ["u5", "player-five"], ["u6", "player-six"]];

async function schema(run) {
  const T = [
    `CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, class TEXT DEFAULT 'pleb', points_balance INTEGER DEFAULT 0)`,
    `CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT NOT NULL, type TEXT NOT NULL, points INTEGER NOT NULL,
       timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, counterparty TEXT, note TEXT)`,
    `CREATE TABLE bonus_winners (bonusId TEXT PRIMARY KEY, type TEXT NOT NULL, userId TEXT NOT NULL, transactionId TEXT NOT NULL,
       amount INTEGER NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE wheel_spins (spinId TEXT PRIMARY KEY, userId TEXT, type TEXT, result TEXT, payout INTEGER, transactionId TEXT,
       timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE jackpot_rakes (jackpotId TEXT PRIMARY KEY, spinId TEXT, userId TEXT, amount INTEGER NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE pools (key TEXT PRIMARY KEY, label TEXT, balance INTEGER NOT NULL DEFAULT 0, updated INTEGER, CHECK (balance >= 0))`,
    `CREATE TABLE pool_moves (key TEXT PRIMARY KEY, kind TEXT NOT NULL, flow TEXT, why TEXT, via TEXT, ts INTEGER NOT NULL, net INTEGER NOT NULL DEFAULT 0,
       legs TEXT NOT NULL, result TEXT)`,
    "CREATE INDEX pool_moves_ts ON pool_moves (ts)",
    `CREATE TABLE pool_move_legs (move_key TEXT NOT NULL, i INTEGER NOT NULL, pool TEXT NOT NULL, amount INTEGER NOT NULL, after INTEGER, ts INTEGER NOT NULL,
       PRIMARY KEY (move_key, i))`,
    "CREATE INDEX pool_move_legs_pool ON pool_move_legs (pool, ts)",
    "CREATE TABLE pools_meta (key TEXT PRIMARY KEY, value TEXT)",
    `CREATE TABLE turf_inbox (key TEXT PRIMARY KEY, route_key TEXT NOT NULL, i INTEGER NOT NULL, flow TEXT, dest TEXT NOT NULL, amount INTEGER NOT NULL,
       item_sink TEXT, room TEXT, payer TEXT, base INTEGER, created INTEGER NOT NULL, applied_at INTEGER)`,
    `CREATE TABLE stashes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, balance INTEGER NOT NULL DEFAULT 0, staked INTEGER NOT NULL DEFAULT 0,
       earned INTEGER NOT NULL DEFAULT 0, created REAL, closed REAL, updated INTEGER, CHECK (balance >= 0))`,
    `CREATE TABLE stash_moves (key TEXT PRIMARY KEY, stash_id TEXT, kind TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, staked_delta INTEGER NOT NULL DEFAULT 0,
       login TEXT, user_id TEXT, txid TEXT, via TEXT, ts INTEGER NOT NULL, result TEXT)`,
    "CREATE TABLE stash_meta (key TEXT PRIMARY KEY, value TEXT)",
    `CREATE TABLE escrow_holds (id TEXT PRIMARY KEY, key TEXT UNIQUE, ref TEXT, kind TEXT, login TEXT, username TEXT, user_id TEXT NOT NULL,
       amount INTEGER NOT NULL, reason TEXT, cp TEXT, state TEXT NOT NULL DEFAULT 'held', created INTEGER NOT NULL, done_at INTEGER, done_key TEXT,
       txid TEXT, via TEXT, CHECK (amount > 0))`,
    `CREATE TABLE escrow_moves (key TEXT PRIMARY KEY, op TEXT NOT NULL, ref TEXT, ts INTEGER NOT NULL, amount INTEGER NOT NULL DEFAULT 0, via TEXT, result TEXT)`,
    "CREATE INDEX escrow_moves_ts ON escrow_moves (ts)",
    "CREATE TABLE escrow_meta (key TEXT PRIMARY KEY, value TEXT)",
    "CREATE TABLE lotto_pot (moveId TEXT PRIMARY KEY, draw INTEGER, amount INTEGER NOT NULL, why TEXT, created INTEGER)",
    "CREATE TABLE lotto_imports (key TEXT PRIMARY KEY, result TEXT, created INTEGER)",
    `CREATE TABLE pat_route_intents (key TEXT PRIMARY KEY, user_id TEXT, username TEXT, amount INTEGER NOT NULL, flow TEXT NOT NULL, room TEXT,
       payer TEXT, item_sink TEXT, reason TEXT, txid TEXT, created INTEGER NOT NULL, routed_at INTEGER)`,
    `CREATE TABLE reserve_claims (claimId TEXT PRIMARY KEY, flow TEXT NOT NULL, userId TEXT, type TEXT, amount INTEGER NOT NULL,
       created DATETIME DEFAULT CURRENT_TIMESTAMP, settled INTEGER DEFAULT 0, queued INTEGER DEFAULT 0, paid_at INTEGER, meta TEXT)`,
    "CREATE INDEX reserve_claims_queue ON reserve_claims (queued, created)",
    "CREATE TABLE gang_ops (key TEXT PRIMARY KEY, gid TEXT, op TEXT NOT NULL, actor_key TEXT, via TEXT, ts INTEGER NOT NULL, result TEXT)",
    "CREATE TABLE gangs (gid TEXT PRIMARY KEY, name TEXT NOT NULL, tag TEXT NOT NULL)",
    "CREATE TABLE gangs_meta (key TEXT PRIMARY KEY, value TEXT)",
    "CREATE TABLE capital_meta (key TEXT PRIMARY KEY, value TEXT)",
    "CREATE TABLE bot_credit_log (ref TEXT PRIMARY KEY, ts INTEGER, endpoint TEXT, userId TEXT, type TEXT, amount INTEGER, source TEXT, outcome TEXT)",
    `CREATE TABLE incentive_spends (key TEXT PRIMARY KEY, eid TEXT NOT NULL, grp TEXT, flow TEXT NOT NULL, amount INTEGER NOT NULL, vault TEXT, dest_kind TEXT,
       dest_ref TEXT, user_id TEXT, room TEXT, actor TEXT, status TEXT NOT NULL, code TEXT, why TEXT, via TEXT, ts INTEGER NOT NULL, req_sha TEXT, result TEXT)`,
    `CREATE TABLE auto_escrow (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, login TEXT, amount INTEGER NOT NULL,
       kind TEXT, source TEXT, earned_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'held', done_at INTEGER, done_key TEXT,
       claimed_by TEXT, dest TEXT)`,
    "CREATE TABLE rooms_registry (room_id TEXT PRIMARY KEY, slug TEXT NOT NULL, title TEXT)",
  ];
  for (const s of T) await run(s);
}

/**
 * Build the fixture into the current dbUtils database. -> {days, users, txids, roomKeys, gangKeys, walletTypes, claimIds, ...} for
 * the tests (the privacy test checks none of these reach an answer).
 */
async function build({ runQuery: run }) {
  await schema(run);
  const out = { days: DAYS, users: USERS, txids: [], walletTypes: new Set(), roomKeys: ["room:pad-a", "room:pad-b", "room:user:u3"], gangKeys: ["gang:g1"],
                claimIds: [] };
  const bal = new Map(USERS.map(([u]) => [u, 2000000000]));
  const pool = new Map();
  let nTx = 0, nBon = 0, nRake = 0, nRow = 0;
  // the three tables with no timestamp index are written at the end in time order (rowids follow time, as on the live site)
  const later = { transactions: [], bonus_winners: [], jackpot_rakes: [] };
  const T = async (user, type, points, ms, id) => {
    const txid = id || `tx-${String(++nTx).padStart(6, "0")}`;
    later.transactions.push([ms, ++nRow, "INSERT INTO transactions (transactionId, userId, type, points, timestamp) VALUES (?, ?, ?, ?, ?)", [txid, user, type, points, sqlTs(ms)]]);
    bal.set(user, bal.get(user) + points);
    out.txids.push(txid);
    out.walletTypes.add(type);
    return txid;
  };
  const BW = async (user, subType, points, ms) => {
    const txid = await T(user, "bonus win", points, ms);
    later.bonus_winners.push([ms, ++nRow, "INSERT INTO bonus_winners (bonusId, type, userId, transactionId, amount, timestamp) VALUES (?, ?, ?, ?, ?, ?)",
                              [`bw-${++nBon}`, subType, user, txid, points, sqlTs(ms)]]);
    out.walletTypes.add(subType);
    return txid;
  };
  const RK = async (jid, spinId, amount, ms) => {
    later.jackpot_rakes.push([ms, ++nRow, "INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount, timestamp) VALUES (?, ?, NULL, ?, ?)",
                              [jid || `jr-${++nRake}`, spinId, amount, sqlTs(ms)]]);
  };
  const SPIN = (id) => run("INSERT INTO wheel_spins (spinId, userId, type, result) VALUES (?, 'u1', 'public', 'SETTLED')", [id]);
  const MV = async (key, { kind = "move", flow = null, why = null, via = "pepe", result = null } = {}, legs, ms) => {
    await run("INSERT INTO pool_moves (key, kind, flow, why, via, ts, net, legs, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
              [key, kind, flow, why === null ? flow : why, via, ms, legs.reduce((s, l) => s + l[1], 0), JSON.stringify(legs), result ? JSON.stringify(result) : null]);
    for (let i = 0; i < legs.length; i++) {
      const [p, a] = legs[i];
      pool.set(p, (pool.get(p) || 0) + a);
      await run("INSERT INTO pool_move_legs (move_key, i, pool, amount, after, ts) VALUES (?, ?, ?, ?, ?, ?)", [key, i, p, a, pool.get(p), ms]);
    }
  };
  const stash = new Map([["1", 0], ["2", 0]]);
  const SM = async (key, sid, kind, amount, ms, { txid = null, via = null, result = null } = {}) => {
    await run("INSERT INTO stash_moves (key, stash_id, kind, amount, txid, via, ts, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              [key, sid, kind, amount, txid, via, ms, JSON.stringify(result || { ok: true })]);
    if (!(result && result.to_wallet)) stash.set(sid, stash.get(sid) + amount);
  };
  const HOLD = (id, { ref, amount, user = "u1", txid, created, via = "site", key = null, state = "held", done_at = null, done_key = null }) =>
    run(`INSERT INTO escrow_holds (id, key, ref, kind, user_id, username, amount, state, created, done_at, done_key, txid, via)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, key || `hold:${id}`, ref, /^[A-Za-z]+/.exec(ref)[0].toUpperCase(), user, "fixture", amount, state, created, done_at, done_key, txid || null, via]);
  const EM = (key, op, ref, ts, result, amount = 0) =>
    run("INSERT INTO escrow_moves (key, op, ref, ts, amount, via, result) VALUES (?, ?, ?, ?, ?, 'pepe', ?)", [key, op, ref, ts, amount, JSON.stringify(result || {})]);
  const CLAIM = (id, flow, type, amount, createdMs, { settled = 1, queued = 0, paid_at = null } = {}) => {
    out.claimIds.push(id);
    return run("INSERT INTO reserve_claims (claimId, flow, userId, type, amount, created, settled, queued, paid_at) VALUES (?, ?, 'u1', ?, ?, ?, ?, ?, ?)",
               [id, flow, type, amount, sqlTs(createdMs), settled, queued, paid_at]);
  };
  const LP = (id, amount, ms) => run("INSERT INTO lotto_pot (moveId, draw, amount, why, created) VALUES (?, 1, ?, 'fixture', ?)", [id, amount, ms]);
  const META = (table, key, v) => run(`INSERT OR REPLACE INTO ${table} (key, value) VALUES (?, ?)`, [key, JSON.stringify(v)]);

  // ── before the window: the cutovers ──
  await RK("seed-1", "bot:seed", 30000000, Date.parse("2026-10-01T12:00:00Z"));
  const imp = Date.parse("2026-10-11T15:00:00Z");
  await MV("import:pools-k1", { kind: "import", flow: "cutover", why: "pools moved from Pepe" },
           [["reserve", 60000000], ["incentives", 20000000], ["fortknox", 15000000], ["heist", 3000000], ["bank", 20000000], ["mm", 12000000],
            ["likeness", 1000], ["bingo", 10], ["room:pad-a", 20000000], ["room:pad-b", 5000000], ["room:user:u3", 40000]], imp);
  await META("pools_meta", "imported", { key: "pools-k1", at: imp });
  await META("stash_meta", "imported", { at: imp + 3600000, total: 60000000, count: 2 });
  await MV("import:gangs-k1", { kind: "import", flow: "gangs-cutover", why: "gang treasuries moved from Pepe" }, [["gang:g1", 3000000]], Date.parse("2026-10-20T15:00:00Z"));
  await META("gangs_meta", "imported", { key: "gangs-k1", at: Date.parse("2026-10-20T15:00:00Z") });
  await MV("import:capital-k1", { kind: "import", flow: "capital-cutover", why: "market pots moved from Pepe" },
           [["market:94", 1100000], ["market:95", 90000], ["market:92", 50000]], Date.parse("2026-10-21T15:00:00Z"));
  await META("capital_meta", "imported", { key: "capital-k1", at: 0 });             // the release window reset (capital/service.js): at 0
  await run("INSERT INTO lotto_imports (key, result, created) VALUES ('lotto-k1', '{}', ?)", [Date.parse("2026-10-13T15:00:00Z")]);
  await LP("import:lotto-k1", 5000000, Date.parse("2026-10-13T15:00:00Z"));
  await run("INSERT INTO pools (key, label, balance, updated) VALUES ('chalhold', NULL, 0, 0)");   // imported at 0: no leg ever (opens stay right)
  // the escrow: imported 10-15 (a hold from September), rolled back 10-16, re-imported 10-17 (its old row moved aside)
  const e1 = Date.parse("2026-10-15T15:00:00Z"), e2 = Date.parse("2026-10-16T15:00:00Z"), e3 = Date.parse("2026-10-17T15:00:00Z");
  await EM("import:esc-k1", "import", "cutover", e1, { ok: true }, 70000);
  await EM("rollback:esc-r1", "rollback", "rollback", e2, { ok: true }, 70000);
  await EM("import:esc-k2", "import", "cutover", e3, { ok: true }, 70000);
  await HOLD("h7~" + e3, { ref: "W7", amount: 70000, user: "u4", created: Date.parse("2026-09-01T12:00:00Z"), via: "import", key: null, state: "returned",
                           done_at: e2, done_key: "rollback:esc-r1" });
  await run("UPDATE escrow_holds SET key = NULL WHERE id = ?", ["h7~" + e3]);
  await HOLD("h7", { ref: "W7", amount: 70000, user: "u4", created: Date.parse("2026-09-01T12:00:00Z"), via: "import", key: "import:esc-k2:h7" });
  await META("escrow_meta", "imported", { key: "esc-k2", at: e3 });
  await META("escrow_meta", "rollbacks", [{ key: "esc-r1", at: e2 }]);
  for (const [u, name] of USERS) await run("INSERT INTO users (userId, username, class) VALUES (?, ?, ?)", [u, name, u === "u5" ? "Admin" : u === "u6" ? "Staff" : "pleb"]);
  await run("INSERT INTO rooms_registry (room_id, slug, title) VALUES ('pad-a', 'pad-a', 'Pad A')");
  await run("INSERT INTO gangs (gid, name, tag) VALUES ('g1', 'Fixture Gang', 'FX')");

  // ── October scenarios (their own days) ──
  // 10-24: a summer cut-off leg at exactly 04:00:00.000Z (New York midnight in EDT) is the new day
  await MV("cap:vt:vt90", { kind: "capital", flow: "vaults", why: "auto rebalance", via: "capital" }, [["bank", -1000], ["mm", 1000]], Date.parse("2026-10-24T04:00:00.000Z"));
  // 10-25: a flash claim + its House prize (the House pays the whole prize; the Fed lends it the gap) - counted once
  await SPIN("sf1");
  await T("u1", "Wager: Gold Spin", -5000, at("2026-10-25", 10));
  await RK("sf1-stake", "sf1", 5000, at("2026-10-25", 10));
  await T("u1", "Reward: Gold Spin", 300000, at("2026-10-25", 10, 1));
  await RK("sf1-prize", "sf1", -300000, at("2026-10-25", 10, 1));
  await CLAIM("cf-flash", "flash:house:wheel", "wheel prize", 3000, at("2026-10-25", 10, 1), { settled: 0 });
  await MV("fedloan-9:out", { flow: "vault fed loan", via: "fed" }, [["reserve", -3000]], at("2026-10-25", 10, 2));
  await RK("fed-fedloan-9:in", "fed:vault fed loan", 3000, at("2026-10-25", 10, 2));
  // the wheel reseed claim: the Reserve -> the House, no players flow
  await RK("sf1-reseed", "sf1", 100000, at("2026-10-25", 10, 3));
  await CLAIM("cf-reseed", "wheel_shortfall", "wheel jackpot reseed", 100000, at("2026-10-25", 10, 3));
  await MV("claim:cf-reseed", { kind: "settle", flow: "wheel_shortfall", why: "website claim", via: "site" }, [["reserve", -100000]], at("2026-10-25", 10, 4));
  // house_adjust: the House returns 20,000 to the Reserve
  await RK("adm-1", "admin:x1", -20000, at("2026-10-25", 11));
  await CLAIM("cf-hadj", "house_adjust", "admin", -20000, at("2026-10-25", 11));
  await MV("claim:cf-hadj", { kind: "settle", flow: "house_adjust", why: "website claim", via: "site" }, [["reserve", 20000]], at("2026-10-25", 11, 1));
  // 10-25 / 10-26: a queued grant paid the next day (counts from paid_at); a dropped one never counts
  await CLAIM("cf-q1", "incentives:levelup", "Level-up reward (Lv 3)", 25000, at("2026-10-25", 12), { settled: 1, queued: 0, paid_at: at("2026-10-26", 12) });
  await T("u2", "Level-up reward (Lv 3)", 25000, at("2026-10-26", 12), "iq-cf-q1");
  await MV("claim:cf-q1", { flow: "levelup" }, [["incentives", -25000]], at("2026-10-26", 12, 5));
  await CLAIM("cf-q9", "incentives:levelup", "Level-up reward (Lv 4)", 25000, at("2026-10-25", 12), { settled: 0, queued: 9 });
  // 10-27: claim:<id> + claim:<id>:undo, the claim row deleted (undoClaim) - dropped
  await MV("claim:cf-undo", { flow: "achievements" }, [["incentives", -30000]], at("2026-10-27", 9));
  await MV("claim:cf-undo:undo", { kind: "settle", flow: "achievements", why: "undo achievements (credit failed)", via: "site" }, [["incentives", 30000]], at("2026-10-27", 9, 1));
  // 10-27 -> 10-28: a player claim settled the next day (in flight across the midnight)
  await CLAIM("cf-late", "incentives:achievements", "Achievement: Late One", 40000, at("2026-10-27", 18));
  await T("u2", "Achievement: Late One", 40000, at("2026-10-27", 18));
  await MV("claim:cf-late", { flow: "achievements" }, [["incentives", -40000]], at("2026-10-28", 10));
  // 10-29: the wallet overrides
  await T("u3", "room-wars", 10000, at("2026-10-29", 9));                               // Room Wars: Pepe's bonds -> pepe
  await BW("u3", "Duel winnings", 5000, at("2026-10-29", 9, 1));                        // an escrow-typed credit with a bonus row -> pepe
  await T("u3", "brawl-stake", -7000, at("2026-10-29", 9, 2));                         // an unlinked escrow-typed debit -> pepe
  const wTx = await T("u3", "wager-stake", -8000, at("2026-10-29", 9, 3));
  await HOLD("s-w5", { ref: "W5", amount: 8000, user: "u3", txid: wTx, created: at("2026-10-29", 9, 3), state: "refunded", done_at: at("2026-10-29", 9, 4), done_key: "rf-w5" });
  const rTx = await T("u3", "arena-refund", 8000, at("2026-10-29", 9, 4));             // a keyed refund txid -> within (escrow), not pepe
  await EM("rf-w5", "refund", "W5", at("2026-10-29", 9, 4), { ok: true, hid: "s-w5", amount: 8000, txid: rTx });
  // 10-30: an unmapped flow; the room-payout rule pairing (a pad's payout excess with the recipe's same-day gang slice: Pepe's
  // Room Wars key shape gc-rw-<tx>:<leg>, flow "room payout: gang")
  await MV("zz-1", { flow: "xyz" }, [["reserve", 1000]], at("2026-10-30", 9));
  await T("u4", "💸 room payout (regulars' share) p/pad-a", 30000, at("2026-10-30", 10));
  await MV("rv-pad-a-p30:out", { flow: "room payouts" }, [["room:pad-a", -50000]], at("2026-10-30", 10));
  await MV("g:gc-rw-rc-2026-10-30-pad-a-d:1", { kind: "gang", flow: "room payout: gang", why: "room wars" }, [["gang:g1", 20000]], at("2026-10-30", 11));
  await run("INSERT INTO gang_ops (key, gid, op, via, ts) VALUES ('gc-rw-rc-2026-10-30-pad-a-d:1', 'g1', 'move', 'pepe', ?)", [at("2026-10-30", 11)]);
  // 10-31: Pepe's own House adjustment (the showdown bullseye) named by its bot_credit_log row; a charge whose route intent is
  // routed after midnight, and one whose turf-inbox leg is applied after midnight (both in flight across 11-01 00:00)
  await RK("bx-1", "bot:5f0c2d9e-0000-4000-8000-000000000001", -5000, at("2026-10-31", 20));
  await run("INSERT INTO bot_credit_log (ref, ts, endpoint, userId, type, amount, source, outcome) VALUES ('vl:bx-1', ?, 'jackpot-adjust', NULL, 'house', -5000, 'showdown-bullseye', 'ok')",
            [at("2026-10-31", 20) + 400]);
  await T("u2", "showdown-bullseye", 5000, at("2026-10-31", 20));
  await T("u1", "command-say", -1000, at("2026-10-31", 22));
  await run("INSERT INTO pat_route_intents (key, amount, flow, created, routed_at) VALUES ('ri-k9', 1000, 'say', ?, ?)", [at("2026-10-31", 22), at("2026-11-01", 1)]);
  await MV("rt-ri-k9-0", { flow: "say" }, [["fortknox", 1000]], at("2026-11-01", 1));
  await T("u1", "command-roast", -500, at("2026-10-31", 23));
  await run("INSERT INTO turf_inbox (key, route_key, i, flow, dest, amount, created, applied_at) VALUES ('rt-ib-k8-0', 'ib-k8', 0, 'roast', 'turf:biz', 500, ?, ?)",
            [at("2026-10-31", 23), at("2026-11-01", 0, 30)]);
  // 10-31: a pad's mic-challenge prize held - the "chalhold" pool was imported at 0 (no leg ever) and opens right
  await MV("chalhold:c1", { flow: "chalhold", why: "challenge prize held" }, [["room:pad-b", -1000], ["chalhold", 1000]], at("2026-10-31", 12));
  // 10-31: a Reserve top-up of a vault and a v1 protocol dividend are the Treasury's, never staking
  await MV("cap:vt:vt91", { kind: "capital", flow: "vaults", why: "vault top-up", via: "capital" }, [["reserve", -500], ["bank", 500]], at("2026-10-31", 13));
  await MV("cap:vt:div-mm-1793000000", { kind: "capital", flow: "vaults", why: "protocol dividend", via: "capital" }, [["mm", -300], ["reserve", 300]], at("2026-10-31", 13, 1));
  // 11-01 (25 hours) / 11-02: rows at 04:00Z and 04:59:59Z on 11-02 are still 11-01 in New York, 05:00Z is 11-02
  await T("u1", "tip sent", -111, Date.parse("2026-11-02T04:00:00Z"));
  await T("u2", "tip received", 111, Date.parse("2026-11-02T04:00:00Z"));
  await T("u1", "tip sent", -222, Date.parse("2026-11-02T04:59:59Z"));
  await T("u2", "tip received", 222, Date.parse("2026-11-02T04:59:59Z"));
  await T("u1", "tip sent", -333, Date.parse("2026-11-02T05:00:00Z"));
  await T("u2", "tip received", 333, Date.parse("2026-11-02T05:00:00Z"));
  // the 50M bounty: posted 11-01 (held), refunded on 11-26 (in the window)
  const btTx = await T("u4", "bounty-post", -50000000, at("2026-11-01", 12));
  await HOLD("s-bt1", { ref: "BT9", amount: 50000000, user: "u4", txid: btTx, created: at("2026-11-01", 12), state: "refunded", done_at: at(5, 12), done_key: "rf-bt9" });

  // 11-08 / 11-12: a new gang's treasury - a deposit, then the disband (gangs.js deletes the pools row once it is at 0; the test
  // deletes it and recomputes the days)
  await T("u2", "gang-deposit", -400000, at("2026-11-08", 15));
  await MV("g:gdep-g2", { kind: "gang", flow: "gang_deposit", why: "gang-deposit", via: "chat" }, [["gang:g2", 400000]], at("2026-11-08", 15));
  await run("INSERT INTO gang_ops (key, gid, op, via, ts) VALUES ('gdep-g2', 'g2', 'deposit', 'chat', ?)", [at("2026-11-08", 15)]);
  await T("u2", "gang-disband", 400000, at("2026-11-12", 15));
  await MV("g:gdis-g2", { kind: "gang", flow: "gang_disband", why: "gang disband", via: "chat" }, [["gang:g2", -400000]], at("2026-11-12", 15));
  await run("INSERT INTO gang_ops (key, gid, op, via, ts) VALUES ('gdis-g2', 'g2', 'disband', 'chat', ?)", [at("2026-11-12", 15)]);
  out.gangKeys.push("gang:g2");
  // 11-14: a !roast whose whole split went to a turf business (the turf inbox: a charge with no pool legs); Pepe applied the leg
  // and the business spilled it: 45% to the Reserve (a keyed site move under the leg's ref), 55% to the House (a jackpot-adjust)
  await T("u1", "command-roast", -10000, at("2026-11-14", 14));
  await run("INSERT INTO pool_moves (key, kind, flow, why, via, ts, net, legs, result) VALUES ('charge:rt-rs14', 'charge', 'roast', 'command-roast', 'pepe', ?, 0, '[]', NULL)",
            [at("2026-11-14", 14)]);
  await run("INSERT INTO turf_inbox (key, route_key, i, flow, dest, amount, created, applied_at) VALUES ('rt-rt-rs14-0', 'rt-rs14', 0, 'roast', 'turf:biz', 10000, ?, ?)",
            [at("2026-11-14", 14), at("2026-11-14", 14, 2)]);
  await MV("rt-rt-rt-rs14-0-0-1", { flow: "roast", why: "roast" }, [["reserve", 4500]], at("2026-11-14", 14, 2));
  await RK("bx-14", "bot:5f0c2d9e-0000-4000-8000-000000000014", 5500, at("2026-11-14", 14, 2));
  await run("INSERT INTO bot_credit_log (ref, ts, endpoint, userId, type, amount, source, outcome) VALUES ('rt-rt-rt-rs14-0-0-2', ?, 'jackpot-adjust', NULL, 'house', 5500, 'roast', 'ok')",
            [at("2026-11-14", 14, 2) + 300]);
  // 11-15: mic challenge prizes: a hold paid (fund:chalpay, flow "challenge"), a hold returned (chalrel), and the pad's own
  // room payout the same day (the room-payout rule must not take the prize for a room payout)
  await T("u4", "💸 room payout (regulars' share) p/pad-a", 30000, at("2026-11-15", 20));
  await MV("rv-pad-a-p1115:out", { flow: "room payouts" }, [["room:pad-a", -30000]], at("2026-11-15", 20));
  const CH = { flow: "challenge_hold", why: "mic challenge prize held", via: "challenge" };
  await MV("chalhold:c2", CH, [["room:pad-a", -20000], ["chalhold", 20000]], at("2026-11-15", 21));
  await MV("fund:chalpay:c2", { kind: "fund", flow: "challenge", why: "🎤 mic challenge prize p/pad-a" }, [["chalhold", -20000]], at("2026-11-15", 21, 5));
  await T("u2", "🎤 mic challenge prize p/pad-a", 20000, at("2026-11-15", 21, 5));
  await MV("chalhold:c3", CH, [["room:pad-a", -5000], ["chalhold", 5000]], at("2026-11-15", 22));
  await MV("chalrel:c3", Object.assign({}, CH, { why: "mic challenge hold returned" }), [["chalhold", -5000], ["room:pad-a", 5000]], at("2026-11-15", 22, 5));
  // 11-16: Pepe's own House adjusts named by their source: a convoy job's buy-ins go to the House, a job's loot comes out of it
  for (const u of ["u1", "u2", "u3"]) await T(u, "heist-buyin", -5000, at("2026-11-16", 12));
  await RK("bx-16a", "bot:5f0c2d9e-0000-4000-8000-000000000016", 15000, at("2026-11-16", 12, 0, 1));
  await run("INSERT INTO bot_credit_log (ref, ts, endpoint, userId, type, amount, source, outcome) VALUES ('ja-cv16', ?, 'jackpot-adjust', NULL, 'house', 15000, 'heist buy-ins', 'ok')",
            [at("2026-11-16", 12, 0, 1) + 200]);
  await BW("u2", "heist-vault", 8000, at("2026-11-16", 12, 30));
  await RK("bx-16b", "bot:5f0c2d9e-0000-4000-8000-000000000017", -8000, at("2026-11-16", 12, 30));
  await run("INSERT INTO bot_credit_log (ref, ts, endpoint, userId, type, amount, source, outcome) VALUES ('ja-hl16', ?, 'jackpot-adjust', NULL, 'house', -8000, 'heist loot', 'ok')",
            [at("2026-11-16", 12, 30) + 200]);
  // 11-17: Room Wars in Pepe's own shapes (pepe_roomwars._rw_tx_run), every pool back where it started by the end of the day: a
  // police raid (the gang's treasury -> the casino vault), the Most Wanted bounty out of it to the crew, a gang's bond back, a pad's
  // takeover slash in and the gang slice out, a disband's dust and a gone gang's share to the Reserve, a vault leg under the default why
  const GOP = (k, op = "move") => run("INSERT INTO gang_ops (key, gid, op, via, ts) VALUES (?, 'g1', ?, 'pepe', ?)", [k, op, at("2026-11-17", 9)]);
  await MV("g:gd-rw-rw-police-g1-2026-11-17:0", { kind: "gang", flow: "turf", why: "room wars" }, [["gang:g1", -6000]], at("2026-11-17", 9));
  await GOP("gd-rw-rw-police-g1-2026-11-17:0");
  await MV("rw-police-g1-2026-11-17:l1", { flow: "room wars police raid" }, [["heist", 6000]], at("2026-11-17", 9, 0, 1));
  await MV("rw8-bounty:l0", { flow: "room wars bounty" }, [["heist", -6000]], at("2026-11-17", 10));
  await T("u1", "room-war-bounty", 3000, at("2026-11-17", 10, 0, 1));
  await T("u2", "room-war-bounty", 3000, at("2026-11-17", 10, 0, 1));
  await T("u3", "turf-claim", -6000, at("2026-11-17", 10, 5));
  await MV("g:gc-rw-rw9-release:1", { kind: "gang", flow: "room wars", why: "room wars" }, [["gang:g1", 6000]], at("2026-11-17", 11));
  await GOP("gc-rw-rw9-release:1");
  await MV("rv-rw10-takeover:1:in", { flow: "room_war_slash" }, [["room:pad-b", 2000]], at("2026-11-17", 12));
  await MV("rw11-slice:l0:out", { flow: "room gang slice" }, [["room:pad-b", -2000]], at("2026-11-17", 12, 5));
  await MV("rw12-split:l2", { flow: "room wars disband dust" }, [["reserve", 1]], at("2026-11-17", 13));
  await MV("rw13-claim:l1", { flow: "room wars (gang gone)" }, [["reserve", 2000]], at("2026-11-17", 13, 1));
  await MV("rw14-claim:l0", { flow: "room wars" }, [["reserve", -2001]], at("2026-11-17", 13, 2));

  // ── the window: 2026-11-21 .. 12-04 ──
  const daysN = DAYS.length;
  // blackjack (the casino backend: House rows per round net)
  const bj = { "blackjack bet": sp(-279127849), "blackjack double": sp(-31900100), "blackjack split": sp(-10900200), "blackjack insurance": sp(-1300000),
               "blackjack payout": sp(313302252), "blackjack refund (left the table)": sp(200000) };
  const cbjOut = sp(147263161);
  // wheel / roulette / lotto
  const wheelW = { "Wager: Public Spin": sp(-8025000), "Wager: Gold Spin": sp(-6700000) };
  const wheelR = { "Reward: Public Spin": sp(7488162), "Reward: Gold Spin": sp(6263458), "Jackpot Win (partial)": sp(539869) };
  const rl = { "roulette bet": sp(-3856200), "roulette payout": sp(3337000), "roulette refund (undo)": sp(102300), "roulette refund (clear)": sp(52400) };
  const crlOut = sp(1575600);
  const lottoTickets = sp(2790000), lottoPot = sp(1116000);
  const lottoWins = { "lotto-3pb": sp(600000), "lotto-1pb": sp(363000), "lotto-0pb": sp(277500), "lotto-2": sp(203000), "lotto-3": sp(180000), "lotto-2pb": sp(127500) };
  // incentive claims (settled by Pepe under claim:<id> the same day)
  const inc = [["achievements", sp(14705000), (d) => ["u2", "Achievement: Example " + d, false]], ["levelup", sp(5675000), () => ["u2", "Level-up reward (Lv 2)", false]],
               ["new_account", sp(40000), () => ["u3", "Welcome PAT", false]], ["store_heist", sp(137916), () => ["u3", "store-score", true]],
               ["beg", sp(112980), () => ["u3", "beg", true]], ["platform_rewards", sp(29763), () => ["u3", "discord-boost", true]]];
  // room payouts / room games
  const rpA1 = sp(5865029), rpA2 = sp(1309509), rpB = sp(208082), rpExcess = sp(718953, 7);
  const games = [["room games: raffle", "camfrog-raffle", sp(4668477), sp(1630110)], ["room games: mic_hourly", "mic-hourly", sp(2680000), sp(110000)],
                 ["room games: pictionary", "pictionary-win", sp(98000), null]];
  // commands
  const sayFk = sp(4860000), sayPa = sp(3800000);
  const gearFk = sp(2853500), gearPa = sp(2227125), gearPb = sp(260875);
  const voFk = sp(382725), voPa = sp(286500), voLk = sp(72025);
  // heists
  const hbFk = sp(1958000), hbHt = sp(1285000), hlFk = sp(2670441), hlHt = sp(1969568);
  const gwGross = sp(1600147), gwCut = sp(80007);
  const turfIn = sp(718953, 7), turfOut = sp(202803);
  // policy / Pepe transfers
  const fkOver = sp(8503226, 13), topA = sp(15631444), topB = sp(1278472, 6);
  const frPa = sp(462420), frRs = sp(308280);
  const acctDel = sp(732792, 11);
  const tips = sp(392350651);
  const arena = sp(1460000), arenaWin = sp(1419550);
  const stashDep = sp(22090000), stashWd = sp(37028445);
  const lkRel = sp(50710, 10);
  const donations = sp(93000000, 13);
  let seq = 0;
  for (let d = 0; d < daysN; d++) {
    // blackjack
    let net = 0;
    for (const [type, a] of Object.entries(bj)) { if (a[d]) { await T(type.includes("payout") || type.includes("refund") ? "u2" : "u1", type, a[d], at(d, 13, 0, ++seq % 50)); net += a[d]; } }
    await RK(`cbj-in-${d}`, `cbj:t1:r${d}`, cbjOut[d] - net, at(d, 13, 30));
    await RK(`cbj-out-${d}`, `cbj:t1:r${d}`, -cbjOut[d], at(d, 13, 31));
    // wheel: one spin a day - its stake then its prizes
    await SPIN(`ws-${d}`);
    let stake = 0, prize = 0;
    for (const [type, a] of Object.entries(wheelW)) { await T("u1", type, a[d], at(d, 14)); stake -= a[d]; }
    await RK(`ws-${d}-s`, `ws-${d}`, stake, at(d, 14));
    for (const [type, a] of Object.entries(wheelR)) { await T("u1", type, a[d], at(d, 14, 1)); prize += a[d]; }
    await RK(`ws-${d}-p`, `ws-${d}`, -prize, at(d, 14, 1));
    // roulette
    let rnet = 0;
    for (const [type, a] of Object.entries(rl)) { await T("u2", type, a[d], at(d, 15)); rnet += a[d]; }
    await RK(`crl-in-${d}`, `crl:local:s${d}`, crlOut[d] - rnet, at(d, 15, 1));
    await RK(`crl-out-${d}`, `crl:local:s${d}`, -crlOut[d], at(d, 15, 2));
    // lotto: 60% of tickets to the House (here: tickets - the pot's share), prizes from the House, the pot's share to the pot
    await T("u3", "lotto-tickets", -lottoTickets[d], at(d, 16));
    await RK(`lt-in-${d}`, `lotto:T${d + 1}`, lottoTickets[d] - lottoPot[d], at(d, 16));
    await LP(`lpk-${d}:pot`, lottoPot[d], at(d, 16));
    let wins = 0;
    for (const [type, a] of Object.entries(lottoWins)) { await T("u3", type, a[d], at(d, 16, 30)); wins += a[d]; }
    await RK(`lt-out-${d}`, `lotto:T${d + 1}`, -wins, at(d, 16, 30));
    // incentive claims
    for (const [flow, a, who] of inc) {
      const [u, type, bonus] = who(d);
      const id = `c-${flow}-${d}`;
      await CLAIM(id, "incentives:" + flow, type, a[d], at(d, 9));
      if (bonus) await BW(u, type, a[d], at(d, 9)); else await T(u, type, a[d], at(d, 9));
      await MV("claim:" + id, { flow }, [["incentives", -a[d]]], at(d, 9, 5));
    }
    // room payouts (pad-a's excess on days 0..6 leaves as cargo; the gang's Room Wars credits on days 7..13 come from Pepe-local:
    // in the older naming they carry flow "turf" - Pepe's gc-rw-<tx>:<leg> key shape, gang_ops op "move")
    await T("u4", "💸 room payout (regulars' share) p/pad-a", rpA1[d], at(d, 20));
    await T("u4", "💸 room payout (owner share) p/pad-a", rpA2[d], at(d, 20));
    await T("u4", "💸 room payout (regulars' share) p/pad-b", rpB[d], at(d, 20));
    await MV(`rv-pad-a-p${d}:out`, { flow: "room payouts" }, [["room:pad-a", -(rpA1[d] + rpA2[d] + (d < 7 ? rpExcess[d] : 0))]], at(d, 20));
    await MV(`rv-pad-b-p${d}:out`, { flow: "room payouts" }, [["room:pad-b", -rpB[d]]], at(d, 20));
    if (d >= 7) {
      const gk = `gc-rw-rc-${DAYS[d]}-pad-a-d:1`;
      await MV("g:" + gk, { kind: "gang", flow: "turf", why: "room wars" }, [["gang:g1", turfIn[d - 7]]], at(d, 21));
      await run("INSERT INTO gang_ops (key, gid, op, via, ts) VALUES (?, 'g1', 'move', 'pepe', ?)", [gk, at(d, 21)]);
    }
    // gang upkeep: the gang pays its pad's Room Wars upkeep (the gang-upkeep rule) - Pepe's gd-rw-<tx>:<leg> debit, flow "turf"
    const uk = `gd-rw-up-${DAYS[d]}-pad-a:0`;
    await MV("g:" + uk, { kind: "gang", flow: "turf", why: "room wars" }, [["gang:g1", -turfOut[d]]], at(d, 21, 5));
    await run("INSERT INTO gang_ops (key, gid, op, via, ts) VALUES (?, 'g1', 'move', 'pepe', ?)", [uk, at(d, 21, 5)]);
    await MV(`rv-pad-a-u${d}:in`, { flow: "room_upkeep" }, [["room:pad-a", turfOut[d]]], at(d, 21, 5));
    // room games
    for (const [flow, sub, a, b] of games) {
      await MV(`rv-pad-a-g${d}-${sub}:out`, { flow }, [["room:pad-a", -a[d]]], at(d, 19));
      if (b) await MV(`rv-pad-b-g${d}-${sub}:out`, { flow }, [["room:pad-b", -b[d]]], at(d, 19));
      await BW("u5", sub, a[d] + (b ? b[d] : 0), at(d, 19));
    }
    // commands: !say and heist gear charged through /api/pat/charge; voices through Pepe's own moves
    await T("u1", "command-say", -(sayFk[d] + sayPa[d]), at(d, 11));
    await MV(`charge:say-${d}`, { kind: "charge", flow: "say", why: "command-say" }, [["fortknox", sayFk[d]], ["room:pad-a", sayPa[d]]], at(d, 11));
    await T("u1", "heist-gear", -(gearFk[d] + gearPa[d] + gearPb[d]), at(d, 11, 1));
    await MV(`charge:gear-${d}`, { kind: "charge", flow: "heist_gear", why: "heist-gear" }, [["fortknox", gearFk[d]], ["room:pad-a", gearPa[d]], ["room:pad-b", gearPb[d]]], at(d, 11, 1));
    await T("u1", "voice-voice1", -(voFk[d] + voPa[d] + voLk[d]), at(d, 11, 2));
    await MV(`voice-${d}-fk`, { flow: "voice" }, [["fortknox", voFk[d]]], at(d, 11, 2));
    await MV(`voice-${d}-pa`, { flow: "voice" }, [["room:pad-a", voPa[d]]], at(d, 11, 2));
    await MV(`voice-${d}-lk`, { flow: "voice" }, [["likeness", voLk[d]]], at(d, 11, 2));
    // heists: Pepe's untagged buy-in / loot moves (from before he named them); on 11-27 the wallets paid 250 more than the vaults took
    await T("u2", "heist-buyin", -(hbFk[d] + hbHt[d] + (d === 6 ? 250 : 0)), at(d, 12));
    await MV(`hb-${d}-fk`, { flow: null, why: "pepe" }, [["fortknox", hbFk[d]]], at(d, 12));
    await MV(`hb-${d}-ht`, { flow: null, why: "pepe" }, [["heist", hbHt[d]]], at(d, 12));
    await BW("u2", "heist-vault", hlFk[d] + hlHt[d], at(d, 12, 30));
    await MV(`hl-${d}-fk`, { flow: null, why: "pepe" }, [["fortknox", -hlFk[d]]], at(d, 12, 30));
    await MV(`hl-${d}-ht`, { flow: null, why: "pepe" }, [["heist", -hlHt[d]]], at(d, 12, 30));
    // gang withdrawals: the treasury pays the member, a cut to Fort Knox
    await T("u6", "gang-withdraw", gwGross[d] - gwCut[d], at(d, 17));
    await MV(`g:gw-${d}`, { kind: "gang", flow: "gang_withdraw_cut", via: "chat" }, [["gang:g1", -gwGross[d]], ["fortknox", gwCut[d]]], at(d, 17));
    await run("INSERT INTO gang_ops (key, gid, op, via, ts) VALUES (?, 'g1', 'withdraw', 'chat', ?)", [`gw-${d}`, at(d, 17)]);
    // Pepe's transfers (the activity top-up pool: incentives "<key>:out" -> the pad's "rv-<key>:in")
    await MV(`rctopa-${DAYS[d]}-room0:out`, { flow: "activity top-up pool" }, [["incentives", -topA[d]]], at(d, 2));
    await MV(`rv-rctopa-${DAYS[d]}-room0:in`, { flow: "activity top-up pool" }, [["room:pad-a", topA[d]]], at(d, 2));
    if (d < 6) {
      await MV(`rctopa-${DAYS[d]}-room1:out`, { flow: "activity top-up pool" }, [["incentives", -topB[d]]], at(d, 2, 1));
      await MV(`rv-rctopa-${DAYS[d]}-room1:in`, { flow: "activity top-up pool" }, [["room:pad-b", topB[d]]], at(d, 2, 1));
    }
    if (d < 13) {
      await MV(`tr-${DAYS[d]}-fk:out`, { flow: "fortknox overflow", via: "policy" }, [["fortknox", -fkOver[d]]], at(d, 1));
      await MV(`tr-${DAYS[d]}-fk:in`, { flow: "fortknox overflow", via: "policy" }, [["incentives", fkOver[d]]], at(d, 1));
    }
    // fight rake: Pepe-local -> the pads / the Reserve
    await MV(`rv-pad-a-f${d}:in`, { flow: "fight_rake" }, [["room:pad-a", frPa[d]]], at(d, 22));
    await MV(`fr-${d}`, { flow: "fight_rake" }, [["reserve", frRs[d]]], at(d, 22));
    if (d < 11) {
      await T("u6", "account-deleted", -acctDel[d], at(d, 8));
      await MV(`acctdel-u6-${d}`, { flow: "account_deleted", why: "account deleted", via: "site" }, [["reserve", acctDel[d]]], at(d, 8));
    }
    // tips, arena, stash deposits / withdrawals, card donations
    await T("u1", "tip sent", -tips[d], at(d, 18));
    await T("u2", "tip received", tips[d], at(d, 18));
    await T("u3", "arena-buyin", -arena[d], at(d, 18, 30));
    await BW("u3", "arena-win", arenaWin[d], at(d, 18, 31));
    const sd = await T("u1", "stash-deposit", -stashDep[d], at(d, 7));
    await SM(`sd-${d}`, "1", "deposit", stashDep[d], at(d, 7), { txid: sd, via: "web" });
    const sw = await T("u2", "stash-withdraw", stashWd[d], at(d, 7, 30));
    await SM(`sw-${d}`, "2", "withdraw", -stashWd[d], at(d, 7, 30), { txid: sw, via: "chat" });
    if (d < 13) await T("u5", "donation", donations[d], at(d, 6));
    if (d < 10) {
      await CLAIM(`c-lkr-${d}`, "lkpay:release", "likeness release", lkRel[d], at(d, 10));
      await T("u6", `🪞 likeness royalties (lkr:sample-${d})`, lkRel[d], at(d, 10));
      await MV(`claim:c-lkr-${d}`, { kind: "settle", flow: "lkpay:release", why: "website claim", via: "site" }, [["likeness", -lkRel[d]]], at(d, 10, 1));
    }
  }
  // once-off rows in the window
  await T("u1", "holdem buy-in", -1400000, at(3, 23));
  await T("u2", "holdem cash-out", 1400000, at(3, 23, 30));
  await T("u1", "sheet-regen", -100000, at(2, 11, 10));
  await MV("charge:sheet-2", { kind: "charge", flow: "sheetregen" }, [["fortknox", 50000], ["room:pad-a", 50000]], at(2, 11, 10));
  await T("u1", "sheet-regen", -50000, at(9, 11, 10));
  await MV("sr-9", { flow: "sheetregen" }, [["fortknox", 50000]], at(9, 11, 10));
  await T("u1", "command-ask", -25000, at(4, 11, 10));
  await MV("charge:ask-4", { kind: "charge", flow: "ask" }, [["fortknox", 14000], ["room:pad-a", 11000]], at(4, 11, 10));
  await T("u1", "command-imagine", -25000, at(5, 11, 10));
  await MV("charge:imagine-5", { kind: "charge", flow: "imagine" }, [["fortknox", 12500], ["room:pad-b", 12500]], at(5, 11, 10));
  await T("u1", "command-chart", -10000, at(6, 11, 10));
  await MV("charge:chart-6", { kind: "charge", flow: "chart" }, [["fortknox", 5000], ["room:pad-a", 5000]], at(6, 11, 10));
  await T("u1", "command-camsurcharge", -10000, at(7, 11, 10));
  await MV("charge:cams-7", { kind: "charge", flow: "camsurcharge" }, [["room:pad-a", 5000], ["fortknox", 3500], ["likeness", 1500]], at(7, 11, 10));
  await T("u1", "sponsor", -20000, at(8, 11, 10));
  await MV("charge:sponsor-8", { kind: "charge", flow: "sponsor" }, [["reserve", 20000]], at(8, 11, 10));
  // roast / clip / snap: their turf-business legs went to the turf inbox (applied by Pepe 2 minutes later)
  await T("u1", "command-roast", -3500, at(5, 14));
  await MV("charge:roast-5", { kind: "charge", flow: "roast" }, [["room:pad-a", 1500]], at(5, 14));
  await T("u1", "command-clip", -2000, at(5, 14, 0, 10));
  await run("INSERT INTO pool_moves (key, kind, flow, why, via, ts, net, legs, result) VALUES ('charge:clip-5', 'charge', 'clip', 'command-clip', 'pepe', ?, 0, '[]', NULL)", [at(5, 14, 0, 10)]);
  await T("u1", "command-snap", -1000, at(5, 14, 0, 20));
  for (const [k, flow, amt] of [["rt-roast-5-1", "roast", 2000], ["rt-clip-5-0", "clip", 2000], ["rt-snap-5-0", "snap", 1000]]) {
    await run("INSERT INTO turf_inbox (key, route_key, i, flow, dest, amount, created, applied_at) VALUES (?, ?, 0, ?, 'turf:biz', ?, ?, ?)",
              [k, k, flow, amt, at(5, 14, 0, 30), at(5, 14, 2)]);
  }
  await T("u1", "avatar-regen", -20000, at(10, 11, 10));
  await MV("ar-10", { flow: "avatarregen" }, [["fortknox", 20000]], at(10, 11, 10));
  // a Plex play: half to the pad (Pepe), half to Fort Knox (a website claim the site settles)
  await T("u1", "purchase of 📼 Play from Plex: Example Film (2026) on pad-a", -100000, at(11, 11, 10));
  await MV("lp-11", { flow: "library_play" }, [["room:pad-a", 50000]], at(11, 11, 10));
  await CLAIM("c-lib-11", "fortknox:library_play", "library play", -50000, at(11, 11, 10));
  await MV("claim:c-lib-11", { kind: "settle", flow: "fortknox:library_play", why: "website claim", via: "site" }, [["fortknox", 50000]], at(11, 11, 11));
  // refunds (bonus win sub-types), paid by Fort Knox / the pads
  for (const [d, key, flowName, pl, amt, sub] of [[1, "fkr-1", "say refunds", "fortknox", 97500, "say-refund"], [8, "fkr-8", "say refunds", "fortknox", 97500, "say-refund"],
                                                  [5, "fkr-5", "imagine refunds", "fortknox", 12500, "imagine-refund"], [7, "fkr-7", "camsurcharge refunds", "fortknox", 3500, "camsurcharge-refund"],
                                                  [9, "fkr-9", "voice refunds", "fortknox", 2200, "voice-refund-voice1"],
                                                  [3, "rv-pad-a-r3:out", "room vault refunds", "room:pad-a", 100000, "say-refund"], [10, "rv-pad-a-r10:out", "room vault refunds", "room:pad-a", 93000, "say-refund"],
                                                  [5, "rv-pad-b-r5:out", "room vault refunds", "room:pad-b", 12500, "say-refund"]]) {
    await MV(key, { flow: flowName }, [[pl, -amt]], at(d, 11, 20));
    await BW("u1", sub, amt, at(d, 11, 20));
  }
  // markets: seeds (10), resolutions (12) - the pot's leftover to the market maker
  await MV("cap:mseed:97", { kind: "capital", flow: "market_seed", via: "capital" }, [["mm", -34659], ["market:97", 34659]], at(10, 15));
  await MV("cap:mseed:98", { kind: "capital", flow: "market_seed", via: "capital" }, [["mm", -34659], ["market:98", 34659]], at(10, 15));
  for (const [m, pot, left] of [["94", 1015639, 90000], ["95", 85619, 8000], ["92", 42499, 4000], ["97", 34659, 3166], ["98", 34659, 3166]]) {
    await MV(`cap:resolve:${m}:1`, { kind: "capital", flow: "market_resolve", via: "capital" }, [["market:" + m, -pot], ["mm", left]], at(12, 15));
    await T("u4", "market-win", pot - left, at(12, 15));
  }
  // loans
  await T("u3", "reserve-loan", 64000, at(3, 10));
  await MV("cap:rloan:L1", { kind: "capital", flow: "reserve_loan", via: "capital" }, [["bank", -64000]], at(3, 10));
  await T("u3", "loan-repayment", -65920, at(9, 10));
  await MV("cap:rpay:L1-1", { kind: "capital", flow: "reserve_loan_repay", via: "capital" }, [["bank", 65920]], at(9, 10));
  // stale restores: one by Pepe, one a website claim the site settles
  await T("u6", "stale-restore", 76271, at(4, 10));
  await MV("st-4", { flow: "stale_restore" }, [["reserve", -76271]], at(4, 10));
  await T("u6", "stale-restore", 60000, at(11, 10));
  await CLAIM("c-stale-11", "stale_restore", "stale-restore", 60000, at(11, 10));
  await MV("claim:c-stale-11", { kind: "settle", flow: "stale_restore", why: "website claim", via: "site" }, [["reserve", -60000]], at(11, 10, 1));
  // likeness: Pepe releases 5,475; returns to Fort Knox 12,440 (site) + 4,600 (Pepe), each with its sibling deposit claim
  await CLAIM("c-lkr-p12", "lkpay:release", "likeness release", 5475, at(12, 10));
  await T("u6", "🪞 likeness royalties (lkr:sample-p12)", 5475, at(12, 10));
  await MV("claim:c-lkr-p12", { flow: "lkpay:release" }, [["likeness", -5475]], at(12, 10, 1));
  for (const [d, amt, via] of [[2, 12440, "site"], [9, 4600, "pepe"]]) {
    await CLAIM(`c-lkret-${d}`, "lkpay:return", `likeness return ref-${d}`, amt, at(d, 10, 5));
    await CLAIM(`c-lkret-${d}b`, "fortknox:lkret", `likeness return ref-${d} -> fortknox`, -amt, at(d, 10, 5));
    const k = via === "site" ? "settle" : "move";
    await MV(`claim:c-lkret-${d}`, { kind: k, flow: "lkpay:return", via }, [["likeness", -amt]], at(d, 10, 6));
    await MV(`claim:c-lkret-${d}b`, { kind: k, flow: "fortknox:lkret", via }, [["fortknox", amt]], at(d, 10, 6));
  }
  // escrow: brawls (11-22 refunded, 11-23 settled), duels (11-24 refunded, 11-25 settled), the bounty refund (11-26), a donation
  // hold (11-27), bingo (11-28), a convoy hijack (11-29), a bingo rollover grant (11-30)
  const holdW = async (id, ref, user, type, amount, ms) => {
    const txid = await T(user, type, -amount, ms);
    await HOLD(id, { ref, amount, user, txid, created: ms });
    return txid;
  };
  const refundW = async (id, ref, user, type, amount, ms) => {
    const txid = await T(user, type, amount, ms);
    await run("UPDATE escrow_holds SET state = 'refunded', done_at = ?, done_key = ? WHERE id = ?", [ms, "rf-" + id, id]);
    await EM("rf-" + id, "refund", ref, ms, { ok: true, hid: id, amount, txid });
  };
  const settleW = async (key, ids, ref, payouts, fees, kept, ms) => {
    const paid = [];
    for (const [user, type, amount] of payouts) paid.push({ user_id: user, amount, reason: type, txid: await T(user, type, amount, ms) });
    for (const id of ids) await run("UPDATE escrow_holds SET state = 'spent', done_at = ?, done_key = ? WHERE id = ?", [ms, key, id]);
    await EM(key, "settle", ref, ms, { ok: true, paid, fees, kept, holds: ids });
  };
  await holdW("s-b1", "PVP1", "u1", "brawl-stake", 17000000, at(1, 12));
  await holdW("s-b2", "PVP1", "u2", "brawl-stake", 17360000, at(1, 12, 1));
  await refundW("s-b1", "PVP1", "u1", "brawl-refund", 17000000, at(1, 12, 30));
  await refundW("s-b2", "PVP1", "u2", "brawl-refund", 17360000, at(1, 12, 31));
  await holdW("s-b3", "PVP2", "u1", "brawl-stake", 217000, at(2, 12));
  await holdW("s-b4", "PVP2", "u2", "brawl-stake", 217000, at(2, 12, 1));
  await settleW("st-pvp2", ["s-b3", "s-b4"], "PVP2", [["u1", "brawl-win", 206150], ["u2", "brawl-win", 206150]], [], 21700, at(2, 12, 30));
  await holdW("s-d1", "X1", "u1", "Duel wager", 4104302, at(3, 12));
  await holdW("s-d2", "X1", "u2", "Duel wager", 4104303, at(3, 12, 1));
  await refundW("s-d1", "X1", "u1", "Duel refund", 4104302, at(3, 12, 30));
  await refundW("s-d2", "X1", "u2", "Duel refund", 4104303, at(3, 12, 31));
  await holdW("s-d3", "X2", "u1", "Duel wager", 6860000, at(4, 12));
  await holdW("s-d4", "X2", "u2", "Duel wager", 6860000, at(4, 12, 1));
  await settleW("st-x2", ["s-d3", "s-d4"], "X2", [["u1", "Duel winnings", 13034000]], [], 686000, at(4, 12, 30));
  {
    const txid = await T("u4", "bounty-expired-refund", 50000000, at(5, 12));
    await EM("rf-bt9", "refund", "BT9", at(5, 12), { ok: true, hid: "s-bt1", amount: 50000000, txid });
  }
  await holdW("s-dn1", "DN3", "u5", "donation", 2322, at(6, 12));
  await settleW("st-dn3", ["s-dn1"], "DN3", [], [["jackpot", 2322]], 0, at(6, 12, 1));
  await RK("esc-st-dn3-0", "escrow:DN3", 2322, at(6, 12, 1));
  const bingo = [["s-c1", "bingo-cards", 5000], ["s-c2", "bingo-cards", 10000], ["s-c3", "bingo-cards", 5000], ["s-c4", "bingo-cards", 10000],
                 ["s-f1", "bingo-false-call", 1000], ["s-f2", "bingo-false-call", 1000], ["s-f3", "bingo-false-call", 1000], ["s-f4", "bingo-false-call", 1000]];
  for (const [id, type, amt] of bingo) await holdW(id, "B7", "u3", type, amt, at(7, 12));
  await refundW("s-c1", "B7", "u3", "bingo-cancel-refund", 5000, at(7, 12, 10));
  await refundW("s-c3", "B7", "u3", "bingo-cancel-refund", 5000, at(7, 12, 11));
  await settleW("st-b7", ["s-c2", "s-c4", "s-f1", "s-f2", "s-f3", "s-f4"], "B7", [["u3", "bingo-blackout", 15400], ["u2", "bingo-line", 6600]], [["jackpot", 2000]], 0, at(7, 12, 30));
  await RK("esc-st-b7-0", "escrow:B7", 2000, at(7, 12, 30));
  await holdW("s-rh1", "RH4", "u2", "convoy-hijack-buyin", 15000, at(8, 10));
  await settleW("st-rh4", ["s-rh1"], "RH4", [], [["room:pad-a", 15000]], 0, at(8, 11));
  await MV("escrow-fee:st-rh4", { flow: "escrow:RH", why: "escrow fees", via: "escrow" }, [["room:pad-a", 15000]], at(8, 11));
  await MV("escrow-grant:eg-9", { kind: "grant", flow: "escrow:B", why: "escrow grant", via: "escrow" }, [["bingo", -1]], at(9, 12));
  await T("u3", "bingo-rollover", 1, at(9, 12));
  await T("u3", "showdown-buyin", -10000, at(4, 18, 40));
  await BW("u3", "trivia-buyin", -10000, at(8, 18, 40));
  // the store (the official store's sales: between players)
  for (const [d, amt, item] of [[2, 22750000, "Item One"], [6, 6000000, "Item Two"], [9, 2000000, "Item Three"]]) {
    await T("u6", `store sale: ${item} - virtual collectible to player-six (website)`, amt, at(d, 19, 30));
    await T("u1", `purchase of ${item} - virtual collectible`, -amt, at(d, 19, 30));
  }
  // card-donation mints: their claims are the mint's record (never a flow)
  await CLAIM("c-mint-0", "mint:donation", "donation", 93000000, at(0, 6), { settled: 0 });
  // staking (capital/vaults.js): deposits wait in the float, the 04:00 UTC cut-off moves them / pays withdrawals; rebalances
  const VT = (why) => ({ kind: "capital", flow: "vaults", why, via: "capital" });
  await SM("cap:q147-hold:out", "1", "vault", -9000000, Date.parse("2026-11-24T14:16:05Z"), { via: "vault deposit" });
  await MV("cap:vt:q147-hold", VT("vault deposit"), [["vaultfloat", 9000000]], Date.parse("2026-11-24T14:16:05Z"));
  const c25 = Date.parse("2026-11-25T04:00:09Z");
  await MV("cap:vt:q147-bank", VT("vault deposit"), [["vaultfloat", -4880471], ["bank", 4880471]], c25);
  await MV("cap:vt:q147-house", VT("vault deposit"), [["vaultfloat", -3150000]], c25);
  await RK("cap-cap:vt:q147-house-0", "capital:vaults:vault deposit", 3150000, c25);
  await MV("cap:vt:q147-mm", VT("vault deposit"), [["vaultfloat", -969529], ["mm", 969529]], c25);
  await SM("cap:q148-hold:out", "2", "vault", -3000000, Date.parse("2026-11-30T23:18:46Z"), { via: "vault deposit" });
  await MV("cap:vt:q148-hold", VT("vault deposit"), [["vaultfloat", 3000000]], Date.parse("2026-11-30T23:18:46Z"));
  const c01 = Date.parse("2026-12-01T04:00:01Z");
  await MV("cap:vt:q148-bank", VT("vault deposit"), [["vaultfloat", -1618642], ["bank", 1618642]], c01);
  await MV("cap:vt:q148-house", VT("vault deposit"), [["vaultfloat", -1050000]], c01);
  await RK("cap-cap:vt:q148-house-0", "capital:vaults:vault deposit", 1050000, c01);
  await MV("cap:vt:q148-mm", VT("vault deposit"), [["vaultfloat", -331358], ["mm", 331358]], c01);
  const c24 = Date.parse("2026-11-24T04:00:05Z");
  await RK("cap-cap:vt:q146-house-0", "capital:vaults:vault withdrawal", -4067409, c24);
  await SM("cap:q146-house:in", "1", "vault", 4067409, c24, { via: "vault withdrawal" });
  await MV("cap:vt:q146-bank", VT("vault withdrawal"), [["bank", -5024696]], c24);
  await SM("cap:q146-bank:in", "1", "vault", 5024696, c24, { via: "vault withdrawal" });
  await MV("cap:vt:q146-mm", VT("vault withdrawal"), [["mm", -1394320]], c24);
  await SM("cap:q146-mm:in", "1", "vault", 1394320, c24, { via: "vault withdrawal" });
  await RK("cap-cap:vt:vt149-0", "capital:vaults:auto rebalance", -1329650, Date.parse("2026-12-02T04:00:08Z"));
  await MV("cap:vt:vt149", VT("auto rebalance"), [["bank", 1329650]], Date.parse("2026-12-02T04:00:08Z"));
  const c04 = Date.parse("2026-12-04T04:00:07Z");
  await MV("cap:vt:vt150", VT("auto rebalance"), [["bank", -63393]], c04);
  await RK("cap-cap:vt:vt150-0", "capital:vaults:auto rebalance", 63393, c04);
  await MV("cap:vt:vt151", VT("auto rebalance"), [["bank", -1635613], ["mm", 1635613]], c04);
  // the weekly waterfall (policy/apply.js): the House pays the stakers (into stashes), the Fed and the incentive budget
  for (const [eid, utc, stk, inc2, fed] of [["2026-11-22", "2026-11-23T04:00:13Z", 67077, 130000, 130000], ["2026-11-29", "2026-11-30T04:00:11Z", 232110, 468400, 468398]]) {
    const t = Date.parse(utc);
    const W = (flow) => ({ flow, why: flow, via: "policy" });
    await RK(`pol-wf-${eid}-house-stk-1:out`, "policy:waterfall stakers", -stk, t);
    await SM(`wf-${eid}-house-stk-1:in`, "1", "vault", stk, t, { via: "waterfall stakers" });
    await RK(`pol-wf-${eid}-house-inc:out`, "policy:waterfall incentives", -inc2, t);
    await MV(`wf-${eid}-house-inc:in`, W("waterfall incentives"), [["incentives", inc2]], t);
    await RK(`pol-wf-${eid}-house-fed:out`, "policy:waterfall fed", -fed, t);
    await MV(`wf-${eid}-house-fed:in`, W("waterfall fed"), [["reserve", fed]], t);
  }
  // the monetary policy: the incentive guarantee (Reserve -> incentives), the casino vault's floor top-up (incentives -> it), Fed mints
  for (const [d, amt] of [[2, 14643067], [9, 14643068]]) {
    await MV(`mo-${DAYS[d]}-guarantee:out`, { flow: "incentive guarantee", via: "policy" }, [["reserve", -amt]], at(d, 0, 30));
    await MV(`mo-${DAYS[d]}-guarantee:in`, { flow: "incentive guarantee", via: "policy" }, [["incentives", amt]], at(d, 0, 30));
  }
  for (const [d, amt] of [[3, 220212], [7, 220213], [11, 220213]]) {
    await MV(`tr-${DAYS[d]}-floor-heist:out`, { flow: "floor top-up", via: "policy" }, [["incentives", -amt]], at(d, 0, 40));
    await MV(`tr-${DAYS[d]}-floor-heist:in`, { flow: "floor top-up", via: "policy" }, [["heist", amt]], at(d, 0, 40));
  }
  for (const [d, amt] of [[0, 4152159], [3, 4152159], [6, 4152159], [9, 4152159], [12, 4152161]]) {
    await MV(`fedmint-m${d}:in`, { flow: "fed-mint", why: "fed-mint", via: "fed" }, [["reserve", amt]], at(d, 0, 50));
  }
  await MV("fedmint-inc7:in", { flow: "fed-mint", why: "fed-mint", via: "fed" }, [["incentives", 2500000]], at(7, 0, 50));

  // ── the time-ordered tables, then the final balances ──
  for (const rows of Object.values(later)) {
    rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [, , sql, params] of rows) await run(sql, params);
  }
  for (const [k, v] of pool) await run("INSERT INTO pools (key, label, balance, updated) VALUES (?, NULL, ?, 0) ON CONFLICT(key) DO UPDATE SET balance = excluded.balance", [k, v]);
  for (const [u, v] of bal) await run("UPDATE users SET points_balance = ? WHERE userId = ?", [v, u]);
  for (const [id, delta] of stash) {
    await run("INSERT INTO stashes (id, owner, name, balance, created, updated) VALUES (?, ?, ?, ?, 0, 0)", [id, id === "1" ? "u:u1" : "u:u2", "s" + id, (id === "1" ? 10000000 : 50000000) + delta]);
  }
  out.walletTypes = [...out.walletTypes];
  return out;
}

module.exports = { build, DAYS, at, sp, sqlTs, USERS };
