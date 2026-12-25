// gtf.js — "Grand Theft Frogger" (GTF), the crime game that ties Pepe's heists, Room Wars and gangs
// together. Pepe registers each player's heist sheet here when he publishes it, so a PATV profile
// can link it; /gtf is the overview page linking the guides and the live boards. Room Wars (gangs hold
// the chat rooms) replaced the London borough game on 2026-10-31: its map lives at /gtf/roomwars and
// London's seasons at /gtf/london (roomwars.js).
const { runQuery, getQuery } = require("./dbUtils");

const ready = runQuery(`CREATE TABLE IF NOT EXISTS heist_sheets (
  camfrog TEXT PRIMARY KEY, display TEXT, url TEXT NOT NULL, cls TEXT, updated INTEGER)`).catch(() => {});

const LINKS = {
  heistHelp: "/help#cat-heists",
  turfHelp: "/help#cat-heists",
  turfGuide: "/gtf/roomwars#how",           // Room Wars R8: London's pepe.publicaccess.tv/turfwars guide is frozen as an archive
  turfMap: "/gtf/roomwars",                 // R4b: the live room map on the site (pepe.publicaccess.tv/turf redirects here)
  turfArchive: "/gtf/london",               // R8: Turf Wars: London, from the saved season records
  gangs: "/gtf/gangs",                      // G1: the gang board lives on the site (Pepe's Netlify board retired)
  heistBoard: "/gtf/leaderboards",          // 1.99wg: the GTF leaderboards on the site (gtfboards.js; Pepe's Netlify board retired)
  heistMarket: "/gtf/market",               // 1.99tt: players sell heist items (heistmarket.js)
};

// ── 1.99nq: the heist minimap (/gtf) - Pepe pushes the live state of every job's target (cooldown, vault, last hit,
// heat, the heist running now) to POST /api/gtf/bot/board about once a minute and on every change while a heist runs;
// the page reads GET /api/gtf/board. Display only - nothing here decides anything. ──
const boardReady = ready.then(() => runQuery(`CREATE TABLE IF NOT EXISTS gtf_board (id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL, updated INTEGER NOT NULL)`)).catch(() => {});
let boardCache = null;          // {board, at}
const BOARD_STALE_MS = 5 * 60e3;
const OUTCOMES = new Set(["cracked", "taken", "getaway", "door", "busted", "bailed"]);
const str = (v, n) => (v == null ? null : String(v).replace(/[\u0000-\u001f]/g, " ").slice(0, n));
const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
// 1.99apv: an event job's own fields are read strictly - a real number in range or nothing (a clock drawn from milliseconds, 1e30 or
// `true` would say "closes in 20,000 days"): ends_at in epoch SECONDS (2020 .. 2100), PAT up to a trillion
const real = (v, lo, hi) => (typeof v === "number" && v >= lo && v <= hi ? Math.floor(v) : null);
const endsAt = (v) => real(v, 1577836800, 4102444800);

/** Pepe's board -> the shape the page trusts (anything unexpected dropped). */
function cleanBoard(b) {
  if (!b || typeof b !== "object") return null;
  const jobs = (Array.isArray(b.jobs) ? b.jobs : []).slice(0, 8).map((j) => {
    if (!j || !/^[a-z]{2,16}$/.test(String(j.job || ""))) return null;
    const v = j.vault && typeof j.vault === "object" ? { name: str(j.vault.name, 40), emoji: str(j.vault.emoji, 8), balance: num(j.vault.balance) } : null;
    const l = j.last && typeof j.last === "object" && OUTCOMES.has(j.last.outcome)
      ? { at: num(j.last.at), outcome: j.last.outcome, amount: num(j.last.amount), crew: num(j.last.crew) } : null;
    // 1.99apv: an event job (the holiday heist) closes at ends_at; `left` = what its vault still holds, `full` = what it began with
    // (Pepe calls it amount). Each key is there only when Pepe sent a sane value, and only on a job that closes
    const ends = endsAt(j.ends_at), left = real(j.left, 0, 1e12), full = real(j.amount, 1, 1e12);
    const c = j.convoy && typeof j.convoy === "object" ? { cargo: num(j.convoy.cargo), until: num(j.convoy.until), gang: str(j.convoy.gang, 8) } : null;
    return { job: j.job, name: str(j.name, 40) || j.job, emoji: str(j.emoji, 8) || "💰", buyin: num(j.buyin), rounds: num(j.rounds),
             heat: num(j.heat), cooldown: num(j.cooldown), ready_at: num(j.ready_at), vault: v, min_vault: num(j.min_vault),
             door_dc: j.door_dc == null ? null : num(j.door_dc), prereq: str(j.prereq, 20), open: !!j.open,
             why: str(j.why, 20), last: l, convoy: c, ...(ends ? { ends_at: ends } : {}),
             ...(ends && left !== null ? { left } : {}), ...(ends && full !== null ? { full } : {}) };
  }).filter(Boolean);
  const r = b.running && typeof b.running === "object" && /^[a-z]{2,16}$/.test(String(b.running.job || ""))
    ? { job: b.running.job, phase: b.running.phase === "running" ? "running" : "lobby", round: num(b.running.round),
        rounds: num(b.running.rounds), crew: num(b.running.crew), room: str(b.running.room, 60), since: num(b.running.since) } : null;
  return { jobs, running: r, enabled: b.enabled !== false, heat_max: num(b.heat_max) || 100 };
}

async function readBoard() {
  if (boardCache) return boardCache;
  await boardReady;
  const r = (await getQuery("SELECT data, updated FROM gtf_board WHERE id = 1").catch(() => []))[0];
  if (r) {
    try { boardCache = { board: JSON.parse(r.data), at: r.updated }; } catch (e) { boardCache = null; }
  }
  return boardCache;
}
async function boardView() {
  const c = await readBoard();
  if (!c) return { ok: true, board: null, at: null, stale: true, now: Date.now() };
  return { ok: true, board: await withVault(c.board), at: c.at, stale: Date.now() - c.at > BOARD_STALE_MS, now: Date.now() };
}

