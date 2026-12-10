// casino/service.js — the casino backend's table service: blackjack tables owned by the SITE (1.99lj).
// Design: docs/casino-backend.md. In short:
//
//   * A table is one JSON object (engine state from bjengine.js + seats, timers' deadlines, autobet, queued bets,
//     strikes, the round's secret seed, an intent journal) saved to casino_tables after EVERY change, so a restart
//     reloads it and the hand in progress carries on (boot()).
//   * Clients: the web (routes.js, signed-in PATV accounts) and Pepe (a thin client for Camfrog rooms: he relays a room
//     player's !bj command through actAs() and renders the events this service makes). Same rules for both, the
//     same table for both: a table can be web-only or PUSHED to a Camfrog room.
//   * Rules, timers and texts are Pepe's !bj (camfrog-bot frida-bot.py _bj_*), unchanged.
//   * Money: money.js, every movement by a deterministic key, the House = jackpot_rakes, Fed flash for a payout that
//     would take the House below its hard floor. A stake (bet / double / split / insurance) is journalled as an INTENT
//     before it is charged; boot() refunds a charged intent that never made it into the table.
//   * One mutex serialises every mutation (all tables). One 250 ms tick runs the deadlines.
//   * h22 (1.99alz): 🏁 Sit & Gos (casino/tourney.js, TN) are Hold'em tables with a `tourney` block, on the same core: run() sends
//     game "sng" there, their settings live with the others (casino_sng off | staff | everyone + sng_*), their hands earn no casino
//     rewards (hmRewards), they're kept out of the cash lobby / Pepe's open-table list, and a finished one lingers LINGER_MS for its results.
//   * h22 phase 2 (1.99amj): SCHEDULED multi-table tournaments (casino/mtt.js, MT) - their tables are Hold'em tables with a tourney block of
//     kind "mtt" (the ROUTE below sends them there): run() sends game "mtt" there, casino_mtt off | staff | everyone + mtt_* live with the other
//     settings, the MTT tick runs in tickOnce, their tables refuse push / advertise / a host's stream, aren't counted by max_tables, and the
//     stream slot gives the final table its place (streamTake: a tournament table on the slot is never pre-empted).
//   * hand-off 37 (1.99aof): 🛞 single-zero ROULETTE (casino/roulette.js, RL; docs/casino-backend.md) - the always-open lobby wheel (web
//     only, host "Pepe", rotates daily or at 35 people) and room wheels (!rl start, one table per room), house-banked against one shared
//     bank budget, provably fair per spin. run() sends game "roulette" (and a web verb at a wheel) to RL.run; the same mutex, ledger,
//     veil, stream slot and recovery; casino_roulette off | staff | everyone + rl_* live with the other settings. A drawn pocket is
//     shown only after its draw commits; a copied wheel (a staging refresh) closes unrevealed at boot; a web-only wheel is quiet for
//     Pepe's poll (quietWheel); queued-line refusals reach a room player as a private_mtt notice (RL.privateNotes, routes.js poll).
"use strict";
const crypto = require("crypto");
const { runQuery, getQuery } = require("../dbUtils");
const E = require("./bjengine");
const fair = require("./fair");
const money = require("./money");
const PATAmount = require("../public/js/patamount");   // 1.99sk: a typed bet - 1,000 / 25k / 1.5m (the page's custom-bet box, chat)
const rewards = require("./rewards");     // 1.99mj/1.99mw: every seat's achievements / drops / win XP / gang rep (rewards.js)
const V = require("./veil");              // 1.99ajw casino2 rework: a veiled player is masked at the table (the owner, 2026-11-04)
const SNGCFG = require("./tourney");      // h22: the Sit & Go settings (pure); the service itself is installed with Hold'em below (TN)
const themes = require("./themes");       // 1.99amf h20: the card tables' themes (presentation only; casino_themes switch)
const RLCFG = require("./roulette");
const MTCFG = require("./mtt");           // h22 phase 2 (1.99amj): the scheduled tournaments' settings (pure); the service is MT below
const OW = require("./owed");             // 1.99aoj: casino PAT owed because its credit was refused + the owner's tool (/admin/casino/owed)
const OB = require("./owedbook");         // 1.99apt: the owed book - a tournament / wheel share owed to an account that is gone (never waits)

// Roulette shares the locked action, tick, recovery, privacy and stream paths. Its own service owns each spin.
// ── the rules (Pepe's BJ_* constants) ──
// 1.99ov: the table maximum is 100,000 (was 10,000) and the High Roller role no longer lifts it. High Rollers get their own
// TABLES instead (T.high_stakes, 💎): bets HR_MIN_BET..HR_MAX_BET, only High Rollers open / sit / bet there, anyone watches.
// The four limits are casino_settings (bj_min_bet / bj_max_bet / bj_hr_min_bet / bj_hr_max_bet, tools/casino-settings.js);
// these are the defaults. A table keeps the limits it opened with. DROP_REF_BET: a natural's cosmetic-drop chance is
// full at this bet (rewards.js scale) - kept at the old 10,000 max so raising the cap didn't make drops rarer.
const C = {
  MIN_BET: 100, MAX_BET: 100000, HR_MIN_BET: 100000, HR_MAX_BET: 1000000, DROP_REF_BET: 10000, MAX_SEATS: 6, DECKS: 6,
  OPEN_SECS: 30, BET_SECS: 10, INS_SECS: 18, ACT_SECS: 30,
  MISS_LIMIT: 3, AFK_LIMIT: 3, COVER_MULT: 2,
  LOG_KEEP: 40, EVENT_KEEP_MS: 48 * 3600 * 1000, ROOM_FRESH_MS: 90 * 1000,
  CLOSED_LINGER_MS: 30 * 1000, TICK_MS: 250,
  OWED_RETRY_MS: OW.RETRY_MS,         // 1.99aoj: a refused blackjack payout / refund is tried again this often (payOwed; 10 minutes)
};
const HIGH_ROLLER = "high roller";
const HR_WORDS = ["hr", "high", "highroller", "high-roller", "vip", "💎"];
const HR_ONLY_OPEN = "💎 High Roller tables are for High Rollers (the role is in the prize store — !prizes). Anyone can watch one.";
const HR_ONLY_PLAY = "💎 this is a High Roller table: only High Rollers can play here (the role is in the prize store — !prizes). You can watch.";
const fmt = (n) => Math.trunc(Number(n) || 0).toLocaleString("en-US");
const now = () => Date.now();

const S = {
  tables: new Map(),           // id -> table (open, plus closed ones lingering for the page)
  rooms: new Map(),            // room id -> {id, name, ts}: rooms Pepe serves with the backend on (his poll heartbeat)
  waiters: new Set(),          // pending long-polls
  settings: { casino_roulette: "off", bj_enabled: null, hm_enabled: null, max_tables: 0, bj_front: "auto", hm_front: "auto", casino_sng: "off", casino_mtt: "off",
              bj_min_bet: C.MIN_BET, bj_max_bet: C.MAX_BET, bj_hr_min_bet: C.HR_MIN_BET, bj_hr_max_bet: C.HR_MAX_BET },
  stream: { table: null, by: null, ts: 0, queue: [] },   // 1.99lv: the ONE table on Pepe's stream + the FIFO queue
  settingsAt: 0,
  tick: null,
  booted: null,
  lastSeq: 0,
  // 1.99aoj(b): the poll's level-triggered cursor - bumped by every wake() (a table state Pepe's poll draws changed). It
  // starts at this process's start time, so a value from an earlier process (a restart) never equals one of this process's
  stateSeq: Date.now(),
  hooks: { now },              // tests override the clock
  rate: new Map(),             // uid -> [timestamps]
};
const clock = () => S.hooks.now();
OB.hooks.now = () => clock();             // 1.99apt: the book's rows are stamped on the casino's clock (tests move it)

// ── links (1.99lv: a table's announcement in a room links its web page; a finished round links its proof) ──
function siteBase() {
  return String(process.env.PUBLIC_BASE_URL || process.env.SITE_URL || (process.env.STAGING ? "https://staging.publicaccess.tv" : "https://publicaccess.tv"))
    .replace(/\/+$/, "");
}
const dropLine = (name, it) => `🎁 ${name} found a cosmetic: ${it.name}${it.rarity ? " (" + String(it.rarity).toUpperCase() + ")" : ""}! ${siteBase()}/cosmetics`;
const link = (T) => `${siteBase()}/casino/${T.game === "roulette" ? "roulette" : T.game === "holdem" ? "holdem" : "blackjack"}/t/${T.id}`;
const fairLink = (T, n) => `${siteBase()}/casino/fair/${T.id}/${n}`;

// ── the mutex ──
let chain = Promise.resolve();
function locked(fn) {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

// ── tables ──
let readyP = null;
function ensure() {
  if (readyP) return readyP;
  readyP = (async () => {
    await runQuery(`CREATE TABLE IF NOT EXISTS casino_tables (
      id TEXT PRIMARY KEY, game TEXT NOT NULL, status TEXT NOT NULL, room TEXT, host TEXT, state TEXT NOT NULL,
      rev INTEGER DEFAULT 0, created INTEGER, updated INTEGER)`);
    await runQuery("CREATE INDEX IF NOT EXISTS casino_tables_status ON casino_tables (status)");
    await runQuery(`CREATE TABLE IF NOT EXISTS casino_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, table_id TEXT NOT NULL, room TEXT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
      data TEXT NOT NULL)`);
    await runQuery("CREATE INDEX IF NOT EXISTS casino_events_ts ON casino_events (ts)");
    await runQuery(`CREATE TABLE IF NOT EXISTS casino_rounds (
      table_id TEXT NOT NULL, round_no INTEGER NOT NULL, commitment TEXT NOT NULL, server_seed TEXT, client_seed TEXT NOT NULL,
      num_decks INTEGER NOT NULL, shoe TEXT, players TEXT, results TEXT, created INTEGER, dealt INTEGER, revealed INTEGER,
      PRIMARY KEY (table_id, round_no))`);
    await runQuery(`CREATE TABLE IF NOT EXISTS casino_actions (
      key TEXT PRIMARY KEY, table_id TEXT, userId TEXT, response TEXT, created INTEGER)`);
    const actionColumns = await getQuery("PRAGMA table_info(casino_actions)");
    if (!actionColumns.some((c) => c.name === "replay")) await require("../dbUtils").tx(() => runQuery("ALTER TABLE casino_actions ADD COLUMN replay TEXT"));
    await runQuery(`CREATE TABLE IF NOT EXISTS casino_settings (key TEXT PRIMARY KEY, value TEXT, updated INTEGER, actor TEXT)`);
    const m = await getQuery("SELECT MAX(seq) AS s FROM casino_events");
    S.lastSeq = (m[0] && m[0].s) || 0;
    await MT.ensure();                       // h22 phase 2: casino_mtt + its entries / points / watch / reminders / log tables
    await OB.ensure();                       // 1.99apt: casino_owed (the owed book)
  })().catch((e) => { readyP = null; throw e; });
  return readyP;
}

// ── settings (casino_settings; tools/casino-settings.js; /admin/games) ──
const FRONTS = ["auto", "patv", "pepe"];
// 1.99ol: which front end a game uses ("patv" | "pepe"); game = "bj" | "holdem". "auto" = the engine flag decides.
function frontOf(st, game) {
  const hm = game === "holdem";
  const f = st ? (hm ? st.hm_front : st.bj_front) : "auto";
  if (f === "patv" || f === "pepe") return f;
  return st && (hm ? st.hm_enabled : st.bj_enabled) ? "patv" : "pepe";
}
// the page a game's links go to; "lobby" = Pepe's /tables unless BOTH games use the PATV casino (then /casino/blackjack)
function frontPath(st, game) {
  if (game === "lobby") return frontOf(st, "bj") === "patv" && frontOf(st, "holdem") === "patv" ? "/casino/blackjack" : "/tables";
  const patv = frontOf(st, game) === "patv";
  return game === "holdem" ? (patv ? "/casino/holdem" : "/poker") : (patv ? "/casino/blackjack" : "/blackjack");
}
// 1.99aoj (review): where ALL the wheels are - the lobby's 🛞 Roulette tab (every wheel, Open a wheel, the 💎 ones) on the page the
// casino's front end uses, by the navbar's own rule (views/layout.ejs, views/casino-rl.ejs); Pepe's lobby wheel (/casino/roulette)
// only while neither game is the PATV casino. Pepe's "all:" / "web wheels:" links (the poll's lobby.roulette) and !rl's reply use it.
function rlLobbyPath(st) {
  return frontOf(st, "bj") === "patv" ? "/casino/blackjack#roulette" : frontOf(st, "holdem") === "patv" ? "/casino/holdem#roulette" : "/casino/roulette";
}
async function isSiteAdmin(uid) {
  if (!uid) return false;
  const r = await getQuery("SELECT class FROM users WHERE userId = ?", [uid]).catch(() => []);
  return require("../siteperms").can(r[0] || null, "casino.admin");
}
async function loadSettings(force) {
  if (!force && clock() - S.settingsAt < 10000 && S.settings.bj_enabled !== null) return S.settings;
  await ensure();
  const rows = await getQuery("SELECT key, value FROM casino_settings");
  const kv = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  S.settings = {
    // default: on for staging, off for prod
    bj_enabled: kv.bj_enabled === undefined ? !!process.env.STAGING : kv.bj_enabled === "1",
    // hold'em: the same default (staging on, prod off) - its own switch
    hm_enabled: kv.hm_enabled === undefined ? !!process.env.STAGING : kv.hm_enabled === "1",
    // 1.99lv (the user's D7): no site-wide limit by default (0); one table per room always
    max_tables: Number.isFinite(Number(kv.max_tables)) && Number(kv.max_tables) > 0 ? Math.trunc(Number(kv.max_tables)) : 0,
    // 1.99ol: the FRONT END each game's links and pages use (navbar, homepage, redirects) - "auto" follows the engine flag
    // above (the old behaviour), "patv" = /casino/<game>, "pepe" = Pepe's tables (/blackjack, /poker). Independent of the
    // engine flags and of each Camfrog room's `!casino backend on|off`.
    bj_front: FRONTS.includes(kv.bj_front) ? kv.bj_front : "auto",
    hm_front: FRONTS.includes(kv.hm_front) ? kv.hm_front : "auto",
    // 1.99amf h20: the table themes switch - off (the default) | staff | everyone (casino/themes.js)
    casino_themes: themes.MODES.includes(kv.casino_themes) ? kv.casino_themes : "off",
  };
  // 1.99ov: blackjack limits (normal tables, then High Roller tables) - a bad pair falls back to the defaults
  const lim = (k, d) => (Number.isFinite(Number(kv[k])) && Number(kv[k]) >= 1 ? Math.trunc(Number(kv[k])) : d);
  let [mn, mx, hmn, hmx] = [lim("bj_min_bet", C.MIN_BET), lim("bj_max_bet", C.MAX_BET), lim("bj_hr_min_bet", C.HR_MIN_BET), lim("bj_hr_max_bet", C.HR_MAX_BET)];
  if (mn > mx) [mn, mx] = [C.MIN_BET, C.MAX_BET];
  if (hmn > hmx) [hmn, hmx] = [C.HR_MIN_BET, C.HR_MAX_BET];
  Object.assign(S.settings, { bj_min_bet: mn, bj_max_bet: mx, bj_hr_min_bet: hmn, bj_hr_max_bet: hmx });
  for (const [k, d] of Object.entries(HM_QOL_NUMBERS)) {
    const n = Number(kv[k]);
    S.settings[k] = kv[k] !== undefined && Number.isInteger(n) && n >= 0 && n <= 3600 ? n : d;
  }
  for (const [k, d] of Object.entries(HM_QOL_LISTS)) S.settings[k] = validPresetList(kv[k]) ? String(kv[k]) : d;
  // h22: the Sit & Go switch (casino_sng: off | staff | everyone, default off) + its fee / buy-ins / payouts / levels (a bad row = its default)
  Object.assign(S.settings, SNGCFG.readSettings(kv));
  // h22 phase 2: casino_mtt (off | staff | everyone, default off) + mtt_* (a bad row = its default)
  Object.assign(S.settings, MTCFG.readMttSettings(kv));
  Object.assign(S.settings, RLCFG.readSettings(kv));
  S.settingsAt = clock();
  return S.settings;
}
const LIMIT_KEYS = ["bj_min_bet", "bj_max_bet", "bj_hr_min_bet", "bj_hr_max_bet"];
const HM_QOL_NUMBERS = { hm_sitout_mins: 10, hm_timebank_secs: 30, hm_timebank_max: 60, hm_timebank_per10: 5 };
const HM_QOL_LISTS = { hm_presets_pot: "33,50,75,100,150", hm_presets_bb: "2.5,3,4" };
const validPresetList = (v) => typeof v === "string" && /^\d+(?:\.\d+)?(?:,\d+(?:\.\d+)?){0,7}$/.test(v) && v.split(",").every((n) => Number(n) > 0 && Number(n) <= 1000);
function setSetting(key, value, actor) {
  // A roulette audience or risk-limit edit takes effect between actions. Two
  // admin edits must validate their paired limits against the last saved value.
  if (RLCFG.SETTING_KEYS.includes(key)) return locked(() => writeSetting(key, value, actor));
  return writeSetting(key, value, actor);
}
async function writeSetting(key, value, actor) {
  if (/h2b/i.test(String(key))) throw new Error("the H2b date is a code constant, not a setting");     // (h22 phase 2: casino/mttbudget.js H2B_AT)
  if (!["bj_enabled", "hm_enabled", "max_tables", "bj_front", "hm_front", "casino_themes"].concat(LIMIT_KEYS, Object.keys(HM_QOL_NUMBERS), Object.keys(HM_QOL_LISTS), SNGCFG.SETTING_KEYS, MTCFG.SETTING_KEYS, RLCFG.SETTING_KEYS).includes(key)) throw new Error("unknown setting");
  let sngValue = SNGCFG.SETTING_KEYS.includes(key) ? SNGCFG.checkSetting(key, value) : null;     // h22: validated + normalised (throws)
  if (RLCFG.SETTING_KEYS.includes(key)) sngValue = RLCFG.checkSetting(key, value, await loadSettings(true));
  if (MTCFG.SETTING_KEYS.includes(key)) { sngValue = MTCFG.checkMttSetting(key, value); await MT.checkAsync(key, sngValue); }   // h22 phase 2
  const qolNumber = Object.hasOwn(HM_QOL_NUMBERS, key), qolList = Object.hasOwn(HM_QOL_LISTS, key);
  if (qolNumber && (!Number.isInteger(Number(value)) || Number(value) < (key === "hm_sitout_mins" ? 1 : 0) || Number(value) > 3600)) throw new Error("invalid Hold'em timer");
  if (qolList && !validPresetList(value)) throw new Error("use a short comma-separated list of positive numbers");
  if (/_front$/.test(key) && !FRONTS.includes(String(value))) throw new Error("front end must be auto, patv or pepe");
  if (key === "casino_themes" && !themes.MODES.includes(String(value))) throw new Error("table themes must be off, staff or everyone");
  await ensure();
  if (LIMIT_KEYS.includes(key)) {
    const n = Math.trunc(Number(String(value).replace(/,/g, "")));
    if (!Number.isFinite(n) || n < 1 || n > 1e10) throw new Error("a bet limit must be a whole number of PAT");
    const cur = await loadSettings(true);
    const next = Object.assign({}, cur, { [key]: n });
    if (next.bj_min_bet > next.bj_max_bet || next.bj_hr_min_bet > next.bj_hr_max_bet) throw new Error("the minimum must not be above the maximum");
  }
  const v = sngValue !== null ? sngValue : qolNumber || qolList ? String(value) : /_front$/.test(key) || key === "casino_themes" ? String(value)
          : LIMIT_KEYS.includes(key) ? String(Math.trunc(Number(String(value).replace(/,/g, ""))))
          : key !== "max_tables" ? (value === true || value === "1" || value === "on" || value === "true" ? "1" : "0")
                                 : String(Math.max(0, Math.trunc(Number(value)) || 0));
  await runQuery(`INSERT INTO casino_settings (key, value, updated, actor) VALUES (?, ?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated, actor = excluded.actor`,
                 [key, v, clock(), actor ? String(actor).slice(0, 60) : null]);
  return loadSettings(true);
}

// ── persistence ──
// 1.99aoj (review): the key the web routes cache a table's public view under (casino/routes.js, up to 1 s) - one key never
// names two different states. rev alone can: a step that saved inside its transaction and then rolled back (restore) hands the next
// save that same rev again, so a view built in between (an uncharged line's chips on the felt) would be served as the later state.
// So + a generation that every save and every roulette restore bumps (memory only, never sent), + who is masked now (an unseated
// person - a web wheel's host - turning incognito changes the view and no rev), + a wheel's place on the stream.
const viewGens = new WeakMap();
const viewMoved = (T) => { if (T && typeof T === "object") viewGens.set(T, (viewGens.get(T) || 0) + 1); };
function viewKey(T) {
  const masked = Object.keys(T.veil || {}).filter((u) => V.masked(T, u)).sort().join(",");
  const k = `${T.id}:${T.rev}:${viewGens.get(T) || 0}:${masked}`;
  return T.game === "roulette" ? `${k}:${S.stream.table === T.id ? 1 : 0}:${S.stream.queue.indexOf(T.id)}` : k;
}
async function save(T) {
  T.rev = (T.rev || 0) + 1;
  viewMoved(T);
  T.updated = clock();
  await runQuery(`INSERT INTO casino_tables (id, game, status, room, host, state, rev, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(id) DO UPDATE SET status = excluded.status, room = excluded.room, state = excluded.state,
                    rev = excluded.rev, updated = excluded.updated`,
                 [T.id, T.game, T.status, T.room, T.host.uid, JSON.stringify(T), T.rev, T.created, T.updated]);
  if (!mttQuiet(T) && !quietWheel(T)) wake();
}
// h22 phase 2: a scheduled tournament's table plays in no room - its events reach nobody but its own log (the only reader of casino_events
// is Pepe's poll, rooms only), and Pepe's long-poll is woken for it only when it is on the stream slot or a room player sits there
const isMttTable = (T) => !!(T && T.tourney && T.tourney.kind === "mtt");
const mttQuiet = (T, extra) => isMttTable(T) && !roomsOf(T).length && !(extra && Array.isArray(extra.rooms) && extra.rooms.length) &&
                               S.stream.table !== T.id && !T.eng.seats.some((k) => (T.players[k] || {}).via === "room");
// 1.99aof (ENGINE-6): a web-only wheel (the lobby, or a room wheel with no room left) - its events reach no room, so nothing of it is for
// Pepe's poll (rooms only) unless it is on the stream slot: no casino_events row (below) and no early wake of his long-poll
const quietWheel = (T, extra) => !!T && T.game === "roulette" && !roomsOf(T).length && !(extra && Array.isArray(extra.rooms) && extra.rooms.length) &&
                                 S.stream.table !== T.id;

// ── events (the cursor Pepe long-polls; public only) ──
async function emit(T, kind, text, extra) {
  const ts = clock();
  // 1.99ox: every room the table plays in hears it (an event can name its own rooms: a push / a room leaving)
  const rs = roomsOf(T);
  // 1.99ajw casino2 rework (casino/veil.js): Pepe's Camfrog line - a masked player who plays from the website is their label there too
  const data = Object.assign({ text: text ? V.maskText(T, String(text), { webOnly: true, fresh: true }) : "" }, rs.length > 1 ? { rooms: rs } : {}, T.game === "roulette" ? { game: "roulette" } : {}, extra || {});
  const quiet = (isMttTable(T) || T.game === "roulette") && !rs.length && !(Array.isArray(data.rooms) && data.rooms.length);
  if (!quiet) {
    const r = await runQuery("INSERT INTO casino_events (table_id, room, ts, kind, data) VALUES (?, ?, ?, ?, ?)",
                             [T.id, T.room || (Array.isArray(data.rooms) && data.rooms[0]) || null, ts, kind, JSON.stringify(data)]);
    if (r && r.id) S.lastSeq = Math.max(S.lastSeq, r.id);
  }
  if (text) {
    // 1.99ajw casino2 rework (casino/veil.js): the table's log (the website's) is written with every label in force
    T.log.push({ ts, text: V.maskText(T, String(text), { fresh: true }).slice(0, 240) });   // (verify: fresh - the labels in force)
    if (T.log.length > C.LOG_KEEP) T.log.splice(0, T.log.length - C.LOG_KEEP);
  }
  if (!mttQuiet(T, extra) && !quietWheel(T, extra)) wake();
}
/** h22 phase 2: an event that belongs to no table (a scheduled tournament's room line: table_id = the tournament's id, kind "mtt") */
async function emitRaw(tableId, room, kind, data) {
  const r = await runQuery("INSERT INTO casino_events (table_id, room, ts, kind, data) VALUES (?, ?, ?, ?, ?)", [tableId, room || null, clock(), kind, JSON.stringify(data || {})]);
  if (r && r.id) S.lastSeq = Math.max(S.lastSeq, r.id);
  wake();
}
function wake() {
  S.stateSeq += 1;          // 1.99aoj(b): a poll that last saw an older state_seq answers at once (poll: state_after) - no lost wake
  for (const w of Array.from(S.waiters)) { S.waiters.delete(w); w(); }
}

// ── players ──
async function userRow(uid) {
  const r = await getQuery("SELECT userId, username, displayname, camfrogUsername, casino_banned, class, points_balance FROM users WHERE userId = ?", [uid]);
  return r[0] || null;
}
async function isHighRoller(uid) {
  const r = await getQuery("SELECT role FROM user_roles WHERE userId = ?", [uid]).catch(() => []);
  return r.some((x) => String(x.role).toLowerCase() === HIGH_ROLLER);
}
async function dupOf(uid) {
  const r = await getQuery("SELECT dup_of FROM welcome_bonus WHERE userId = ?", [uid]).catch(() => []);
  return (r[0] && r[0].dup_of) || null;
}
const ipHash = (ip) => (ip ? crypto.createHash("sha256").update("casino|" + String(ip)).digest("hex").slice(0, 16) : null);

function rateOk(uid) {
  const t = clock();
  const list = (S.rate.get(uid) || []).filter((x) => t - x < 2000);
  if (list.length >= 12) { S.rate.set(uid, list); return false; }
  list.push(t);
  S.rate.set(uid, list);
  return true;
}

// ── a new table ──
/** a blackjack table's limits: [min, max] for a normal or a 💎 High Roller table (the current settings) */
function bjLimits(high) {
  const st = S.settings;
  return high ? [st.bj_hr_min_bet || C.HR_MIN_BET, st.bj_hr_max_bet || C.HR_MAX_BET] : [st.bj_min_bet || C.MIN_BET, st.bj_max_bet || C.MAX_BET];
}
function newTableObject(host, room, high, theme) {
  const id = crypto.randomBytes(5).toString("hex");
  const [minBet, maxBet] = bjLimits(high);
  return {
    id, game: "bj", status: "open", room: room || null, host: { uid: host.uid, name: host.name }, created: clock(),
    client_seed: fair.newClientSeed(), eng: E.newTable({ numDecks: C.DECKS, minBet, maxBet, hitSoft17: true }), high_stakes: !!high,
    players: {}, escrowed: {}, autobet: [], lastbet: {}, pending: {}, missed: {}, afk: {},
    empty_windows: 0, dl: { bet: null, ins: null, turn: null }, turn: null, turn_token: 0,
    round: null, intent: null, opno: 0, multi: [], log: [], last_round: null, rev: 0, closed_at: null,
    theme: themes.clean(theme, "bj"),          // 1.99amf h20: for the table's whole life (casino/themes.js; absent = classic)
  };
}

const nextRoundNo = (T) => T.eng.round_no + (["betting", "idle"].includes(T.eng.phase) ? 1 : 0);
const spinId = (T, n) => `cbj:${T.id}:r${n}`;
const opKey = (T, n, uid, op) => `cbj:${T.id}:r${n}:${uid}:${op}:${++T.opno}`;

// ── money steps (intent journal) ──
/** Charge a stake: journal the intent, charge by key, then apply(); on a failed charge -> {ok:false, msg}. */
async function stake(T, uid, amount, op, type, apply) {
  const n = nextRoundNo(T);
  const key = opKey(T, n, uid, op);
  T.intent = { key, uid, amount, op, ts: clock() };
  await save(T);
  const r = await money.charge(key, uid, amount, type);
  if (!r.ok) {
    T.intent = null;
    await save(T);
    if (r.code === "E_INSUFFICIENT") {
      const u = await userRow(uid);
      return { ok: false, msg: `insufficient PAT (need ${fmt(amount)}, you have ${fmt(u ? u.points_balance : 0)})` };
    }
    return { ok: false, msg: "charge failed" };
  }
  T.escrowed[uid] = (T.escrowed[uid] || 0) + amount;
  (T.stakes || (T.stakes = [])).push({ key, uid, amount, op, round: n });
  T.intent = null;
  apply();
  await save(T);
  return { ok: true };
}

/** Return every stake still held for `uid` (or everyone) in the CURRENT betting window.
 *  1.99aoj (the close-refund fix): a refund whose credit is REFUSED (the account is gone) is OWED - T.owed[<the stake's key>:refund], kind
 *  "refund", the same store and clock as an owed payout (payOwed; casino/owed.js) - and leaves T.stakes / T.escrowed (supply.js counts it
 *  there). It used to stay in T.stakes "for retry", and closeTable then closed the table anyway: the stake was lost. Its key is the refund's
 *  own, so a refund that did land replays instead of paying twice; the table is never closed while it is owed (closeTable freezes it). */
async function refundHeld(T, uid, why) {
  const keep = [];
  for (const s of T.stakes || []) {
    if (uid && s.uid !== uid) { keep.push(s); continue; }
    const type = `blackjack refund (${why})`;
    const r = await money.credit(s.key + ":refund", s.uid, s.amount, type);
    if (!r.ok) {
      OW.owe(T, s.key + ":refund", { uid: s.uid, amount: s.amount, round: s.round, kind: "refund", type, code: r.code }, clock(), C.OWED_RETRY_MS);
      console.error(`[casino] ${T.id}: refund ${s.key} (${fmt(s.amount)} PAT to ${s.uid}) refused (${r.code}) - kept owed at the table, tried again in ${C.OWED_RETRY_MS / 60000} min`);
    }
    T.escrowed[s.uid] = Math.max(0, (T.escrowed[s.uid] || 0) - s.amount);
    if (!T.escrowed[s.uid]) delete T.escrowed[s.uid];
  }
  T.stakes = keep;
}

/** The House can cover this round if `extra` more is staked? (stakes x2 must fit; Pepe's _bj_cover) */
async function cover(T, extra) {
  const staked = Object.values(T.escrowed).reduce((s, v) => s + Number(v || 0), 0);
  const jp = await money.houseBalance();
  const room = Math.floor(jp / C.COVER_MULT) - staked;
  return { ok: extra <= room, room: Math.max(0, room) };
}

// ── the betting window ──
async function openRound(T, first) {
  T.dl = { bet: null, ins: null, turn: null };
  T.turn = null;
  E.openBetting(T.eng);
  T.escrowed = {};
  T.stakes = [];
  T.empty_windows = 0;
  // the round's seed is committed NOW, before anyone bets
  const n = T.eng.round_no + 1;
  const seed = fair.newServerSeed();
  T.round = { no: n, seed, commitment: fair.commitment(seed), settle: null };
  await runQuery(`INSERT OR REPLACE INTO casino_rounds (table_id, round_no, commitment, client_seed, num_decks, created)
                  VALUES (?, ?, ?, ?, ?, ?)`, [T.id, n, T.round.commitment, T.client_seed, T.eng.num_decks, clock()]);
  // bets queued during the last round are charged now
  for (const [uid, amt0] of Object.entries(T.pending)) {
    const p = T.players[uid];
    const amt = Math.min(amt0, T.eng.max_bet);
    if (!T.eng.seats.includes(uid) || amt < T.eng.min_bet || !p) continue;
    if (!(await cover(T, amt)).ok) continue;
    const r = await stake(T, uid, amt, "bet", "blackjack bet", () => {
      E.placeBet(T.eng, uid, p.name, amt);
      T.lastbet[uid] = amt;
    });
    await emit(T, "line", r.ok ? `✅ ${p.name} is in for ${fmt(amt)}.` : `⚠️ ${p.name}'s queued bet didn't go through — ${r.msg}.`);
  }
  T.pending = {};
  const secs = first ? C.OPEN_SECS : C.BET_SECS;
  T.dl.bet = clock() + secs * 1000;
  const ab = T.autobet.length && !first ? " (autobet players are in automatically)" : "";
  await advertRepeat(T);                  // 1.99pc: a round is about to start - remind the advertised rooms (rate-limited)
  await emit(T, "betting", `🃏 Betting open — !bet ${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)}. Dealing in ${secs}s (or !bj deal).${ab}`,
             { round_no: n, commitment: T.round.commitment, secs });
  await save(T);
}

async function placeAutobets(T) {
  for (const uid of T.autobet.slice()) {
    if (!T.eng.seats.includes(uid)) { T.autobet = T.autobet.filter((k) => k !== uid); continue; }
    if (uid in T.eng.bets) continue;
    const amt = Math.min(T.lastbet[uid] || 0, T.eng.max_bet);
    const p = T.players[uid];
    if (!p || amt < T.eng.min_bet) continue;
    if (!(await cover(T, amt)).ok) continue;
    const r = await stake(T, uid, amt, "bet", "blackjack autobet", () => E.placeBet(T.eng, uid, p.name, amt));
    if (!r.ok) {
      T.autobet = T.autobet.filter((k) => k !== uid);
      await emit(T, "line", `⚠️ ${p.name}'s autobet is off — ${r.msg}.`);
      continue;
    }
    await emit(T, "line", `🔁 ${p.name} auto-bets ${fmt(amt)}.`);
  }
}

function forget(T, uid) {
  for (const m of ["lastbet", "pending", "missed", "afk"]) delete T[m][uid];
  T.autobet = T.autobet.filter((k) => k !== uid);
}

async function beginRound(T) {
  // 1.99aoj review: a table that waits for an owed payout before it closes deals no round (cmdDeal, the bet clock, autobets) - its
  // window's stakes went back at the close (closeTable), so a deal would pay or collect on PAT nobody holds
  if (T.closing) return false;
  if (T.eng.phase !== "betting") return false;
  await placeAutobets(T);
  if (!E.hasBet(T.eng)) return false;
  T.dl.bet = null;
  // strikes for seated players who sat this round out
  for (const k of T.eng.seats.slice()) {
    if (k in T.eng.bets) { T.missed[k] = 0; continue; }
    T.missed[k] = (T.missed[k] || 0) + 1;
    if (T.missed[k] >= C.MISS_LIMIT) {
      const name = (T.players[k] || {}).name || k;
      try { E.leave(T.eng, k); } catch (e) { /* not seated */ }
      forget(T, k);
      await emit(T, "line", `💤 ${name} left the table — no bet for ${C.MISS_LIMIT} rounds.`);
    }
  }
  const n = T.eng.round_no + 1;
  const shoe = S.hooks.shoe ? S.hooks.shoe(T, n) : fair.shuffleShoe(T.eng.num_decks, T.round.seed, T.client_seed, n);   // tests only
  let events;
  try {
    events = E.startRound(T.eng, shoe, T.round.commitment);
  } catch (e) {
    if (!(e instanceof E.BJError)) throw e;
    await emit(T, "line", `can't deal: ${e.message}`);
    return false;
  }
  T.stakes = [];        // the stakes are in play now: settle pays them out
  T.last_activity = clock();
  await runQuery("UPDATE casino_rounds SET dealt = ?, players = ? WHERE table_id = ? AND round_no = ?",
                 [clock(), JSON.stringify(T.eng.round_players.map((k) => ({ uid: k, name: (T.players[k] || {}).name, bet: T.eng.bets[k] }))),
                  T.id, n]);
  await render(T, events);
  return true;
}

// ── rendering engine events: texts, deadlines, settlement ──
function actedText(ev) {
  const a = ev.action;
  if (a === "hits" || a === "doubles") return `${ev.name} ${a} → ${E.cardsStr(ev.cards)} = ${ev.value}${ev.bust ? " — BUST!" : ""}`;
  if (a === "stands") return `${ev.name} stands on ${ev.value}`;
  if (a === "splits") return `${ev.name} splits ${E.cardsStr(ev.cards)}`;
  return `${ev.name} ${a}`;
}

async function render(T, events) {
  for (const ev of events) {
    const t = ev.t;
    if (t === "round_start") {
      T.last_round = null;
      await emit(T, "round", `🃏 Blackjack Round ${ev.round_no} — dealing.`, { round_no: ev.round_no, commitment: ev.commitment });
    } else if (t === "deal") {
      const parts = ev.hands.map((h) => `${h.name} ${E.cardsStr(h.cards)}=${h.value}${h.blackjack ? " BJ!" : ""}`);
      await emit(T, "deal", `🂠 Pepe shows ${E.cardStr(ev.dealer_up)} + 🂠  |  ` + parts.join(" · "));
    } else if (t === "insurance_offer") {
      T.dl.ins = clock() + C.INS_SECS * 1000;
      await emit(T, "insurance", `🛡️ Pepe shows an Ace — insurance open ${C.INS_SECS}s. !insurance (costs half your bet, pays 2:1 if Pepe has blackjack).`);
    } else if (t === "insurance_result") {
      if (!ev.dealer_bj) await emit(T, "line", "No dealer blackjack — play on.");
    } else if (t === "prompt") {
      const opts = ["!hit", "!stand"];
      if (ev.can_double) opts.push("!double");
      if (ev.can_split) opts.push("!split");
      const lbl = ev.num_hands > 1 ? ` (hand ${ev.hand_index + 1}/${ev.num_hands})` : "";
      T.turn_token += 1;
      T.turn = { uid: ev.who, hand_index: ev.hand_index, token: T.turn_token };
      T.dl.turn = clock() + C.ACT_SECS * 1000;
      const p = T.players[ev.who] || {};
      await emit(T, "prompt", `➡️ @${ev.name}${lbl}: ${E.cardsStr(ev.cards)} = ${ev.value}${ev.soft ? " soft" : ""}.  ${opts.join(" · ")}`,
                 { to: p.camfrog || null, uid_hash: uidHash(ev.who) });
    } else if (t === "acted") {
      await emit(T, "line", "• " + actedText(ev));
    } else if (t === "dealer_reveal") {
      T.dl.turn = null; T.turn = null;
      await emit(T, "line", `🂠 Pepe reveals ${E.cardsStr(ev.cards)} = ${ev.value}${ev.blackjack ? " — BLACKJACK" : ""}.`);
    } else if (t === "dealer_draw") {
      await emit(T, "line", `Pepe draws ${E.cardStr(ev.card)} → ${ev.value}.`);
    } else if (t === "settle") {
      T.round.settle = "pending";
      await save(T);
      await settle(T);
    } else if (t === "round_end") {
      await afterRound(T);
    }
  }
}
const uidHash = (uid) => crypto.createHash("sha256").update("seat|" + uid).digest("hex").slice(0, 12);

/** A settled round's MONEY: the payouts, then the House legs (lost stakes in, the winners' profit out - the Fed flash first when it would
 *  take the House below its hard floor). Every leg is keyed, so running it again changes nothing that was done. 1.99aoh: factored
 *  out of settle() so a copied table (casino/retire.js) pays a round decided on the other database WITHOUT its reveal, events or rewards;
 *  `strict` (the retire) throws on a refused payout instead of logging it. 1.99aoj: otherwise a refused payout is answered in
 *  `refused` [{key, uid, amount}] - settle() keeps it owed (payOwed); the House legs count it as paid (its PAT stays at the table, owed).
 *  -> {lostTotal, totalBet, totalPaid, profit, refused} */
async function settleMoney(T, opts) {
  const strict = !!(opts && opts.strict);
  const ev = T.eng.results;
  const n = T.eng.round_no;
  let lostTotal = 0, totalBet = 0, totalPaid = 0;
  const refused = [];
  for (const r of ev.results) {
    if (r.total_payout > 0) {
      const key = `cbj:${T.id}:r${n}:${r.key}:pay`;
      const pr = await money.credit(key, r.key, r.total_payout, "blackjack payout");
      if (!pr.ok && strict) throw Object.assign(new Error(`payout ${r.total_payout} to ${r.key} refused (${pr.code})`), { code: pr.code });
      if (!pr.ok) {
        console.error(`[casino] ${T.id} r${n}: payout ${r.total_payout} to ${r.key} refused (${pr.code}) - kept owed at the table, tried again in ${C.OWED_RETRY_MS / 60000} min`);
        refused.push({ key, uid: r.key, amount: r.total_payout, code: pr.code || null });
      }
    }
    lostTotal += r.lost; totalBet += r.total_bet; totalPaid += r.total_payout;
  }
  if (S.hooks.crash === "payouts") throw new Error("test crash after the payouts"); // tests only
  // the House: lost stakes in, the winners' profit out (flash first when it would go below its hard floor)
  const profit = Math.max(0, totalPaid - (totalBet - lostTotal));
  if (lostTotal > 0) await money.house(`cbj:${T.id}:r${n}:house+`, spinId(T, n), null, lostTotal);
  if (profit > 0) {
    const key = `cbj:${T.id}:r${n}:house-`;
    const fl = await money.flashCover(key, profit);
    await money.house(key, spinId(T, n), null, -profit);
    const left = await money.houseBalance();
    if (left < 0 && !fl.used) console.warn(`[casino] UNCOVERED ${T.id} r${n}: the House is at ${left} after paying ${profit} (no flash)`);
  }
  return { lostTotal, totalBet, totalPaid, profit, refused };
}

// ── 1.99aoj (the blackjack payout fix): a payout whose credit was REFUSED stays owed ──
// money.credit is refused only when ledger.post finds no account to credit (the account is gone; a merged one is followed). Before, settle()
// logged that and went on: the payout was lost (the stake had left the wallet, the House legs counted the payout as paid). Now, like the
// Hold'em cash-out fix (holdem.js refusedOut), it stays at the table, owed: T.owed[<its payout key cbj:<table>:r<n>:<uid>:pay>] = {uid,
// amount, round, since, tries, next} (supply.js counts it as PAT at the table), and the round is not marked done ('owed') while it is the
// table's round. payOwed - the retry hook - credits it again by that SAME key: money.credit looks the key up first, so a payout lands once,
// ever (a re-run, a restart, a payout that landed while the table thought it was owed: all replay). It runs on the table's clock every
// OWED_RETRY_MS (tickOnce), at every boot (recover: everything owed at once) and before the table closes. The table keeps playing
// meanwhile; it is never CLOSED with a payout owed (closeTable): it stays open, frozen - no new bets, autobets or queued bets (T.closing,
// seatChecks) - and the payout that lands closes it.
// 1.99aoj (the close-refund fix, casino/owed.js): a stake refund refused when a player leaves the betting window or the table closes
// (refundHeld) and the refund of a stake a restart caught in its intent (recover) are owed the same way - their own <stake key>:refund,
// kind "refund" - and an owner settles any of them on /admin/casino/owed (retry now, redirect, write off to the House).
const owedCount = (T) => OW.count(T);
const owedDue = (T, t) => OW.due(T, t);
/** a payout of round n is still owed (a refund never holds a round's "done") */
const payoutOwed = (T, n) => Object.values(T.owed || {}).some((o) => (o.kind || "payout") === "payout" && o.round === n);
/** a settled round's refused payouts -> owed (the same key twice - a settle run again after a crash - stays one entry) */
function owe(T, n, refused) {
  for (const x of refused || []) OW.owe(T, x.key, { uid: x.uid, amount: x.amount, round: n, kind: "payout", type: "blackjack payout", code: x.code }, clock(), C.OWED_RETRY_MS);
}
/** each owed payout / refund (all, or the ones whose clock ran out) credited again by its own key. Saves nothing. -> how many are still owed */
async function retryOwed(T, all) {
  await OW.retry(T, { all, t: clock(), ms: C.OWED_RETRY_MS });
  if (T.round && T.round.settle === "owed" && !payoutOwed(T, T.round.no)) T.round.settle = "done";
  return owedCount(T);
}
/** once an owed item is settled (its retry, or an owner's on /admin/casino/owed): the frozen round is done when no payout of it is owed,
 *  and a table whose close waited closes once nothing is owed. Saves. -> true when the table closed */
async function owedSettled(T) {
  if (T.round && T.round.settle === "owed" && !payoutOwed(T, T.round.no)) T.round.settle = "done";
  if (!owedCount(T) && T.closing) {
    const why = T.closing;
    delete T.closing;
    return closeTable(T, why);
  }
  await save(T);
  return false;
}
/** the retry hook (the table's clock, recover): pays what it can; a table whose close waited on it closes once nothing is owed.
 *  -> true when the table closed */
async function payOwed(T, all) {
  await retryOwed(T, all);
  return owedSettled(T);
}

/** Pay a settled round. Every step is keyed, so running it again (recovery) changes nothing that was done. */
async function settle(T) {
  const ev = T.eng.results;
  const n = T.eng.round_no;
  const OUT = { blackjack: "BJ", win: "WIN", push: "PUSH", lose: "LOSS", bust: "BUST" };
  const { lostTotal, profit, refused } = await settleMoney(T);
  owe(T, n, refused);                     // 1.99aoj: a refused payout stays owed at the table (payOwed tries it again by its key)
  const summ = [];
  for (const r of ev.results) {
    const parts = r.hands.map((h) => `${h.value} ${OUT[h.outcome]}`);
    const ins = r.insurance ? (r.insurance.won ? " ins✔" : " ins✘") : "";
    const net = r.total_payout - r.total_bet;
    summ.push(`${r.name}: ${parts.join(", ")}${ins} (${net > 0 ? "+" + fmt(net) : net < 0 ? fmt(net) : "±0"})`);
  }
  const d = ev.dealer;
  const dtag = d.bust ? " BUST" : d.blackjack ? " BJ" : "";
  // 1.99mw: every seat's rewards (hands / naturals / natural drops / win XP / gang rep) on the site - keyed, so a re-run counts nothing twice
  const drops = await rewards.blackjackRound(T, n, ev.results, C.DROP_REF_BET);
  if (S.hooks.crash === "settle") throw new Error("test crash mid-settle");          // tests only
  const net = lostTotal - profit;
  await emit(T, "settle", `🏁 Pepe ${d.value}${dtag} — ` + summ.join(" | "), {
    round_no: n, dealer: d,
    // 1.99mw: no Camfrog names here any more - the site awards every seat (rewards.js), Pepe awards nothing for a backend round
    results: ev.results.map((r) => ({ name: r.name, total_bet: r.total_bet,
                                      total_payout: r.total_payout, hands: r.hands.map((h) => ({ outcome: h.outcome, bet: h.bet, is_bj: h.is_bj })) })),
  });
  if (net) await emit(T, "line", `🏦 House ${net > 0 ? "wins" : "pays out"} ${fmt(Math.abs(net))} PAT this round ${net > 0 ? "into" : "from"} the casino jackpot.`);
  for (const d of drops) await emit(T, "line", dropLine((T.players[d.uid] || {}).name || "someone", d.item));
  // the last round on the felt, and the reveal
  // 1.99ajw casino2 rework: the felt's last round (and casino_rounds.results - the history, the fairness record) is written with a
  // masked player's label + seat id (casino/veil.js); the seat id lets the felt match a result to its seat when two labels are alike
  T.last_round = {
    round_no: n, dealer: d,
    players: ev.results.map((r) => ({ name: V.nameOf(T, r.key, r.name), seat: V.seatOf(T, r.key), net: r.total_payout - r.total_bet, total_bet: r.total_bet, total_payout: r.total_payout,
      insurance: r.insurance, hands: r.hands.map((h) => ({ cards: h.cards, value: h.value, bet: h.bet, payout: h.payout,
      net: h.payout - h.bet, outcome: h.outcome, is_bj: h.is_bj, doubled: h.doubled, split: h.from_split })) })),
  };
  await runQuery("UPDATE casino_rounds SET server_seed = ?, shoe = ?, results = ?, revealed = ? WHERE table_id = ? AND round_no = ?",
                 [T.round.seed, JSON.stringify(T.eng.shoe), JSON.stringify(T.last_round), clock(), T.id, n]);
  await emit(T, "reveal", `🔐 Shuffle proof for round ${n}: ${fairLink(T, n)}`,
             { round_no: n, commitment: T.round.commitment, server_seed: T.round.seed, client_seed: T.client_seed });
  T.last_revealed = n;
  T.escrowed = {};
  T.stakes = [];        // this round's doubles / splits / insurance are paid out above - nothing is held any more (a refused payout: T.owed)
  // 1.99aoj: not done while a payout of it is still owed (payOwed marks it done when the last one lands)
  T.round.settle = payoutOwed(T, n) ? "owed" : "done";
  await save(T);
}

async function afterRound(T) {
  for (const k of T.eng.leaving.slice()) {
    const name = (T.players[k] || {}).name || k;
    try { E.leave(T.eng, k); } catch (e) { /* gone */ }
    forget(T, k);
    await emit(T, "line", `🚪 ${name} left the table.`);
  }
  T.eng.leaving = [];
  if (!T.eng.seats.length) return closeTable(T, "everyone left");
  return openRound(T, false);
}

/** -> true when closed; false when a blackjack payout or refund is still owed (1.99aoj: the table stays open, frozen, until it lands) */
async function closeTable(T, reason) {
  if (T.game === "roulette") return RL.closeTable(T, reason);
  // 1.99aoj: never closed with PAT owed (a refused credit) - what was owed already is tried once more by its key, then the window's stakes
  // go back (refundHeld: a refused refund is owed too - it used to stay in T.stakes and be lost here); still owed: the table stays open,
  // taking no new bets (seatChecks), no autobets and no queued bets, with no deadline but the owed items' clock (payOwed closes it)
  if (owedCount(T)) await retryOwed(T, true);
  await refundHeld(T, null, "table closed");
  if (owedCount(T)) {
    T.closing = reason || T.closing || "closed";
    // (review: the window's bets refunded above leave the engine too - a refused refund is owed, not in play; beginRound deals nothing on
    //  a closing table either way)
    if (["betting", "idle"].includes(T.eng.phase)) {
      for (const uid of Object.keys(T.eng.bets || {})) if (!(T.stakes || []).some((s) => s.uid === uid)) delete T.eng.bets[uid];
      T.eng.insurance = {};
    }
    T.autobet = [];
    T.pending = {};
    T.dl = { bet: null, ins: null, turn: null };
    T.turn = null;
    await save(T);
    console.error(`[casino] ${T.id}: not closed (${reason || "?"}) - ${owedCount(T)} payout(s) / refund(s) still owed: the table stays open, taking no bets, until they go through`);
    return false;
  }
  delete T.closing;
  T.status = "closed";
  T.closed_at = clock();
  T.dl = { bet: null, ins: null, turn: null };
  T.turn = null;
  await emit(T, "closed", `🂠 Blackjack table closed${reason ? " — " + reason : ""}.`, { reason: reason || null });
  await save(T);
  streamGone(T.id);
  return true;
}

// ── deadlines ──
async function onBetDeadline(T) {
  T.dl.bet = null;
  if (T.eng.phase !== "betting") return;
  if (await beginRound(T)) return;
  T.empty_windows += 1;
  if (T.empty_windows >= 2) return closeTable(T, "no bets");
  T.dl.bet = clock() + C.BET_SECS * 1000;
  await emit(T, "line", `⏳ Nobody's betting — !bet in the next ${C.BET_SECS}s or the table closes.`);
  await save(T);
}

async function onInsDeadline(T) {
  T.dl.ins = null;
  if (T.eng.phase !== "insurance") return;
  await render(T, E.finishInsurance(T.eng));
  await save(T);
}

async function onTurnDeadline(T) {
  T.dl.turn = null;
  const cur = E.currentHand(T.eng);
  if (!cur || !T.turn || cur.key !== T.turn.uid) return;
  const uid = cur.key;
  const name = (T.players[uid] || {}).name || uid;
  T.afk[uid] = (T.afk[uid] || 0) + 1;
  const afk = T.afk[uid];
  if (afk >= C.AFK_LIMIT) {
    await emit(T, "line", `⏰ ${name} timed out ${afk}x — AFK: autobet off, leaving the table.`);
    T.autobet = T.autobet.filter((k) => k !== uid);
    try { E.leave(T.eng, uid); } catch (e) { /* not seated */ }
  } else {
    await emit(T, "line", `⏰ ${name} timed out — stands (${afk}/${C.AFK_LIMIT} before AFK removal).`);
  }
  T.turn = null;
  await render(T, E.act(T.eng, uid, "stand"));
  await save(T);
}

async function tickOnce() {
  const t = clock();
  for (const T of Array.from(S.tables.values())) {
    if (T.status !== "open") {
      if (T.closed_at && t - T.closed_at > (T.tourney ? TN.SNG.LINGER_MS : C.CLOSED_LINGER_MS)) S.tables.delete(T.id);   // (h22: a sit & go's results stay up a while)
      continue;
    }
    if (T.game === "roulette") {
      if (RL.due(T)) await locked(async () => {
        try { await RL.tick(T); await RL.ensureLobby(); }
        catch (e) { await RL.restore(T); console.error("[casino] roulette deadline:", e); }
      });
      continue;
    }
    if (T.game === "holdem") {
      if (!HM.due(T)) continue;
      await locked(async () => {
        if (T.status !== "open") return;
        try { await HM.tick(T); } catch (e) { console.error(`[casino] ${T.id} hold'em deadline:`, e); }
      });
      continue;
    }
    const due = (T.dl.bet && T.dl.bet <= t) ? "bet" : (T.dl.ins && T.dl.ins <= t) ? "ins" : (T.dl.turn && T.dl.turn <= t) ? "turn"
      : owedDue(T, t) ? "owed" : null;                  // 1.99aoj: an owed payout's clock (payOwed)
    if (!due) continue;
    await locked(async () => {
      if (T.status !== "open") return;
      try {
        if (due === "bet" && T.dl.bet && T.dl.bet <= clock()) await onBetDeadline(T);
        else if (due === "ins" && T.dl.ins && T.dl.ins <= clock()) await onInsDeadline(T);
        else if (due === "turn" && T.dl.turn && T.dl.turn <= clock()) await onTurnDeadline(T);
        else if (due === "owed" && owedDue(T, clock())) await payOwed(T, false);
      } catch (e) {
        console.error(`[casino] ${T.id} ${due} deadline:`, e);
      }
    });
  }
  // (1.99aof MONEY-6 / ENGINE-7: a failing lobby creation never skips the stream and tournament steps; the next tick tries again)
  if (S.settings.casino_roulette !== "off") await locked(() => RL.ensureLobby()).catch((e) => console.error("[casino] lobby wheel:", e));
  await locked(() => streamTick()).catch((e) => console.error("[casino] stream:", e));
  if (MT.due()) await locked(() => MT.tick()).catch((e) => console.error("[casino] mtt:", e));     // h22 phase 2: the scheduled tournaments' clock
  // 1.99apt: the owed book - a new item announced once, an owed one tried again on its own clock (OB.RETRY_MS)
  if (OB.due(clock())) await locked(() => OB.tick(clock())).catch((e) => console.error("[casino] owed book:", e && e.message ? e.message : e));
  // housekeeping: old events
  if (Math.random() < 0.002) runQuery("DELETE FROM casino_events WHERE ts < ?", [clock() - C.EVENT_KEEP_MS]).catch(() => {});
}

// ── boot & recovery ──
async function recover(T) {
  // 1.99aoj (casino/owed.js): an owner's redirect / write-off of an owed item that a restart caught - finished (its move landed: the item
  // closes) or dropped (nothing moved) before anything retries that item (never paid twice)
  if (T.game === "bj" && T.owed_act && (await OW.resolve(T, {}))) await save(T);
  // 1.99aoh (FAIR-1 for cards): a blackjack table copied from another database (a staging refresh) is retired, never resumed (casino/retire.js)
  if (T.game === "bj" && require("./retire").isCopy(T)) return require("./retire").bj(T, { S, clock, save, settleMoney });
  if (T.game === "roulette") return RL.recover(T);
  if (T.game === "holdem") return HM.recover(T);
  // a stake caught between its intent and the table: refund it if it was charged (nobody loses a stake to a crash)
  if (T.intent) {
    const it = T.intent;
    if (await money.isDone(it.key)) {
      const type = "blackjack refund (restart)";
      const r = await money.credit(it.key + ":refund", it.uid, it.amount, type);
      console.log(`[casino] ${T.id}: stake ${it.key} interrupted by a restart - refunded (${r.ok ? "ok" : r.code})`);
      // 1.99aoj (sweep): a refused refund used to be logged and the intent cleared - the charged stake was lost. Now it is owed (its own key)
      if (!r.ok) {
        const m = /:r(\d+):/.exec(String(it.key));
        OW.owe(T, it.key + ":refund", { uid: it.uid, amount: it.amount, round: m ? Number(m[1]) : nextRoundNo(T), kind: "refund", type, code: r.code }, clock(), C.OWED_RETRY_MS);
      }
    }
    T.intent = null;
  }
  // 1.99aoj: every payout a refused credit left owed is tried again now, by its own key; a table whose close waited on one closes
  // once nothing is owed, and stays frozen while something still is (no deadline: the owed payout's clock, payOwed, closes it)
  if (owedCount(T) || T.closing) {
    if (await payOwed(T, true)) return;
    if (T.closing) return;
  }
  // a settle that didn't finish: run it again (done steps are skipped by key)
  if (T.round && T.round.settle === "pending" && T.eng.results) {
    console.log(`[casino] ${T.id}: finishing round ${T.eng.round_no}'s settlement after a restart`);
    await settle(T);
    await afterRound(T);
    return;
  }
  // settled, but the next betting window never opened (1.99aoj: or settled with a payout still owed - it is tried on its clock)
  if (T.eng.phase === "done" && (!T.round || T.round.settle === "done" || T.round.settle === "owed")) {
    await afterRound(T);
    return;
  }
  // deadlines that ran out while we were down: a fresh full window (a player isn't timed out by our restart)
  const t = clock();
  const full = { bet: C.BET_SECS, ins: C.INS_SECS, turn: C.ACT_SECS };
  for (const k of Object.keys(full)) if (T.dl[k] && T.dl[k] < t + 1000) T.dl[k] = t + full[k] * 1000;
  // a live table with no deadline at all (shouldn't happen) gets the one its phase needs
  if (T.eng.phase === "betting" && !T.dl.bet) T.dl.bet = t + C.BET_SECS * 1000;
  if (T.eng.phase === "insurance" && !T.dl.ins) T.dl.ins = t + C.INS_SECS * 1000;
  if (T.eng.phase === "player" && !T.dl.turn) {
    const cur = E.currentHand(T.eng);
    if (cur) { T.turn = { uid: cur.key, hand_index: E.handIndex(T.eng, cur)[0], token: ++T.turn_token }; T.dl.turn = t + C.ACT_SECS * 1000; }
  }
  await save(T);
}

async function boot({ tick = true } = {}) {
  if (S.booted) return S.booted;
  S.booted = (async () => {
    await ensure();
    // 1.99alq train3 (owner answer 1): the one-time table notices' windows start at the first boot that has them (casino/notices.js)
    await require("./notices").stamp(clock()).catch((e) => console.error("[casino] notices:", e && e.message ? e.message : e));
    await loadSettings(true);
    await streamLoad();
    // h22 phase 2: the scheduled tournaments are loaded (their clocks moved by the downtime) BEFORE any table recovers a hand - nothing acts yet
    await MT.loadAll();
    const rows = await getQuery("SELECT state FROM casino_tables WHERE status = 'open'");
    for (const r of rows) {
      let T;
      try { T = JSON.parse(r.state); } catch (e) { continue; }
      S.tables.set(T.id, T);
    }
    // Every open book contributes to the shared bank limit during recovery.
    for (const T of S.tables.values()) {
      await locked(() => recover(T)).catch((e) => console.error(`[casino] recover ${T.id}:`, e));
    }
    // O2 (casino/rlstore.js audit): the roulette rows of wheels that are not open are checked once per boot, open wheels or not
    await locked(() => RL.bootAudit()).catch((e) => console.error("[casino] roulette audit:", e));
    // 1.99aoj review (the rollback runbook): owed items a rollback build closed into a table's saved row - named in the log + one ops alert
    await OW.closedAudit({ alert: S.hooks.opsAlert }).catch((e) => console.error("[casino] owed closed-table audit:", e && e.message ? e.message : e));
    if (rows.length) console.log(`[casino] loaded ${rows.length} open table(s)`);
    await locked(() => MT.recoverAll()).catch((e) => console.error("[casino] mtt recover:", e));      // h22 phase 2 (spec section 27)
    // 1.99apt: every owed-book item once at boot, after the games recovered (a payout they finished may have owed one just now)
    await locked(() => OB.tick(clock(), { all: true })).catch((e) => console.error("[casino] owed book:", e && e.message ? e.message : e));
    // (1.99aof MONEY-6 / SECURITY-4: one failed lobby creation never leaves boot rejected - boot() is memoized; the tick retries it)
    await locked(() => RL.ensureLobby()).catch((e) => console.error("[casino] lobby wheel:", e));
    if (tick && !S.tick) {
      let busy = false;
      S.tick = setInterval(() => {
        if (busy) return;
        busy = true;
        tickOnce().catch((e) => console.error("[casino] tick:", e)).finally(() => { busy = false; });
      }, C.TICK_MS);
      if (S.tick.unref) S.tick.unref();
    }
  })();
  return S.booted;
}
function stop() {
  if (S.tick) clearInterval(S.tick);
  S.tick = null;
  S.booted = null;
  S.tables.clear();
  if (S.mtts) S.mtts.clear();
  S.stream = { table: null, by: null, ts: 0, queue: [] };
  wake();
}

// ── the commands (one per verb; the same for web and room players) ──
// actor: {uid, name, username, camfrog, via: "web"|"room", iph, admin}
// quiet: the room already sees it as a public line - Pepe doesn't @-reply it (the web shows it as a status)
const R = (ok, reply, extra) => Object.assign({ ok, reply }, extra || {});

async function cmdStart(actor, room, game, blinds, words) {
  const st = await loadSettings();
  const open = Array.from(S.tables.values()).filter((t) => t.status === "open" && !isMttTable(t) && !t.lobby);   // (h22 phase 2: MTT tables don't count)
  const here = room ? open.find((t) => roomsOf(t).includes(room)) : null;      // one table per room (either game; 1.99ox: any attached room)
  if (here) {
    // (h22 review: a sit & go here isn't "!sit to join" - a buy-in amount is no entry there)
    return R(false, here.game === "roulette" ? "a 🛞 roulette wheel is open here (one table per room) — !rl help"
                    : here.tourney ? "a 🏁 Sit & Go is open here (one table per room) — !sng info shows it."
                    : here.game === "holdem" ? "a Hold'em table is already open here — !sit to join, or !holdem status."
                                             : "a blackjack table is already open — !bet to play.");
  }
  if (game !== "roulette" && (game === "holdem" ? !st.hm_enabled : !st.bj_enabled)) {
    return R(false, game === "holdem" ? "🃏 Hold'em on the site is switched off right now." : "🂠 Blackjack on the site is switched off right now.");
  }
  if (game === "roulette") {
    // 1.99aoj (D1): "!rl start [hr]" (room) / POST /api/casino/open {game: "roulette", hr} (web, room null). A 💎 High Roller wheel
    // is for High Rollers to open (and, checkSeat, to play); a web wheel is at most ONE open per host (the always-on lobby is the
    // house's); one table per room (above) and max_tables (below) as for every table.
    const ws = (words || (blinds ? [blinds] : [])).map((w) => String(w || "").trim().toLowerCase()).filter(Boolean);
    const high = ws.some((w) => HR_WORDS.includes(w));
    if (ws.some((w) => !HR_WORDS.includes(w))) return R(false, "usage: !rl start  (or !rl start hr for a 💎 High Roller wheel)", { pm: true });
    // 1.99aoj (review): the two levers short of closing all roulette - rl_hr_spin_cap 0 closes the 💎 wheels, rl_web_open says who may
    // open a web wheel of their own (a room's wheel and the lobby wheel are casino_roulette's alone)
    if (high && RL.hrClosed()) return R(false, "💎 High Roller wheels are closed right now. The normal wheels are open as usual.", { code: "E_HR_CLOSED", pm: true });
    if (high && !(await isHighRoller(actor.uid))) return R(false, HR_ONLY_OPEN, { pm: true });
    if (!room) {
      const shutWeb = await RL.webShut(actor);
      if (shutWeb) return R(false, shutWeb, { code: "E_WEB_CLOSED", pm: true });
      const mine = webWheelOf(actor.uid);
      if (mine) return R(false, "You already have a roulette wheel open — close it before you open another.", { table: mine.id, url: link(mine), pm: true });
    }
    if (st.max_tables > 0 && open.length >= st.max_tables) return R(false, `the casino has ${open.length} tables open already — join one at /tables.`, { pm: true });
    return RL.start(actor, room, false, { high });
  }
  if (st.max_tables > 0 && open.length >= st.max_tables) return R(false, `the casino has ${open.length} tables open already — join one at /tables.`);
  // 1.99amf h20: a theme word anywhere after start (casino/themes.js decide: off = dropped with a note; an unknown word refused)
  const tp = themes.pick(words || (blinds ? [blinds] : []), (w) => /^\d/.test(w) || HR_WORDS.includes(w.toLowerCase()));
  const tm = themes.mode(st);
  const th = themes.decide(tp, tm, tm === "staff" && tp.theme && tp.theme !== themes.DEFAULT ? await isSiteAdmin(actor.uid) : false, game);
  if (th.refuse) return R(false, th.refuse);
  blinds = tp.rest[0];
  const told = (out) => (th.note && out.ok ? Object.assign(out, { reply: th.note, quiet: false }) : out);
  if (game === "holdem") return told(await HM.start(actor, room, blinds, th.theme));
  // 1.99ov: "!bj start hr" (or the web's High Roller button) opens a 💎 High Roller table - High Rollers only
  const high = HR_WORDS.includes(String(blinds || "").toLowerCase());
  if (blinds && !high) return R(false, "usage: !blackjack start  (or !blackjack start hr for a 💎 High Roller table)");
  if (high && !(await isHighRoller(actor.uid))) return R(false, HR_ONLY_OPEN);
  const T = newTableObject(actor, room, high, th.theme);
  S.tables.set(T.id, T);
  V.enter(T, actor);                 // 1.99ajw casino2 rework: the opener's "opened" line and the host name follow their veil
  await save(T);
  await emit(T, "opened", `🂠 ${actor.name} opened a ${high ? "💎 High Roller " : ""}Blackjack table — Pepe deals! 6-deck shoe, blackjack pays 3:2, dealer hits soft 17. ` +
             `Bets ${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)} PAT${high ? " (High Rollers only; anyone can watch)" : ""}. Play here or on the web: ${link(T)}`,
             { client_seed: T.client_seed, url: link(T), high_stakes: high });
  // 1.99amf h20: the saloon dealer's one line when the table opens (null on classic / the switch off)
  const flav = themes.line(T, st, "bj_open", { min: fmt(T.eng.min_bet), max: fmt(T.eng.max_bet) });
  if (flav) await emit(T, "line", flav);
  await openRound(T, true);
  return told(R(true, "table open.", { table: T.id, quiet: true }));
}

async function seatChecks(T, actor) {
  // 1.99aoj: a table that waits for an owed payout / refund before it closes takes no new bets
  if (T.closing) return "this table is closing — it takes no new bets (it closes once a payout or refund it still owes goes through).";
  const u = await userRow(actor.uid);
  if (!u) return "no account found";
  if (u.casino_banned) return "🚫 you're banned from the casino.";
  if (!T.eng.seats.includes(actor.uid)) {
    if (T.eng.seats.length >= C.MAX_SEATS) return `the table's full (${C.MAX_SEATS} seats).`;
    const mine = await dupOf(actor.uid);
    for (const k of T.eng.seats) {
      if (k === mine || (await dupOf(k)) === actor.uid || (mine && (await dupOf(k)) === mine)) return "an account linked to yours is already at this table.";
    }
    if (actor.iph) {
      const same = Object.entries(T.players).filter(([k, p]) => k !== actor.uid && p.iph && p.iph === actor.iph && T.eng.seats.includes(k));
      if (same.length) {
        T.multi.push({ ts: clock(), a: actor.uid, b: same[0][0] });
        if (T.multi.length > 20) T.multi.splice(0, T.multi.length - 20);
        console.warn(`[casino] ${T.id}: two accounts from one address at one table (${actor.uid}, ${same[0][0]}) - flagged`);
      }
    }
  }
  return null;
}

function remember(T, actor) {
  const prev = T.players[actor.uid] || {};
  T.players[actor.uid] = { name: actor.name || prev.name || actor.username, username: actor.username || prev.username || null,
                           camfrog: actor.camfrog || prev.camfrog || null, via: actor.via || prev.via || "web", iph: actor.iph || prev.iph || null,
                           room: actor.room || prev.room || null };
  V.enter(T, actor, { sitting: true });   // 1.99ajw casino2 rework: a veiled player's seat is masked before any line names them
}

async function cmdBet(T, actor, amount) {
  amount = PATAmount.parse(amount == null ? "" : amount);
  if (!Number.isFinite(amount) || amount <= 0) return R(false, `usage: !bet <amount>  (${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)})`);
  const bad = await seatChecks(T, actor);
  if (bad) return R(false, bad);
  if (T.high_stakes && !(await isHighRoller(actor.uid))) return R(false, HR_ONLY_PLAY);
  if (amount < T.eng.min_bet || amount > T.eng.max_bet) {
    return R(false, `bet must be ${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)}.`);
  }
  remember(T, actor);
  const p = T.players[actor.uid];
  if (!["betting", "idle"].includes(T.eng.phase)) {
    T.pending[actor.uid] = amount;
    T.lastbet[actor.uid] = amount;
    E.sit(T.eng, actor.uid, p.name);
    await save(T);
    return R(true, `🪑 you're in for the next round — ${fmt(amount)} PAT (charged when betting opens). !bet again to change, !bj leave to cancel.`);
  }
  if (actor.uid in T.eng.bets) return R(false, `you've already bet ${fmt(T.eng.bets[actor.uid])} this round.`);
  const cv = await cover(T, amount);
  if (!cv.ok) return R(false, `🏦 the casino jackpot can't cover that bet right now — the most the table can take this round is ${fmt(cv.room)} PAT.`);
  const r = await stake(T, actor.uid, amount, "bet", "blackjack bet", () => {
    E.placeBet(T.eng, actor.uid, p.name, amount);
    T.lastbet[actor.uid] = amount;
    T.afk[actor.uid] = 0;
    T.missed[actor.uid] = 0;
    T.empty_windows = 0;
    if (!T.dl.bet && T.eng.phase === "betting") T.dl.bet = clock() + C.BET_SECS * 1000;
  });
  if (!r.ok) return R(false, `can't bet: ${r.msg}`);
  await emit(T, "line", `💰 ${p.name} bets ${fmt(amount)}.`);
  await save(T);
  return R(true, `you bet ${fmt(amount)}.`, { quiet: true });
}

async function cmdAutobet(T, actor, arg) {
  arg = String(arg == null ? "" : arg).toLowerCase().replace(/,/g, "");
  if (["off", "stop", "no", "0"].includes(arg)) {
    T.autobet = T.autobet.filter((k) => k !== actor.uid);
    await save(T);
    return R(true, "🔁 autobet OFF.");
  }
  const bad = await seatChecks(T, actor);
  if (bad) return R(false, bad);
  if (T.high_stakes && !(await isHighRoller(actor.uid))) return R(false, HR_ONLY_PLAY);
  let amount = null;
  if (arg && !["on", "yes"].includes(arg)) {
    amount = PATAmount.parse(arg);
    if (!Number.isFinite(amount) || amount <= 0) return R(false, "usage: !autobet [amount|off]");
    if (amount < T.eng.min_bet || amount > T.eng.max_bet) return R(false, `autobet amount must be ${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)}.`);
  }
  if (amount === null) {
    amount = T.lastbet[actor.uid];
    if (!amount) return R(false, `bet once first, or set an amount: !autobet <${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)}>.`);
  }
  remember(T, actor);
  T.lastbet[actor.uid] = amount;
  if (!T.autobet.includes(actor.uid)) T.autobet.push(actor.uid);
  E.sit(T.eng, actor.uid, T.players[actor.uid].name);
  await save(T);
  return R(true, `🔁 autobet ON — you'll auto-bet ${fmt(amount)} each round. !autobet off to stop.`);
}

async function cmdDeal(T) {
  // 1.99aoj review: a frozen table (a payout still owed, its close asked for) deals no new round
  if (T.closing) return R(false, "this table is closing — no new rounds (it closes once a payout or refund it still owes goes through).");
  if (T.eng.phase !== "betting") return R(false, "not in the betting phase right now.");
  if (!(await beginRound(T))) return R(false, "no bets yet — !bet <amount> first.");
  await save(T);
  return R(true, "dealing.", { quiet: true });
}

async function cmdAction(T, actor, action) {
  if (T.eng.phase !== "player") return R(false, "there's no blackjack decision open right now.");
  const cur = E.currentHand(T.eng);
  if (!cur || cur.key !== actor.uid) return R(false, "it's not your turn.");
  T.afk[actor.uid] = 0;
  let extra = 0;
  if (action === "double") {
    if (!E.canDouble(T.eng)) return R(false, "you can only double on a two-card hand.");
    extra = cur.bet;
  } else if (action === "split") {
    if (!E.canSplit(T.eng)) return R(false, "you can't split that hand.");
    extra = cur.bet;
  }
  if (extra) {
    const u = await userRow(actor.uid);
    if (u && u.casino_banned) return R(false, "🚫 you're banned from the casino.");
    if (!(await cover(T, extra)).ok) return R(false, `🏦 the casino jackpot can't cover a ${action} right now.`);
    const hi = T.eng.hand_ptr;
    const r = await stake(T, actor.uid, extra, action === "double" ? `dbl${hi}` : `spl${hi}`, `blackjack ${action}`, () => {});
    if (!r.ok) return R(false, `can't ${action}: ${r.msg}`);
  }
  let events;
  try {
    events = E.act(T.eng, actor.uid, action);
  } catch (e) {
    if (!(e instanceof E.BJError)) throw e;
    return R(false, `🚫 ${e.message}`);
  }
  T.dl.turn = null; T.turn = null;
  await render(T, events);
  await save(T);
  return R(true, "ok.", { quiet: true });
}

async function cmdInsurance(T, actor) {
  if (T.eng.phase !== "insurance") return R(false, "insurance isn't open.");
  if ((T.eng.bets[actor.uid] || 0) <= 0) return R(false, "you're not in this round.");
  if (actor.uid in T.eng.insurance) return R(false, "you already took insurance.");
  const amt = E.insuranceAmount(T.eng, actor.uid);
  if (amt <= 0) return R(false, "your bet's too small to insure.");
  const u = await userRow(actor.uid);
  if (u && u.casino_banned) return R(false, "🚫 you're banned from the casino.");
  if (!(await cover(T, amt)).ok) return R(false, "🏦 the casino jackpot can't cover insurance right now.");
  const r = await stake(T, actor.uid, amt, "ins", "blackjack insurance", () => E.takeInsurance(T.eng, actor.uid));
  if (!r.ok) return R(false, `can't insure: ${r.msg}`);
  await emit(T, "line", `🛡️ ${(T.players[actor.uid] || {}).name || actor.name} takes insurance (${fmt(amt)}).`);
  await save(T);
  return R(true, `insured for ${fmt(amt)}.`, { quiet: true });
}

async function cmdLeave(T, actor) {
  if (!T.eng.seats.includes(actor.uid)) {
    if (actor.uid in T.pending) { delete T.pending[actor.uid]; await save(T); return R(true, "your queued bet is cancelled."); }
    return R(false, "you're not at the table.");
  }
  if (E.leave(T.eng, actor.uid) === false) {
    T.autobet = T.autobet.filter((k) => k !== actor.uid);
    delete T.pending[actor.uid];
    await save(T);
    return R(true, "you'll leave once this round finishes.");
  }
  // between rounds: a bet already placed in this window goes back (Pepe's engine kept it - fixed here)
  await refundHeld(T, actor.uid, "left the table");
  const name = (T.players[actor.uid] || {}).name || actor.name;
  forget(T, actor.uid);
  await emit(T, "line", `🚪 ${name} left the blackjack table.`);
  if (!T.eng.seats.length) await closeTable(T, "table empty");
  else await save(T);
  return R(true, "you left the table.", { quiet: true });
}

function statusText(T) {
  const seats = T.eng.seats.map((k) => T.eng.names[k] || (T.players[k] || {}).name || k);
  let msg = `🂠 ${T.high_stakes ? "💎 High Roller " : ""}Blackjack ${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)} — ${T.eng.phase}. Players: ` + (seats.join(", ") || "none");
  if (T.eng.phase === "betting") {
    const bets = Object.entries(T.eng.bets).map(([k, v]) => `${T.eng.names[k]} ${fmt(v)}`);
    msg += " | bets: " + (bets.join(", ") || "none yet");
  }
  return msg;
}

async function cmdEnd(T, actor) {
  if (actor.uid !== T.host.uid && !actor.admin) return R(false, "only the table starter or an admin can close it.");
  if (["insurance", "player", "dealer"].includes(T.eng.phase)) return R(false, "can't close mid-round — let it finish.");
  // 1.99aoj: a payout or refund still owed keeps it open (no new bets) - it closes by itself once that goes through
  if (!(await closeTable(T, `closed by ${actor.name}`))) return R(false, "a payout or refund at this table is still owed — it takes no new bets and closes by itself once that goes through.");
  return R(true, "table closed.", { quiet: true });
}

const HELP = "🂠 Blackjack — Pepe deals (6-deck, blackjack pays 3:2, dealer hits soft 17). !blackjack start opens a table; " +
             "!bet <amount> each round; then !hit, !stand, !double, !split, !insurance. Beat Pepe without going over 21.";

// 1.99pc: "!bj advertise <room>" / "!holdem unadvertise <room>" - the host advertises the table of this room elsewhere
const ADVERT_VERBS = ["advertise", "advert", "ad", "unadvertise", "unadvert"];
async function advertCmd(T, actor, verb, args) {
  if (!T) return R(false, "there's no casino table here to advertise.");
  const room = String((args || [])[0] || "").trim();
  if (!room) {
    const list = advertList(T).map((r) => r.name);
    return R(true, list.length ? `📣 advertised in ${list.join(", ")}. !bj advertise <room> / !bj unadvertise <room>.`
                               : "📣 usage: !bj advertise <room> (or !holdem advertise <room>) - Pepe posts this table's link there.");
  }
  return advertiseIn(T, room, actor, !verb.startsWith("un"));
}

/** Run one command on a table (or open one). verb + args as typed after !bj. -> {ok, reply, table?} */
async function run(actor, verb, args, opts) {
  opts = opts || {};
  verb = String(verb || "").toLowerCase();
  // h22: !sng - the Sit & Gos (casino/tourney.js). At a sit & go's own table the Hold'em verbs below apply (holdem.js asks TN first).
  if (opts.game === "sng") {
    if (actor.uid && !rateOk(actor.uid)) return R(false, "slow down a little.");
    return TN.run(actor, verb, Array.isArray(args) ? args : [], opts);
  }
  // h22 phase 2: !mtt - the scheduled tournaments (casino/mtt.js). At an MTT table the Hold'em verbs below apply (holdem.js asks MT first).
  if (opts.game === "mtt") {
    if (actor.uid && !rateOk(actor.uid)) return R(false, "Slow down a little.");
    return MT.run(actor, verb, Array.isArray(args) ? args : [], opts);
  }
  const target = opts.table ? S.tables.get(opts.table) : null;
  if (opts.game === "roulette" || (target?.game === "roulette" && actor.via === "web" && !opts.game)) {
    if (actor.uid && !rateOk(actor.uid)) return R(false, "Slow down a little.", { pm: true });
    try { return await RL.run(actor, verb, args, opts); }
    catch (e) { await RL.restore(target); throw e; }
  }
  if (target?.game === "roulette") {
    if (["start", "open", "new"].includes(verb)) return cmdStart(actor, opts.room, opts.game === "holdem" ? "holdem" : "bj");
    if (verb === "help") return R(true, opts.game === "holdem" ? HM.HELP : HELP);
    return R(false, "A roulette wheel is open here — use !rl.", { pm: true });
  }
  const alias = { open: "start", new: "start", go: "deal", wager: "bet", auto: "autobet", rebet: "autobet", close: "end", stop: "end",
                  quit: "leave", insure: "insurance", stay: "stand", dd: "double", table: "status", info: "status", show: "status",
                  rules: "help", how: "help", "": "status" };
  const game = opts.game === "holdem" ? "holdem" : opts.game === "bj" ? "bj" : null;
  const T = opts.table ? S.tables.get(opts.table) : null;
  const live = T && T.status === "open" ? T : null;
  // a Hold'em table here (or "!holdem ..."): its own verbs - the shared ones (!bet !stand !leave) mean the Hold'em ones
  if ((live && live.game === "holdem") || (!live && game === "holdem")) {
    if (live && game === "bj") return R(false, "a Hold'em table is running here — !holdem status.");
    if (["help", "rules", "how"].includes(verb)) return R(true, live && live.tourney ? (isMttTable(live) ? MT.HELP : TN.HELP) : HM.HELP);    // (h22 review: a sit & go's own help)
    if (actor.uid && !rateOk(actor.uid)) return R(false, "slow down a little.");
    if (["start", "open", "new", "sit", "buyin", "buy", "join"].includes(verb)) {
      const u = await userRow(actor.uid);
      if (u && u.casino_banned) return R(false, "🚫 you're banned from the casino.");
    }
    if (["start", "open", "new"].includes(verb)) return cmdStart(actor, opts.room || null, "holdem", args[0], args);
    if (ADVERT_VERBS.includes(verb)) return advertCmd(live, actor, verb, args);
    if (!live) {
      return R(false, ["status", "", "table", "info", "show"].includes(verb) ? "no Hold'em table open. Start one: !holdem start 25/50."
                                                                             : "no table open — start one with !holdem start 25/50.");
    }
    return HM.run(live, actor, verb, args);
  }
  if (live && game === "holdem") return R(false, "a blackjack table is running here — !bj status.");
  if (ADVERT_VERBS.includes(verb)) return advertCmd(live, actor, verb, args);
  verb = alias[verb] !== undefined ? alias[verb] : verb;
  if (verb === "help") return R(true, HELP);
  if (actor.uid && !rateOk(actor.uid)) return R(false, "slow down a little.");
  if (["start", "bet", "autobet"].includes(verb)) {
    const u = await userRow(actor.uid);
    if (u && u.casino_banned) return R(false, "🚫 you're banned from the casino.");
  }
  if (verb === "start") return cmdStart(actor, opts.room || null, "bj", args[0], args);
  if (verb === "fair") {
    return R(true, live && live.last_revealed ? `🔐 Shuffle proof for round ${live.last_revealed}: ${fairLink(live, live.last_revealed)}`
                                              : "🔐 No round finished at this table yet — each round's proof is posted when it ends.");
  }
  if (!T || T.status !== "open") {
    if (verb === "status") return R(false, "no blackjack table open. Start one: !blackjack start.");
    return R(false, "no blackjack table — start one with !blackjack start.");
  }
  switch (verb) {
    case "bet": return cmdBet(T, actor, args[0]);
    case "autobet": return cmdAutobet(T, actor, args[0]);
    case "deal": return cmdDeal(T);
    case "hit": case "stand": case "double": case "split": return cmdAction(T, actor, verb);
    case "insurance": return cmdInsurance(T, actor);
    case "leave": return cmdLeave(T, actor);
    case "status": return R(true, statusText(T) + ` | ${link(T)}`);
    case "end": return cmdEnd(T, actor);
    default: return R(false, "unknown !blackjack option — try: start, bet, hit, stand, double, split, status, fair.");
  }
}

/** The idempotent, serialised entry point. key: the caller's idempotency key (required). */
async function act(actor, verb, args, opts, key) {
  await boot();
  if (!key) return R(false, "missing idempotency key");
  key = String(key).slice(0, 120);
  // 1.99ajw casino2 rework (casino/veil.js): whether the person acting is veiled now - their seat is masked before a line names them
  if (actor && actor.uid && actor.veil === undefined) actor.veil = await V.kindForActor(actor);
  if (actor && actor.via === "room" && actor.uid && S.mttSeenRoom) S.mttSeenRoom.set(String(actor.uid), clock());   // (h22 phase 2: start presence)
  return locked(async () => {
    const prev = await getQuery("SELECT response FROM casino_actions WHERE key = ?", [key]);
    if (prev.length) return Object.assign(JSON.parse(prev[0].response), { replayed: true });
    let out;
    try {
      // (h22 phase 2) the caller's key reaches run(): an MTT money op writes its casino_actions row INSIDE its own transaction
      out = await run(actor, verb, Array.isArray(args) ? args : [], Object.assign({}, opts || {}, { act_key: key }));
    } catch (e) {
      console.error("[casino] act:", e);
      // (h22 review) a sit & go's entry commits before its lines and its start: after a failure there it may have gone through
      const tt = opts && opts.table ? S.tables.get(opts.table) : null;
      const mt = opts && (opts.game === "mtt" || isMttTable(tt));
      const tn = opts && (opts.game === "sng" || (tt && tt.tourney));
      const wheel = opts?.game === "roulette" || tt?.game === "roulette";
      out = R(false, wheel ? "Wheel interrupted. Check your bets before trying again." : mt ? "something went wrong — !mtt me shows whether you're in." : tn ? "something went wrong — !sng shows whether you're registered." : "something went wrong — nothing was charged.");
      const prev2 = await getQuery("SELECT response FROM casino_actions WHERE key = ?", [key]);
      if (prev2.length) return Object.assign(JSON.parse(prev2[0].response), { replayed: true });     // (an MTT op committed its answer)
    }
    const tid = out.table || (opts && opts.table) || null;
    // 1.99ajw casino2 rework (casino/veil.js): a reply that names others (!bj status, "waiting on X") names a masked player by their
    // label - to a website player always, to a Camfrog player when that player plays from the website
    const VT = tid ? S.tables.get(tid) : null;
    if (VT && out && typeof out.reply === "string") out.reply = V.maskText(VT, out.reply, { webOnly: actor && actor.via === "room", fresh: true });
    await runQuery("INSERT OR IGNORE INTO casino_actions (key, table_id, userId, response, created) VALUES (?, ?, ?, ?, ?)",
                   [key, tid, actor.uid || null, JSON.stringify(out), clock()]);
    return out;
  });
}

/** 1.99ox: cross-room play - a table plays in SEVERAL Camfrog rooms at once. T.rooms = [home, ...pushed] (T.room stays the
 *  home room = T.rooms[0], so everything that only needs "is it in a room" / the stream slot is unchanged). Still one
 *  table per room: a room can't be attached to two open tables. Events carry data.rooms = every attached room. */
const roomsOf = (T) => (Array.isArray(T.rooms) ? T.rooms : T.room ? [T.room] : []);
function setRooms(T, list) {
  T.rooms = Array.from(new Set(list.filter(Boolean)));
  T.room = T.rooms[0] || null;
}
const roomName = (id) => { const r = S.rooms.get(id); return r ? r.name : id; };
const MAX_ROOMS = 6;
// 1.99aoj (D1, review): a host's roulette wheel ON THE WEB - one opened there (T.web, wherever it plays now) or any of theirs that
// plays in no room (a room wheel moved back to the web). At most one per host: a web open and a move back to the web both ask.
const onWeb = (t) => !!t && t.game === "roulette" && t.status === "open" && !t.lobby && (t.web || !roomsOf(t).length);
const webWheelOf = (uid, but) => Array.from(S.tables.values()).find((t) => t !== but && onWeb(t) && t.host && t.host.uid === uid) || null;
// 1.99sk: a room hears a table's push (or its "left this room" notice) at most once per this long - remove / re-add can't spam
const PUSH_ANNOUNCE_MS = 10 * 60 * 1000;
/** true (and the clock restarts) when `room` may hear another `key` announcement from table T */
function annDue(T, key, room) {
  const m = T[key] && typeof T[key] === "object" ? T[key] : (T[key] = {});
  if (clock() - (m[room] || 0) < PUSH_ANNOUNCE_MS) return false;
  m[room] = clock();
  return true;
}

// 1.99aoh: a roulette wheel's stakes as its push / advert lines name them - the smallest bet and the most one player may stake
// on a spin (the rl_* settings the bet checks use). One place, so a per-wheel limit (High Roller, a per-spin snapshot) changes it once.
// 1.99aoj (D2/D3): the wheel's OWN limits - its tier (💎 High Roller or normal) and the spin's snapshot (RL.limOf)
function rlStakes(T) {
  const L = T && T.game === "roulette" ? RL.limOf(T) : RLCFG.tierLimits(S.settings, !!(T && T.high_stakes));
  return { min: Number(L.min) || 100, max: Number(L.max_spin) || 100000, straight: Number(L.caps && L.caps.straight) || 0, hr: !!(T && T.high_stakes) };
}
function rlPushText(T, also) {
  const k = rlStakes(T);
  return `🛞 ${T.host.name}'s ${k.hr ? "💎 High Roller " : ""}roulette wheel is playing in this room now — !rl red ${Math.max(500, k.min)} to bet ` +
         `(min ${fmt(k.min)} PAT a bet, up to ${fmt(k.max)} PAT per player a spin${k.hr ? "; High Rollers only, anyone can watch" : ""}). Also on the web: ${link(T)}${also || ""}`;
}

// 1.99aoj (D1, review): a room wheel going back to the web (its last room detached) becomes its host's web wheel - refused while
// that host has another one on the web (else "!rl start" + "back to the web" would open any number of them)
function twoOnWeb(T, actor) {
  if (!webWheelOf(T.host.uid, T)) return null;
  return R(false, actor.uid === T.host.uid ? "You already have a roulette wheel on the web — close it first."
                                           : "Its host already has a roulette wheel on the web — close one first.");
}

/** Push a table to a Camfrog room. mode "add" (the default): attach one more room; "remove": detach that room;
 *  room = null: back to web-only (every room detached). Host or admin. */
async function push(tableId, room, actor, mode) {
  await boot();
  return locked(async () => {
    const T = S.tables.get(tableId);
    if (!T || T.status !== "open") return R(false, "That table has closed.");
    if (isMttTable(T)) return R(false, "Tournament tables are run by the tournament.");      // (h22 phase 2)
    if (T.lobby) return R(false, "The lobby wheel stays on the web — open a room wheel with !rl start.");
    if (T.game === "roulette" && await RL.shut(actor)) return R(false, "The wheel is closed.");
    if (actor.uid !== T.host.uid && !actor.admin) return R(false, "Only the table's host or an admin can move it.");
    const cur = roomsOf(T);
    if (room && mode !== "remove") {
      if (cur.includes(room)) return R(true, "It's already playing there.", { rooms: cur });
      const r = S.rooms.get(room);
      if (!r || clock() - r.ts > C.ROOM_FRESH_MS) return R(false, "Pepe isn't in that room with the casino on right now.");
      // 1.99aoj(d): Pepe's poll says which games each room has switched on (rooms[].games); he drops every roulette line in a
      // room whose roulette toggle is off - so a wheel is refused there (an older Pepe sends no flags: allowed as before). (A card
      // table's lines aren't gated by his toggles - unchanged.)
      if (T.game === "roulette" && gameOff(r, "roulette")) return R(false, "Roulette is off in that room.");
      if (Array.from(S.tables.values()).some((t) => t.status === "open" && t.id !== T.id && roomsOf(t).includes(room))) return R(false, "That room already has a casino table.");
      if (cur.length >= MAX_ROOMS) return R(false, `A table can play in up to ${MAX_ROOMS} rooms at once.`);
      setRooms(T, cur.concat([room]));
      const how = T.game === "roulette" ? null : T.tourney ? TN.howText(T) : T.game === "holdem"
        ? `a ${T.high_stakes ? "💎 High Roller " : ""}No-Limit Hold'em table (${fmt(T.eng.sb)}/${fmt(T.eng.bb)}) — !sit <amount> to buy in (${fmt(T.min_buy)}–${fmt(T.max_buy)})`
        : `a ${T.high_stakes ? "💎 High Roller " : ""}Blackjack table — !bet <amount> to sit in (${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)})`;
      const also = cur.length ? ` Also playing in ${cur.map(roomName).join(", ")}.` : "";
      // 1.99sk: rate-limited like adverts - one "pushed" announcement per room per table per PUSH_ANNOUNCE_MS (removing and
      // re-adding a room attaches it again at once, silently); the "now also playing" line follows the same clock
      const quiet = !annDue(T, "push_ts", room);
      if (!quiet) {
        // 1.99aoh: a wheel's own line - 🛞, the game named, how to bet here and its limits (was "🂠 <host>'s a roulette wheel")
        const text = T.game === "roulette" ? rlPushText(T, also)
          : `${T.game === "holdem" ? "🃏" : "🂠"} ${T.host.name}'s ${how}. It's playing in this room now, and on the web: ${link(T)}${also}`;
        await emit(T, "pushed", text, { room_name: r.name, url: link(T), rooms: [room] });
        if (cur.length) await emit(T, "line", `🐸 This table is now also playing in ${r.name} — players there sit at the same table.`, { rooms: cur });
      }
      await save(T);
      return R(true, quiet ? `Playing in ${r.name} again (it was announced there in the last 10 minutes, so no new announcement).`
                           : "Announced in the room.", { rooms: roomsOf(T) });
    } else if (room) {
      if (!cur.includes(room)) return R(false, "It isn't playing in that room.");
      if (cur.length === 1 && T.game === "roulette" && !T.web) { const no = twoOnWeb(T, actor); if (no) return no; }
      if (annDue(T, "unpush_ts", room)) await emit(T, "unpushed", `This table left this room — play on at ${link(T)}`, { rooms: [room] });   // 1.99sk: same clock
      setRooms(T, cur.filter((x) => x !== room));
    } else {
      if (!cur.length) return R(true, "It was already web-only.");
      if (T.game === "roulette" && !T.web) { const no = twoOnWeb(T, actor); if (no) return no; }
      const due = cur.filter((x) => annDue(T, "unpush_ts", x));
      if (due.length) await emit(T, "unpushed", `This table went back to the website — play on at ${link(T)}`, { rooms: due });
      setRooms(T, []);                       // 1.99pc: a web-only table keeps its place on Pepe's stream
    }
    if (T.game === "roulette" && !roomsOf(T).length) T.web = true;     // 1.99aoj (D1, review): its host's one web wheel from now on
    await save(T);
    return R(true, T.room ? "Room removed." : "The table is web-only now.", { rooms: roomsOf(T) });
  });
}

// ── views ──
/** [{id, name}] of every room a table plays in (home first) */
const roomList = (T) => roomsOf(T).map((id) => ({ id, name: roomName(id) }));

function bjView(T) {
  const e = T.eng;
  const hidden = ["insurance", "player"].includes(e.phase);
  const dCards = e.dealer.slice();
  const dealer = hidden && dCards.length
    ? { cards: [dCards[0]], down: 1, value: E.cardValue(dCards[0]), hidden: true, bust: false, blackjack: false }
    : (() => { const v = dCards.length ? E.handValue(dCards)[0] : 0; return { cards: dCards, down: 0, value: v, hidden: false, bust: v > 21, blackjack: E.isBlackjack(dCards) }; })();
  const cur = E.currentHand(e);
  const seats = e.seats.map((k) => {
    const p = T.players[k] || {};
    // 1.99ajw casino2 rework (casino/veil.js): a veiled player's seat is masked - its label, its own seat id, veil: 1 (no avatar)
    const vl = V.masked(T, k);
    return {
      name: V.nameOf(T, k, e.names[k] || p.name || "?"), via: vl ? "web" : p.via || "web", bet: e.bets[k] || 0, pending: T.pending[k] || 0,
      insured: k in e.insurance, autobet: T.autobet.includes(k), turn: !!cur && cur.key === k, leaving: e.leaving.includes(k),
      host: k === T.host.uid, seat: V.seatOf(T, k), ...(vl ? { veil: 1 } : {}),
      hands: e.hands.filter((h) => h.key === k).map((h) => {
        const [v, soft] = E.handValue(h.cards);
        return { cards: h.cards.slice(), value: v, soft, bet: h.bet, outcome: h.outcome, payout: e.phase === "done" ? h.payout : null,
                 is_bj: h.is_bj, doubled: h.doubled, split: h.from_split, current: h === cur };
      }),
    };
  });
  let turn = null;
  if (cur && T.turn) {
    const [idx, n] = E.handIndex(e, cur);
    turn = { name: V.nameOf(T, cur.key, e.names[cur.key]), seat: V.seatOf(T, cur.key), hand_index: idx, num_hands: n, can_double: E.canDouble(e), can_split: E.canSplit(e), deadline: T.dl.turn };
  }
  const room = T.room ? S.rooms.get(T.room) : null;
  return {
    id: T.id, game: "bj", status: T.status, phase: T.status === "closed" ? "closed" : e.phase, rev: T.rev,
    // 1.99aoj review: a table whose close waits for a payout / refund it still owes (T.closing: no new bets or rounds) says so - the
    // table page drops its bet dock, the lobby card its Join (it used to read "Taking bets" until a bet was refused after the tap)
    closing: T.status === "open" && !!T.closing,
    room: T.room, room_name: room ? room.name : T.room, rooms: roomList(T), host: V.hostName(T), round_no: e.round_no,
    min_bet: e.min_bet, max_bet: e.max_bet, high_stakes: !!T.high_stakes, adverts: advertList(T), max_seats: C.MAX_SEATS, decks: e.num_decks, act_secs: C.ACT_SECS,
    theme: themes.themeOf(T, S.settings),     // 1.99amf h20: classic whenever the switch is off
    client_seed: T.client_seed, commitment: T.round ? T.round.commitment : null, commit_round: T.round ? T.round.no : null,
    dealer, seats, turn, bet_deadline: T.dl.bet, ins_deadline: T.dl.ins,
    last_round: ["betting", "idle", "done"].includes(e.phase) || T.status === "closed" ? V.maskRound(T, T.last_round) : null,
    last_revealed: T.last_revealed || null, url: link(T), log: V.maskLog(T, T.log.slice(-20)),
  };
}

function publicView(T) {
  const v = T.game === "roulette" ? RL.publicView(T) : T.game === "holdem" ? HM.publicView(T) : bjView(T);
  v.on_stream = S.stream.table === T.id;
  const qi = S.stream.queue.indexOf(T.id);
  v.stream_queue = qi >= 0 ? qi + 1 : null;
  // 1.99aoj (review, D7): a wheel an admin pinned on Pepe's stream (no 5-minute idle drop) - Host Tools' 📌 says so
  if (T.game === "roulette") v.stream_pinned = v.on_stream && !!S.stream.pin;
  return v;
}

async function meView(T, uid, opts) {
  if (!uid) return null;
  const u = await userRow(uid);
  if (!u) return null;
  const base = { name: u.displayname || u.username, balance: Number(u.points_balance) || 0, banned: !!u.casino_banned, admin: require("../siteperms").can(u, "casino.admin") };
  if (T && T.game === "roulette") return Object.assign(base, await RL.meView(T, uid, opts));
  if (T && T.game === "holdem") return Object.assign(base, await HM.meView(T, uid, u));
  const e = T ? T.eng : null;
  const cur = e ? E.currentHand(e) : null;
  return Object.assign(base, {
    high_roller: await isHighRoller(uid),
    seat: T && e.seats.includes(uid) ? V.seatOf(T, uid) : null,         // (1.99ajw casino2 rework: a masked seat's own id)
    host: !!T && T.host.uid === uid,
    bet: e ? e.bets[uid] || 0 : 0, pending: T ? T.pending[uid] || 0 : 0, autobet: !!T && T.autobet.includes(uid),
    lastbet: T ? T.lastbet[uid] || 0 : 0, my_turn: !!cur && cur.key === uid,
    can_insure: !!e && e.phase === "insurance" && (e.bets[uid] || 0) > 0 && !(uid in e.insurance),
  });
}

// 1.99aoj (contract 3): + every open roulette wheel (the lobby wheel, the web and room wheels) in the shared row shape with its
// roulette fields (RL.lobbyRow). The audience gate is the caller's (the lobby route drops them when RL.lobby(uid).on is false;
// home.js shows them only while casino_roulette is "everyone").
function lobby() {
  return Array.from(S.tables.values()).filter((t) => t.status === "open" && !t.tourney).map((T) => {    // (h22: sit & gos are TN.lobby's)
    const room = T.room ? S.rooms.get(T.room) : null;
    const base = { id: T.id, host: T.game === "roulette" && T.lobby ? "Pepe" : V.hostName(T), room: T.room, room_name: room ? room.name : T.room, rooms: roomList(T), adverts: advertList(T), url: link(T), on_stream: S.stream.table === T.id };
    if (T.game === "roulette") return Object.assign(base, RL.lobbyRow(T));
    if (T.game === "holdem") return Object.assign(base, HM.lobbyRow(T));
    return Object.assign(base, { game: "bj", phase: T.eng.phase, closing: !!T.closing, players: T.eng.seats.length, max_seats: C.MAX_SEATS,   // (1.99aoj review: closing)
                                 min_bet: T.eng.min_bet, max_bet: T.eng.max_bet, round_no: T.eng.round_no, high_stakes: !!T.high_stakes,
                                 theme: themes.themeOf(T, S.settings) });
  });
}

const getTable = (id) => S.tables.get(id) || null;
const tableForRoom = (room) => Array.from(S.tables.values()).find((t) => t.status === "open" && roomsOf(t).includes(room)) || null;

// ── Pepe's stream: ONE table on the OBS games overlay at a time (the user's D9) ──
// First come takes the slot; a later request joins a FIFO queue (with its place); an admin can override (the bumped
// table goes back to the HEAD of the queue). The slot is released when its table closes or goes back to web-only, or
// after STREAM_IDLE_MS with no round dealt; the next queued table (still open and still in a room) then takes it.
const STREAM_IDLE_MS = 5 * 60 * 1000;
async function streamSave() {
  await runQuery(`INSERT INTO casino_settings (key, value, updated, actor) VALUES ('stream_slot', ?, ?, 'casino')
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated`, [JSON.stringify(S.stream), clock()]);
}
async function streamLoad() {
  try {
    const r = await getQuery("SELECT value FROM casino_settings WHERE key = 'stream_slot'");
    if (r[0]) {
      const v = JSON.parse(r[0].value);
      S.stream = { table: v.table || null, by: v.by || null, ts: Number(v.ts) || 0, queue: Array.isArray(v.queue) ? v.queue.slice(0, 50) : [] };
      if (v.table && v.pin) S.stream.pin = true;        // 1.99aoj (D7): an admin-pinned wheel stays pinned across a restart
    }
  } catch (e) { /* a fresh database */ }
}
// 1.99pc: any open table can be on Pepe's stream - a web-only one too (the poll always carries the stream table)
const streamable = (id) => { const T = S.tables.get(id); return !!T && T.status === "open"; };
async function streamAdvance() {
  while (S.stream.queue.length) {
    const id = S.stream.queue.shift();
    if (!streamable(id)) continue;
    S.stream.table = id; S.stream.ts = clock(); S.stream.by = "queue"; delete S.stream.pin;
    const T = S.tables.get(id);
    T.last_activity = Math.max(T.last_activity || 0, clock());
    await emit(T, "stream", `📺 This ${T.game === "roulette" ? "roulette" : T.game === "holdem" ? "Hold'em" : "blackjack"} table is on Pepe's stream now.`, { on: true });
    break;
  }
  await streamSave();
}
/** a table closed / went web-only: free its slot (and its place in the queue) */
function streamGone(id) {
  S.stream.queue = S.stream.queue.filter((x) => x !== id);
  if (S.stream.table === id) {
    S.stream.table = null;
    delete S.stream.pin;
    streamAdvance().catch((e) => console.error("[casino] stream:", e));
  } else {
    streamSave().catch(() => {});
  }
}
/** 1.99aoj (D7): a lobby wheel's rotation - its successor takes its place on the stream (the slot, with an admin's pin, or its
 *  place in the queue). -> true when it had one */
function streamHandOff(from, to) {
  let moved = false;
  if (S.stream.table === from) { S.stream.table = to; S.stream.ts = clock(); moved = true; }
  const i = S.stream.queue.indexOf(from);
  if (i >= 0) { S.stream.queue[i] = to; moved = true; }
  if (moved) streamSave().catch((e) => console.error("[casino] stream:", e));
  return moved;
}
async function streamTick() {
  const id = S.stream.table;
  if (id) {
    const T = S.tables.get(id);
    if (!streamable(id)) { S.stream.table = null; delete S.stream.pin; await streamAdvance(); return; }
    // 1.99aoj (D7): a wheel an admin pinned there stays (the lobby can wait a while for its first bet); it leaves when it closes
    // (its successor takes the pin), when it is taken off, or when another table takes the slot
    if (!(S.stream.pin && T.game === "roulette") && clock() - Math.max(T.last_activity || 0, S.stream.ts || 0) > STREAM_IDLE_MS) {
      S.stream.table = null;
      delete S.stream.pin;
      await emit(T, "stream", "📺 Off Pepe's stream — no round in 5 minutes.", { on: false });
      await streamAdvance();
    }
  } else if (S.stream.queue.length) {
    await streamAdvance();
  }
}
/** on: ask for the stream (host or admin; admins may override), off: leave it / the queue.
 *  1.99aoj (D7): an admin who puts a roulette wheel there with pin true PINS it - exempt from the 5-minute idle drop */
async function stream(tableId, on, actor, override, pin) {
  await boot();
  return locked(async () => {
    const T = S.tables.get(tableId);
    if (!T || T.status !== "open") return R(false, "That table has closed.");
    if (T.game === "roulette" && ((T.lobby && !actor.admin) || await RL.shut(actor))) return R(false, "The lobby stream is managed by an admin.");
    if (isMttTable(T) && !(actor.admin && override)) return R(false, "Tournament tables are run by the tournament.");      // (h22 phase 2: only an admin's override)
    if (actor.uid !== T.host.uid && !actor.admin) return R(false, "Only the table's host or an admin can put it on the stream.");
    if (!on) {
      const had = S.stream.table === T.id || S.stream.queue.includes(T.id);
      if (S.stream.table === T.id) await emit(T, "stream", "📺 Off Pepe's stream.", { on: false });
      streamGone(T.id);
      return R(true, had ? "Off the stream." : "It wasn't on the stream.");
    }
    const pinIt = T.game === "roulette" && !!actor.admin && pin === true;     // (review: opt-in - a plain admin stream keeps the idle drop)
    const PINNED = " Pinned: it stays there until it closes or is taken off.";
    const pinned = () => { if (pinIt) S.stream.pin = true; else delete S.stream.pin; return pinIt ? { pinned: true } : {}; };
    if (S.stream.table === T.id) {
      if (pinIt && !S.stream.pin) { S.stream.pin = true; await streamSave(); return R(true, "It's on the stream already." + PINNED, { pinned: true }); }
      return R(true, "It's on the stream already.", S.stream.pin ? { pinned: true } : {});
    }
    const cur = S.stream.table && streamable(S.stream.table) ? S.tables.get(S.stream.table) : null;
    if (!cur) {
      S.stream.queue = S.stream.queue.filter((x) => x !== T.id);
      Object.assign(S.stream, { table: T.id, by: actor.name, ts: clock() });
      const pn = pinned();
      T.last_activity = Math.max(T.last_activity || 0, clock());
      await emit(T, "stream", `📺 This ${T.game === "roulette" ? "roulette" : T.game === "holdem" ? "Hold'em" : "blackjack"} table is on Pepe's stream now.`, { on: true });
      await streamSave();
      return R(true, "It's on Pepe's stream." + (pn.pinned ? PINNED : ""), pn);
    }
    if (override && actor.admin) {
      S.stream.queue = [cur.id].concat(S.stream.queue.filter((x) => x !== T.id && x !== cur.id));
      Object.assign(S.stream, { table: T.id, by: actor.name + " (admin)", ts: clock() });
      const pn = pinned();
      T.last_activity = Math.max(T.last_activity || 0, clock());
      await emit(cur, "stream", "📺 An admin moved Pepe's stream to another table — this one is next in line.", { on: false });
      await emit(T, "stream", `📺 This ${T.game === "roulette" ? "roulette" : T.game === "holdem" ? "Hold'em" : "blackjack"} table is on Pepe's stream now.`, { on: true });
      await streamSave();
      return R(true, "It's on Pepe's stream (override)." + (pn.pinned ? PINNED : ""), pn);
    }
    if (!S.stream.queue.includes(T.id)) S.stream.queue.push(T.id);
    await streamSave();
    const pos = S.stream.queue.indexOf(T.id) + 1;
    // 1.99akb casmask: the OTHER table's host as that table's own veil shows them (this reply never went through act()'s mask, which
    // only knows the asker's table): their label to a website asker always, to a Camfrog one when that host plays from the website
    const curHost = actor && actor.via === "room" ? V.camName(cur, cur.host.uid, cur.host.name) : V.hostName(cur);
    return R(true, `Pepe's stream is showing ${curHost}'s table — you're ${pos === 1 ? "next" : "number " + pos} in line.`, { queued: pos });
  });
}

// ── 1.99pc: ADVERTS - announce a table in Camfrog rooms without playing it there ──
// The host (or an admin) advertises a table in one or more of Pepe's casino rooms: Pepe posts ONE line there (game, host,
// stakes, free seats, 💎, the link) and repeats it when a round / hand is about to start, at most every 10 minutes per room
// per table. Nothing else goes to an advertised room - no gameplay events, no commands, no hole cards (that's push).
// Pepe checks each room's backend switch and game toggle before posting.
const ADVERT_REPEAT_MS = 10 * 60 * 1000;
const MAX_ADVERTS = 10;
const advertsOf = (T) => (Array.isArray(T.adverts) ? T.adverts : []);
const advertList = (T) => advertsOf(T).map((id) => ({ id, name: roomName(id) }));
function advertText(T) {
  if (T.game === "roulette") {
    // 1.99aoh: 🛞 + the game + its limits (an advertised room only hears this line - no !rl there, so the web link is the way in)
    const k = rlStakes(T);
    return `📣 🛞 ${k.hr ? "💎 High Roller " : ""}Roulette at ${T.host.name}'s wheel — single zero, bets from ${fmt(k.min)} PAT, ` +
           `up to ${fmt(k.max)} PAT per player a spin${k.hr ? " (High Rollers only)" : ""}. Play on the web: ${link(T)}`;
  }
  if (T.tourney) return `📣 🏁 Sit & Go at ${T.host.name}'s table — ${TN.howText(T)}. Play on the web: ${link(T)}`;   // h22
  const hm = T.game === "holdem";
  const stakes = hm ? `blinds ${fmt(T.eng.sb)}/${fmt(T.eng.bb)}` : `bets ${fmt(T.eng.min_bet)}–${fmt(T.eng.max_bet)}`;
  const free = Math.max(0, (hm ? HM.HC.MAX_SEATS : C.MAX_SEATS) - T.eng.seats.length);
  return `📣 ${T.high_stakes ? "💎 High Roller " : ""}${hm ? "No-Limit Hold'em" : "Blackjack"} at ${T.host.name}'s table — ${stakes}, ` +
         `${free} seat${free === 1 ? "" : "s"} free${T.high_stakes ? " (High Rollers only)" : ""}. Play on the web: ${link(T)}`;
}
const roomFresh = (id) => { const r = S.rooms.get(id); return !!r && clock() - r.ts < C.ROOM_FRESH_MS; };
/** a room by id or display name (case-insensitive) among the rooms Pepe serves right now */
function findRoom(q) {
  q = String(q || "").trim().toLowerCase();
  if (!q) return null;
  const fresh = Array.from(S.rooms.values()).filter((r) => roomFresh(r.id));
  return fresh.find((r) => r.id.toLowerCase() === q) || fresh.find((r) => r.name.toLowerCase() === q) || null;
}
/** on: advertise the table in `room` (posts the line now); off: stop. Host or admin. */
async function advertiseIn(T, room, actor, on) {
  if (T?.lobby) return R(false, "The lobby wheel stays on the web — open a room wheel with !rl start.");
  if (T?.game === "roulette" && await RL.shut(actor)) return R(false, "The wheel is closed.");
  if (!T || T.status !== "open") return R(false, "That table has closed.");
  if (isMttTable(T)) return R(false, "Tournament tables are run by the tournament.");      // (h22 phase 2)
  if (actor.uid !== T.host.uid && !actor.admin) return R(false, "Only the table's host or an admin can advertise it.");
  const r = findRoom(room) || (advertsOf(T).includes(room) ? { id: room, name: roomName(room) } : null);
  if (!r) return R(false, "Pepe isn't in that room with the casino on right now.");
  const cur = advertsOf(T);
  // 1.99aoj(d): Pepe posts an advert only where that game's toggle is on - an advert into a room with it off would never be posted
  if (on && gameOff(S.rooms.get(r.id), T.game)) return R(false, `${GAME_NAME[T.game] || "That game"} is off in that room.`);
  if (!on) {
    if (!cur.includes(r.id)) return R(false, "It isn't advertised there.");
    T.adverts = cur.filter((x) => x !== r.id);
    // 1.99se: the last post time stays - stop + advertise again can't re-post inside the 10 minutes (spam guard)
    await save(T);
    return R(true, `No more adverts in ${r.name}.`, { adverts: advertList(T) });
  }
  if (roomsOf(T).includes(r.id)) return R(false, "It's already playing in that room.");
  if (!cur.includes(r.id) && cur.length >= MAX_ADVERTS) return R(false, `A table can be advertised in up to ${MAX_ADVERTS} rooms.`);
  if (!cur.includes(r.id)) T.adverts = cur.concat([r.id]);
  // 1.99se: rate-limited - Pepe posts the line in a room at most once per ADVERT_REPEAT_MS per table (asking again, or
  // stop + advertise, inside that window only keeps the room on the list; the next round / hand reminds it when due)
  const last = (T.advert_ts || {})[r.id] || 0;
  if (clock() - last < ADVERT_REPEAT_MS) {
    await save(T);
    const mins = Math.max(1, Math.ceil((ADVERT_REPEAT_MS - (clock() - last)) / 60000));
    return R(true, `Advertised in ${r.name} — Pepe posted it there recently; the next reminder is in about ${mins} min.`, { adverts: advertList(T) });
  }
  T.advert_ts = Object.assign({}, T.advert_ts || {}, { [r.id]: clock() });
  await emit(T, "advert", advertText(T), { rooms: [r.id], url: link(T), game: T.game, high_stakes: !!T.high_stakes });
  await save(T);
  return R(true, `Advertised in ${r.name}.`, { adverts: advertList(T) });
}
async function advertise(tableId, room, actor, on) {
  await boot();
  return locked(() => advertiseIn(S.tables.get(tableId), room, actor, on));
}
/** a round / hand is about to start: repeat the advert in the rooms not reminded for 10 minutes */
async function advertRepeat(T) {
  const due = advertsOf(T).filter((id) => roomFresh(id) && !roomsOf(T).includes(id) && clock() - ((T.advert_ts || {})[id] || 0) >= ADVERT_REPEAT_MS);
  if (!due.length) return;
  T.advert_ts = Object.assign({}, T.advert_ts || {});
  for (const id of due) T.advert_ts[id] = clock();
  await emit(T, "advert", advertText(T), { rooms: due, url: link(T), game: T.game, high_stakes: !!T.high_stakes, repeat: true });
}

/** 1.99pc: every open table, short (Pepe lists them as links when someone asks for a game in chat) */
function openList() {
  return Array.from(S.tables.values()).filter((t) => t.status === "open" && !t.tourney && t.game !== "roulette").map((T) => {   // (h22: sit & gos: TN.openList)
    const hm = T.game === "holdem";
    return { id: T.id, game: hm ? "holdem" : "bj", host: T.host ? V.camName(T, T.host.uid, T.host.name) : null, high_stakes: !!T.high_stakes, url: link(T),
             players: T.eng.seats.length, max_seats: hm ? HM.HC.MAX_SEATS : C.MAX_SEATS,
             sb: hm ? T.eng.sb : null, bb: hm ? T.eng.bb : null, min_bet: hm ? null : T.eng.min_bet, max_bet: hm ? null : T.eng.max_bet,
             rooms: roomsOf(T) };
  });
}

// ── Pepe's long-poll ──
// 1.99aoj(d) (contract 5): a room entry may carry games: {bj, holdem, roulette} - that room's game toggles in Pepe
// (_feature_on('_game_*_enabled')). Pepe's poll says them each heartbeat: an entry without them (an older Pepe - a rollback) clears
// them, so unknown = on, as before. Only the bot act route's own note of a room ({keepGames: true}: it never carries flags) keeps
// what the last poll said.
const GAMES = ["bj", "holdem", "roulette"];
const GAME_NAME = { bj: "Blackjack", holdem: "Hold'em", roulette: "Roulette" };
function gamesOf(g) {
  if (!g || typeof g !== "object" || Array.isArray(g)) return null;
  const out = {};
  for (const k of GAMES) if (typeof g[k] === "boolean") out[k] = g[k];
  return Object.keys(out).length ? out : null;
}
/** a room Pepe said has `game` switched off (never true for a room whose flags are unknown) */
const gameOff = (r, game) => !!(r && r.games && r.games[game] === false);
function noteRooms(rooms, opts) {
  const t = clock(), keep = !!(opts && opts.keepGames);
  for (const r of Array.isArray(rooms) ? rooms.slice(0, 50) : []) {
    if (!r || typeof r !== "object") continue;
    const id = String(r.id || "").slice(0, 64);
    if (!/^[\w .'&!@#()\-]{1,64}$/.test(id)) continue;
    const games = gamesOf(r.games) || (keep ? (S.rooms.get(id) || {}).games : null) || null;
    S.rooms.set(id, Object.assign({ id, name: String(r.name || id).replace(/[\u0000-\u001f]/g, " ").slice(0, 64), ts: t }, games ? { games } : {}));
  }
}
/** the rooms Pepe serves now: {id, name, busy} (+ games when Pepe sent them; with game "roulette" - a wheel's - off: that room
 *  has roulette off, so Host Tools greys it and push / advertise refuse it) */
function freshRooms(game) {
  const t = clock();
  return Array.from(S.rooms.values()).filter((r) => t - r.ts < C.ROOM_FRESH_MS).map((r) => Object.assign({ id: r.id, name: r.name,
    busy: !!tableForRoom(r.id) }, r.games ? { games: Object.assign({}, r.games) } : {}, game === "roulette" ? { off: gameOff(r, "roulette") } : {}));
}

async function roomTables() {
  const list = [];
  for (const T of S.tables.values()) {
    if (!roomsOf(T).length && S.stream.table !== T.id) continue;      // 1.99pc: + the stream table, wherever it plays
    // 1.99ajw casino2 rework: Pepe's OBS board draws this state - a veiled player is masked here, at the source (casino/veil.js)
    if (T.status === "open") await refreshVeil(T);
    // 1.99aoj (review): a wheel's rules.bank_straight as of now (read-only, at most every 5 s) - not whatever its last web view left
    if (T.game === "roulette" && T.status === "open") await RL.bankRefresh(T);
    list.push(T);
  }
  // 1.99aoj (review): the views are built in ONE locked step (synchronous, after the awaits above), so none is of a step still in
  // its transaction - a line that rolls back never reaches the board (D5: its chips on the felt) under a rev the next save hands out again
  return locked(() => {
    const tables = {}, priv = {};
    for (const T of list) {
      tables[T.id] = publicView(T);
      if (T.game === "holdem") Object.assign(priv, HM.privateFor(T));
    }
    return { tables, private: priv };
  });
}

/** Events after `after` for tables in a room (Pepe's), waiting up to waitMs for the first one. The `private` part
 *  (hole cards of room players, by Camfrog name) only ever goes to Pepe (bot token), never into an event.
 *  1.99aoh(a): + `now` (this server's clock, ms) so Pepe can place the site's deadlines (land_at, spin.started_at) on his own. */
async function poll(after, waitMs, stateAfter) {
  await boot();
  // 1.99aoj(b) (contract 5): state_after - the state_seq of Pepe's last answer. A table state he draws changed since (any
  // wake(), also one with no event row: a web-only wheel on the stream, a wake that found no waiter) answers at once instead of
  // waiting; a value from another process (a restart) too. An older Pepe sends none: he waits as before.
  const sa = stateAfter == null || stateAfter === "" || !Number.isFinite(Number(stateAfter)) ? null : Math.trunc(Number(stateAfter));
  const changed = () => sa !== null && S.stateSeq !== sa;
  // 1.99aoh(a): the poll BARRIER. A locked step (a roulette draw, a deal) emits - and wakes this long-poll - INSIDE its
  // transaction, before its COMMIT and before the live table takes the new state (copy-then-commit). Woken there, a poll used to
  // read the uncommitted rows and draw roomTables() from the live table as it was BEFORE the step (a draw's board still "Place your
  // bets", the old rev) - then the post-commit wake found no waiter and Pepe's board waited out his next long-poll (up to 7 s of an
  // 8 s spin). Queueing behind the casino lock lets that step finish first. Never around roomTables(): refreshVeil -> persistVeil
  // takes the lock itself (a deadlock).
  // 1.99aoh(a) review: the rows AND the cursor's top come from that ONE locked step - nothing of a casino step is between its
  // INSERT and its COMMIT while it runs, so both are COMMITTED data. The cursor used to come from S.lastSeq, which an INSERT bumps
  // before its transaction is known to commit: a step that rolled back (its line never sent) left it one past the committed top, and
  // since AUTOINCREMENT rolls back too, the retried step's line got that same seq - below Pepe's cursor, never posted.
  const snapshot = (from) =>
    locked(async () => ({
      rows: from == null ? [] : await getQuery("SELECT seq, table_id, room, ts, kind, data FROM casino_events WHERE seq > ? AND room IS NOT NULL ORDER BY seq LIMIT 200", [from]),
      top: ((await getQuery("SELECT MAX(seq) AS s FROM casino_events"))[0] || {}).s || 0,
    }));
  // a client with no cursor yet (or one from another database - a staging refresh) starts from now: no replay
  if (Number(after) < 0 || Number(after) > S.lastSeq) {
    const { top } = await snapshot(null);
    const seq = S.stateSeq;              // (read before the tables: a change while they are built is newer than this)
    return Object.assign({ cursor: top, events: [], stream: S.stream.table }, await roomTables(), { private_mtt: [], now: clock(), state_seq: seq });
  }
  after = Math.max(0, Math.trunc(Number(after) || 0));
  let snap = await snapshot(after);
  // (no await between this check and the waiter's registration: a wake can't fall in between)
  if (!snap.rows.length && waitMs > 0 && !changed()) {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(tm); S.waiters.delete(done); resolve(); };
      const tm = setTimeout(done, waitMs);
      S.waiters.add(done);
    });
    snap = await snapshot(after);          // (the wake may have come from inside a locked step: let it commit - or roll back - first)
  }
  // the state_seq this answer stands for: read after the barrier (every step that woke it has committed) and before the tables
  // are built, so a change made while they are built (refreshVeil awaits) is newer than it - Pepe's next poll answers at once
  const seq = S.stateSeq;
  const events = snap.rows.map((r) => ({ seq: r.seq, table: r.table_id, room: r.room, ts: r.ts, kind: r.kind, data: JSON.parse(r.data) }));
  return Object.assign({ cursor: events.length ? events[events.length - 1].seq : Math.max(after, snap.top), events, stream: S.stream.table },
                       await roomTables(), { private_mtt: await locked(() => MT.privateMtt()).catch(() => []), now: clock(), state_seq: seq });
}