// ── 1.99apv: how much is left in an event's vault. Pepe's own word first (`left`), else the site's pool of that name (pools.js, while
// the pools live here), else the vault balance on the board; nobody knows = no `left`, and the pages show no bar. `full` = the whole
// bar: Pepe's `amount`, else the last Fed grant into the pool, else the size of the 2026 grant. ──
const EVENT_POOLS = { northpole: "northpole" };          // board job -> pools.js key
const EVENT_FULL = 20000000;
const POOL_FRESH_MS = 3000;                              // the live page asks every 2 s, per viewer
let potCache = null;            // {pool, at, v}
async function eventPot(pool) {
  if (potCache && potCache.pool === pool && Date.now() - potCache.at < POOL_FRESH_MS) return potCache.v;
  let v = null;
  try {
    if (await require("./pools").live()) {
      const r = (await getQuery("SELECT balance FROM pools WHERE key = ?", [pool]))[0];
      if (r) {
        const g = (await getQuery(`SELECT amount FROM pool_move_legs WHERE pool = ? AND amount > 0 AND move_key LIKE 'fedgrant-%:in'
                                   ORDER BY ts DESC LIMIT 1`, [pool]))[0];
        v = { left: Math.max(0, Number(r.balance) || 0), full: g ? Number(g.amount) || null : null };
      }
    }
  } catch (e) { v = null; }
  potCache = { pool, at: Date.now(), v };
  return v;
}
async function withVault(board) {
  if (!board || !Array.isArray(board.jobs) || !board.jobs.some((j) => j.ends_at)) return board;       // no event: the board as Pepe sent it
  const jobs = [];
  for (const j of board.jobs) {
    if (!j.ends_at) { jobs.push(j); continue; }
    const pot = Object.hasOwn(EVENT_POOLS, j.job) && (j.left === undefined || j.full === undefined) ? await eventPot(EVENT_POOLS[j.job]) : null;
    const left = j.left !== undefined ? j.left : pot ? pot.left : j.vault ? j.vault.balance : null;
    jobs.push(left === null ? j : Object.assign({}, j, { left, full: Math.max(left, j.full || (pot && pot.full) || EVENT_FULL) }));
  }
  return Object.assign({}, board, { jobs });
}

/** 1.99rn: a player's heist sheet link - always the site's own page (/gtf/sheet/<login>, gtfsheet.js) now; the old Netlify
 *  dossier (pepe.publicaccess.tv/sheet/...) is retired. The class comes from the sheet data (site records or Pepe's mirror),
 *  else from the old registry row Pepe used to post. */
async function sheetFor(camfrogName) {
  if (!camfrogName) return null;
  const S = require("./gtfsheet");
  const s = await S.hasSheet(camfrogName).catch(() => null);
  if (s) return s;
  await ready;
  const r = await getQuery("SELECT cls FROM heist_sheets WHERE camfrog = LOWER(?)", [String(camfrogName)]);
  return r.length ? { url: S.urlFor(camfrogName), cls: r[0].cls || "" } : null;
}

function register(app, { isBotToken, addUser }) {
  app.post("/api/heist/sheet", async (req, res) => {
    const b = req.body || {};
    if (!isBotToken(b.password)) return res.status(403).json({ success: false, error: "unauthorized" });
    const camfrog = String(b.camfrog || "").trim().toLowerCase();
    const url = String(b.url || "");
    if (!camfrog || !/^https:\/\/pepe\.publicaccess\.tv\/sheet\/[a-z0-9_-]+$/i.test(url)) {
      return res.status(400).json({ success: false, error: "camfrog and a pepe.publicaccess.tv/sheet URL required" });
    }
    await ready;
    await runQuery(`INSERT INTO heist_sheets (camfrog, display, url, cls, updated) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(camfrog) DO UPDATE SET display = excluded.display, url = excluded.url,
                    cls = excluded.cls, updated = excluded.updated`,
      [camfrog, String(b.display || "").slice(0, 60), url, String(b.cls || "").slice(0, 30), Date.now()]);
    res.json({ success: true });
  });

  app.post("/api/gtf/bot/board", async (req, res) => {
    const b = req.body || {};
    if (!isBotToken(b.password)) return res.status(403).json({ ok: false, error: "unauthorized" });
    const board = cleanBoard(b.board);
    if (!board) return res.status(400).json({ ok: false, error: "board required" });
    const at = Date.now();
    boardCache = { board, at };
    await boardReady;
    await runQuery(`INSERT INTO gtf_board (id, data, updated) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data,
                    updated = excluded.updated`, [JSON.stringify(board), at]).catch((e) => console.error("[gtf] board:", e.message));
    res.json({ ok: true });
  });
  app.get("/api/gtf/board", async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await boardView());
  });

  app.get("/pondlife", (req, res) => res.redirect(301, "/gtf"));
  app.get("/gtf", addUser, async (req, res) => {
    let sheet = null;
    if (req.user && req.user.userId) {
      const u = await getQuery("SELECT camfrogUsername FROM users WHERE userId = ?", [req.user.userId]);
      sheet = u.length ? await sheetFor(u[0].camfrogUsername) : null;
    }
    let board = null;
    try { board = await boardView(); } catch (e) { board = null; }
    res.render("gtf", { user: req.user ? req.user.username : null, links: LINKS, sheet, board });
  });
}

module.exports = { register, sheetFor, LINKS, cleanBoard, boardView, _resetBoard: () => { boardCache = null; potCache = null; } };