async function fairRecord(tableId, round) {
  await ensure();
  const r = (await getQuery("SELECT * FROM casino_rounds WHERE table_id = ? AND round_no = ?", [tableId, Math.trunc(Number(round) || 0)]))[0];
  if (!r) return null;
  const game = S.tables.get(tableId)?.game || (await getQuery("SELECT game FROM casino_tables WHERE id = ?", [tableId]))[0]?.game;
  const rec = { game, table: r.table_id, round: r.round_no, commitment: r.commitment, client_seed: r.client_seed, num_decks: r.num_decks,
                server_seed: r.revealed ? r.server_seed : null, shoe: r.revealed && r.shoe ? JSON.parse(r.shoe) : null,
                results: r.revealed && r.results ? JSON.parse(r.results) : null, created: r.created, dealt: r.dealt, revealed: r.revealed };
  // 1.99ajw casino2 rework (casino/veil.js): a veiled player in the round reads as their label / "someone" (never the players column)
  if (rec.results) {
    let players = [];
    try { players = r.players ? JSON.parse(r.players) : []; } catch (e) { players = []; }
    rec.results = (await V.maskRounds(r.table_id, [{ results: rec.results, players }]))[0].results;
  }
  if (rec.server_seed) {
    const v = game === "roulette" ? fair.verifySpin(rec) : fair.verify({ commitment: rec.commitment, server_seed: rec.server_seed, client_seed: rec.client_seed, round: rec.round,
                            num_decks: rec.num_decks, shoe: rec.shoe });
    rec.verified = v.ok;
    if (game === "roulette") Object.assign(rec, { pocket: v.pocket, pocket_ok: v.pocket_ok, commitment_ok: v.commitment_ok });
  }
  return rec;
}

/** Signed-in player's own last hands. Raw account ids and unshown opponent cards never leave here. */
async function myHands(uid, limit) {
  await ensure();
  if (!uid) return [];
  const rows = await getQuery(`SELECT r.*, a.replay, ((CASE WHEN json_valid(t.state) THEN json_extract(t.state, '$.tourney.id') END) IS NOT NULL) AS tny FROM casino_rounds r
    JOIN casino_tables t ON t.id = r.table_id AND t.game = 'holdem'
    LEFT JOIN casino_actions a ON a.key = 'hm-replay:' || r.table_id || ':' || r.round_no
    WHERE r.revealed IS NOT NULL AND json_valid(r.players) AND EXISTS
      (SELECT 1 FROM json_each(r.players) p WHERE json_extract(p.value, '$.uid') = ?)
    ORDER BY r.revealed DESC, r.table_id, r.round_no DESC LIMIT ?`, [uid, Math.max(1,Math.min(20,Math.trunc(Number(limit)||20)))]);
  const out = [];
  for (const r of rows) {
    const players = JSON.parse(r.players), index = players.findIndex((p) => p.uid === uid);
    if (index < 0) continue;
    const result = r.results ? JSON.parse(r.results) : {};
    const replay = r.replay ? JSON.parse(r.replay) : null;
    const source = replay ? replay.players : players.map((p) => ({ uid:p.uid, name:p.name, seat:uidHash(p.uid), stack:p.stack }));
    const live = S.tables.get(r.table_id);
    if (live) await refreshVeil(live);
    const masked = (await V.maskRounds(r.table_id,[{players,results:{hand_no:r.round_no,players:source.map((p)=>({name:p.name,seat:p.seat})),shown:result.shown||[],winners:result.winners||[]}}]))[0].results;
    const shoe = r.shoe ? JSON.parse(r.shoe) : [];
    const labels = source.map((p,i) => ({ name:masked.players[i].name, seat:masked.players[i].seat, stack:p.stack,
      cards:p.uid===uid ? shoe.slice(index*2,index*2+2) : ((result.shown||[]).find((s)=>s.seat && s.seat===p.seat)||{}).cards || null }));
    const steps = replay ? replay.steps.map((s) => ({street:s.street,action:s.action,amount:s.amount,board:s.board,pot:s.pot,
      player:s.uid ? labels[source.findIndex((p)=>p.uid===s.uid)] || null : null,
      stacks:source.map((p,i)=>({seat:labels[i].seat,name:labels[i].name,stack:s.stacks[p.uid]}))})) : [];
    const mine = source.find((p)=>p.uid===uid), final = replay && replay.steps[replay.steps.length-1];
    out.push({table:r.table_id,round:r.round_no,revealed:r.revealed,proof:`/casino/fair/${r.table_id}/${r.round_no}`,tourney:!!r.tny,   // (h22: a sit & go hand - chips, not PAT)
      cards:shoe.slice(index*2,index*2+2),board:result.board||[],pots:masked.winners,shown:masked.shown,players:labels,
      net:mine && final ? final.stacks[uid]-mine.stack : null,replay:steps});
  }
  return out;
}

/** 1.99ajw casino2 rework (casino/veil.js): re-read a table's veils (at most every 2 s, shared by every caller); a changed seat mask is
 *  saved under the mutex (never from inside it - the callers are the routes and Pepe's poll) */
const persistVeil = (T) => locked(() => (S.tables.get(T.id) === T ? save(T) : null));
const refreshVeil = (T) => V.refresh(T, persistVeil);

// ── Hold'em (holdem.js) on the same core ──
// h22: a sit & go hand earns no casino rewards (achievements pay PAT; win XP, gang rep and drops ride on the chips won) - tournament chips
// aren't PAT and the prizes are the payout (casino/tourney.js); a cash table's hands are unchanged
const noTourney = (fn) => (T, ...a) => (T && T.tourney ? null : fn(T, ...a));
const hmRewards = Object.assign(Object.create(rewards), { holdemPot: noTourney(rewards.holdemPot), holdemHand: noTourney(rewards.holdemHand),
                                                          holdemBoardRoyal: noTourney(rewards.holdemBoardRoyal), holdemShowdown: noTourney(rewards.holdemShowdown) });
// h22 phase 2 (1.99amj): the tournament ROUTER - holdem.js calls ROUTE for every table with a tourney block. kindOf(T): "sng" (or no kind:
// a row written before phase 2) -> casino/tourney.js (TN), "mtt" -> casino/mtt.js (MT). beforeDeal / dealt / noDealNext are phase 2's
// hooks: a sit & go deals as before (beforeDeal {deal: true}, dealt nothing, NEXT_SECS after a failed deal).
const tourneyKind = (T) => (T && T.tourney ? T.tourney.kind || "sng" : null);
const KINDS = {};
const routeOf = (T) => KINDS[tourneyKind(T)] || null;
const ROUTE = {
  beforeDeal: async (T) => { const k = routeOf(T); return k && k.beforeDeal ? k.beforeDeal(T) : { deal: true }; },
  dealt: (T, events) => { const k = routeOf(T); return k && k.dealt ? k.dealt(T, events) : null; },
  noDealNext: (T) => { const k = routeOf(T); return k && k.noDealNext ? k.noDealNext(T) : clock() + HM.HC.NEXT_SECS * 1000; },
  beforeHand: (T) => { const k = routeOf(T); return k && k.beforeHand ? k.beforeHand(T) : null; },
  afterHand: (T, ev) => { const k = routeOf(T); return k ? k.afterHand(T, ev) : save(T); },
  tick: (T) => { const k = routeOf(T); return k ? k.tick(T) : "done"; },
  due: (T) => { const k = routeOf(T); return !!(k && k.due(T)); },
  recover: (T) => { const k = routeOf(T); return k ? k.recover(T) : "done"; },
  tableVerb: (T, actor, verb, args) => { const k = routeOf(T); return k ? k.tableVerb(T, actor, verb, args) : null; },
  view: (T) => { const k = routeOf(T); return k ? k.view(T) : null; },
  meView: (T, uid, u) => { const k = routeOf(T); return k ? k.meView(T, uid, u) : null; },
  outAtDeal: (T, uid) => { const k = routeOf(T); return !!(k && k.outAtDeal && k.outAtDeal(T, uid)); },
  outNow: (T, uid) => { const k = routeOf(T); return k && k.outNow ? k.outNow(T, uid) : null; },
};
const RL = RLCFG.install({ S, clock, save, emit, fmt, link, fairLink, roomsOf, roomList, streamGone, loadSettings, userRow,
  dupOf, remember, annDue, advertCmd, advertRepeat, cmdStart, wake: (T) => { if (!mttQuiet(T) && !quietWheel(T)) wake(); },
  // 1.99aoj: the 💎 High Roller role + its text (D1/D2), a wheel's adverts for its view (D4), the stream hand-over at a lobby rotation (D7)
  isHighRoller, HR_ONLY_PLAY, advertList: (T) => advertList(T), streamHandOff: (from, to) => streamHandOff(from, to),
  viewMoved,           // (review: a restore is a new state for the view cache - viewKey)
  rlLobbyPath: () => rlLobbyPath(S.settings) });   // (1.99aoj review: "play on the web" names the lobby's Roulette tab)
const HM = require("./holdem").install({
  S, clock, save, emit, userRow, isHighRoller, dupOf, R, uidHash, fmt, link, fairLink, runQuery, streamGone, rewards: hmRewards, dropLine,
  roomsOf: (T) => roomsOf(T), roomList: (T) => roomList(T), advertList: (T) => advertList(T), advertRepeat: (T) => advertRepeat(T),
  tny: () => ROUTE,
});
// ── h22: 🏁 Sit & Gos (casino/tourney.js) on Hold'em tables ──
const TN = SNGCFG.install({ S, clock, save, emit, userRow, R, fmt, link, runQuery, streamGone, loadSettings, HM,
                            roomsOf: (T) => roomsOf(T), roomList: (T) => roomList(T) });
// h22 phase 2 (1.99amj), "sng: blind planner" - an SNG behaviour change (flagged, droppable): the scheduled tournaments' blind planner
// (casino/mttseat.js blindPlan) at a Sit & Go too. Phase 1 moves a busted button back to the nearest seat still in; a busted big or small
// blind still skipped a big blind (hmengine.startHand moves the button one seat), and going heads-up after the button busted gave last
// hand's big blind the big blind again. Now: the big blind always moves forward one seat, a small blind on last hand's small blind is dead
// (0 for that hand; the level's small blind is shown), heads-up never the big blind twice in a row. The record is T.tourney.last (dealt).
const SEATP = require("./mttseat");
const sngRoute = Object.assign(Object.create(TN), {
  beforeHand(T) {
    TN.beforeHand(T);
    const t = T.tourney, e = T.eng;
    t.dead_pending = false;
    if (!t.last || t.status !== "running") return;
    const pl = SEATP.blindPlan(HMENG.seatedWithChips(e), t.last, []);
    if (pl.fresh || !pl.bbUid) return;
    e.button = pl.button;
    if (pl.deadSb) { t.dead_pending = true; e.sb = 0; }
  },
  dealt(T, events) {
    const t = T.tourney, e = T.eng;
    t.last = { hand_no: e.hand_no, button: e.button, sb_key: e.sb_key, bb_key: e.bb_key, order: e.players.slice(), dead_sb: !!t.dead_pending };
    if (t.hand_start) Object.assign(t.hand_start, { button: e.button, sb_key: e.sb_key, bb_key: e.bb_key, order: e.players.slice(), dead_sb: !!t.dead_pending });
    if (t.dead_pending) {
      const sb = TN.levelAt(t, t.level || 0)[0];
      e.sb = sb;
      const hs = (events || []).find((x) => x.t === "hand_start");
      if (hs) hs.sb = sb;
      const i = (events || []).findIndex((x) => x.t === "blind" && x.kind === "SB" && !x.amount);
      if (i >= 0) events.splice(i, 1);
    }
    t.dead_pending = false;
  },
});
KINDS.sng = sngRoute;
// ── h22 phase 2 (1.99amj): 🏆 scheduled multi-table tournaments (casino/mtt.js) on Hold'em tables of tourney kind "mtt" ──
const core2 = { discordBridge: null };
const MT = MTCFG.install({ S, clock, save, emitRaw, userRow, R, fmt, siteBase, runQuery, getQuery, streamGone, loadSettings, HM, wake,
                           freshRooms: () => freshRooms(), streamTake: (T, mode, by, M) => streamTake(T, mode, by, M),
                           get discordBridge() { return core2.discordBridge; } });
KINDS.mtt = { beforeDeal: MT.beforeDeal, dealt: MT.dealt, noDealNext: MT.noDealNext, beforeHand: () => null, afterHand: MT.handEnd, tick: MT.tableTick,
              due: () => false, recover: MT.recoverTable, tableVerb: MT.tableVerb, view: MT.view, meView: MT.meView, outAtDeal: MT.outAtDeal, outNow: MT.outNow };
/** routes.js: the Discord bridge (index.js discordBridge) for the tournament channel posts */
const setDiscordBridge = (fn) => { core2.discordBridge = typeof fn === "function" ? fn : null; };
// 1.99aoj: the owner's tool for casino PAT owed because its credit was refused (casino/owed.js; /admin/casino/owed, casino/owedweb.js)
const OWT = OW.install({ S, clock, save, locked,
  games: { bj: { after: (T) => owedSettled(T) },
           holdem: { after: (T) => HM.owedSettled(T), retrySeat: (T, uid) => HM.retrySeat(T, uid), dropSeat: (T, uid, o) => HM.dropSeat(T, uid, o) } } });

/**
 * h22 phase 2: put a tournament's final table on Pepe's stream (internal, not locked: called inside the MTT's locked job after a commit).
 * mode "take" | "queue" | "off". A tournament table on the slot (a sit & go's or another MTT's) is never pre-empted: T goes into the queue
 * after the last tournament table already queued. A cash table on the slot is pre-empted by "take": it goes to the head of the queue with
 * its own line. -> {line} for the tournament's rooms (null = nothing to say)
 */
async function streamTake(T, mode, by, M) {
  if (!T || T.status !== "open" || mode === "off") return null;
  const no = M ? M.no : "?";
  const held = MT.sceneHeld();
  const onNow = held ? `📺 The final table of #${no} goes on Pepe's stream as soon as the current show ends.` : `📺 The final table of #${no} is on Pepe's stream now.`;
  if (S.stream.table === T.id) return { line: null };
  const cur = S.stream.table && streamable(S.stream.table) ? S.tables.get(S.stream.table) : null;
  const take = async () => {
    S.stream.queue = S.stream.queue.filter((x) => x !== T.id);
    Object.assign(S.stream, { table: T.id, by: by || `tournament #${no}`, ts: clock() });
    T.last_activity = Math.max(T.last_activity || 0, clock());
    await emit(T, "stream", "📺 This Hold'em table is on Pepe's stream now.", { on: true });
  };
  if (!cur) { await take(); await streamSave(); return { line: onNow }; }
  if (cur.tourney) {
    if (!S.stream.queue.includes(T.id)) {
      let at = 0;
      S.stream.queue.forEach((id, i) => { const Q = S.tables.get(id); if (Q && Q.tourney) at = i + 1; });
      S.stream.queue.splice(at, 0, T.id);
    }
    await streamSave();
    return { line: `📺 The final table of #${no} is next on Pepe's stream, after the current tournament table.` };
  }
  if (mode === "take") {
    S.stream.queue = [cur.id].concat(S.stream.queue.filter((x) => x !== T.id && x !== cur.id));
    await emit(cur, "stream", `📺 Pepe's stream moved to the final table of tournament #${no} - this table is next in line.`, { on: false });
    await take();
    await streamSave();
    return { line: onNow };
  }
  if (!S.stream.queue.includes(T.id)) S.stream.queue.push(T.id);
  await streamSave();
  return { line: `📺 The final table of #${no} is in line for Pepe's stream.` };
}

/**
 * h22 phase 2: the table a room player's bare Hold'em verb (!call, !fold, ...) is for - TURN FIRST: (1) the TOURNAMENT table where it is
 * their turn right now (at two at once: the one whose turn clock runs out first); (2) the room's table if they sit there; (3) the only
 * tournament table they sit at; else, seated at more than one: ask them to use the web. -> {T} | {T: null} (nothing better than the room's
 * table: today's behaviour) | {err}. (review) Only MTT tables are looked at - a cash table (or a sit & go) elsewhere never takes a room's
 * bare verb: a game-less "!bet 5000" meant for the room's blackjack table never lands in a Hold'em pot.
 */
function tourneyTableFor(uid, room, opts) {
  uid = String(uid);
  const open = Array.from(S.tables.values()).filter((t) => t.status === "open" && t.game === "holdem" && isMttTable(t));
  const turn = open.filter((t) => t.eng.hand_active && HMENG.currentActor(t.eng) === uid);
  if (turn.length) return { T: turn.slice().sort((a, b) => (a.dl.turn || Infinity) - (b.dl.turn || Infinity))[0] };
  if (opts && opts.turnOnly) return { T: null };
  const here = room ? tableForRoom(room) : null;
  if (here && here.game === "holdem" && here.eng.seats.includes(uid)) return { T: here };
  const tn = open.filter((t) => t.eng.seats.includes(uid));
  if (tn.length === 1) return { T: tn[0] };
  if (tn.length > 1) return { err: "You're at more than one table - use the web, or !mtt me." };
  return { T: here || null };
}
const HMENG = require("./hmengine");

/** 1.99ov: the limits the lobby / pages show (blackjack normal + 💎 tables, the Hold'em blind cap + the High Roller ladder) */
function limits() {
  const [mn, mx] = bjLimits(false), [hmn, hmx] = bjLimits(true);
  // 1.99aoj (contract 3): the roulette limits a NEW spin takes (normal, and 💎 High Roller with its share of the House budget)
  const rl = RLCFG.tierLimits(S.settings, false), rh = RLCFG.tierLimits(S.settings, true);
  return { bj: { min_bet: mn, max_bet: mx, hr_min_bet: hmn, hr_max_bet: hmx },
           holdem: { sb_cap: HM.HC.SB_CAP, bb_cap: HM.HC.BB_CAP, hr_ladder: HM.HC.HR_LADDER.map(([sb, bb]) => [sb, bb]) },
           roulette: { min_bet: rl.min, max_spin: rl.max_spin, caps: rl.caps,
                       hr: { min_bet: rh.min, max_spin: rh.max_spin, caps: rh.caps, spin_cap: S.settings.rl_hr_spin_cap } } };
}

module.exports = {
  C, S, HM, TN, RL, boot, limits, HR_WORDS, roomsOf, advertise, advertRepeat, openList, ADVERT_REPEAT_MS, PUSH_ANNOUNCE_MS, stop, act, run, push, stream, poll, noteRooms, freshRooms, lobby, publicView, meView, getTable, tableForRoom,
  MT, isMttTable, tourneyTableFor, streamTake, setDiscordBridge, tourneyKind,    // h22 phase 2: the scheduled tournaments
  loadSettings, setSetting, FRONTS, frontOf, frontPath, rlLobbyPath, isSiteAdmin, fairRecord, tickOnce, ipHash, locked, ensure, HELP, link, fairLink,
  uidHash,      // 1.99ajw casino2: the table view's seat key (casino/people.js keys its seats the same way)
  refreshVeil, myHands, viewKey,  // the routes re-read a table's veils before they answer
  OW: OWT,                        // 1.99aoj: the owed-PAT tool (list / summary / recent / act)
};
