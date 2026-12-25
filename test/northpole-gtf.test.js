// 1.99apv north pole: the holiday heist on the GTF pages (open for days: until January 5, or until Santa's vault is empty).
//   * the board (/api/gtf/bot/board): a job may carry ends_at, left and amount, read strictly; nothing else changes for the jobs without them
//   * what's left in the vault: Pepe's word, else the site's pool, else the board's vault balance, else nothing at all
//   * /gtf's minimap: the event has its own card and its own sprite above the map, "closes in" from ends_at (days and hours, then minutes too,
//     then a clock), the vault's bar; a board without the event is drawn exactly as the four jobs always were; past ends_at there is no
//     clock, no bar, no "start it" and the card says CLOSED (a job under way still shows)
//   * /gtf/heist: the live page knows the job (its lobby, a round, the item cues, the vault) and says how long the event is open
//   * the four helpers and the lump of coal are soulbound, keep a name when Pepe's catalog doesn't list them, and are only on the market's
//     lists as "can't be sold"
//   * Pepe's overlay page (over nginx's 1 MB) arrives in pieces; the route's own token check, sha check and limits stay in force
// The page scripts run in a tiny fake DOM, as in test/gtfheist-countdown.test.js.
//   NODE_PATH=G:/PATV/node_modules node --test test/northpole-gtf.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const ejs = require("ejs");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "northpole-gtf-test-"));
process.chdir(tmp);
process.env.TZ = "UTC";                  // the pages say New York's day wherever they run
delete process.env.STAGING;
process.env.SECRET_KEY = "test-secret";
process.env.HM_NO_AUTO_SWEEP = "1";
process.env.BOTUPLOAD_DIR = path.join(tmp, "bu");
require.cache[require.resolve(path.join(repo, "achievements"))] = { id: "ach", filename: "ach", loaded: true, exports: { awardCount: async () => [], poke: () => {} } };
const express = require("express");
const { runQuery } = require(path.join(repo, "dbUtils"));
const P = require(path.join(repo, "pools"));
const GTF = require(path.join(repo, "gtf"));
const G = require(path.join(repo, "gtfstore"));
const S = require(path.join(repo, "gtfsheet"));
const H = require(path.join(repo, "gtfheist"));
const M = require(path.join(repo, "heistmarket"));
const BU = require(path.join(repo, "botupload"));

const NGINX_MAX = 1024 * 1024;           // client_max_body_size 1m
const nowS = () => Math.floor(Date.now() / 1000);
const FOUR = [
  { job: "casino", name: "Casino Job", emoji: "🎰", buyin: 1000, rounds: 10, heat: 40, cooldown: 600, ready_at: 0, vault: { name: "Casino vault", emoji: "🎰", balance: 2500000 }, min_vault: 100000, door_dc: 25, open: true },
  { job: "store", name: "Corner Store", emoji: "🏪", buyin: 250, rounds: 5, heat: 10, vault: { name: "Incentive budget", emoji: "🎁", balance: 4000000 }, open: true },
  { job: "convoy", name: "Armored Convoy", emoji: "🚚", buyin: 2000, rounds: 6, heat: 50, why: "no_convoy", open: false },
  { job: "bank", name: "Fort Knox", emoji: "🪙", buyin: 5000, rounds: 12, heat: 70, vault: { name: "Fort Knox", emoji: "🪙", balance: 9000000 }, min_vault: 1000000, door_dc: 28, prereq: "blueprints", open: true },
];
const POLE = (over) => Object.assign({ job: "northpole", name: "North Pole", emoji: "🎅", buyin: 1000, rounds: 8, heat: 0, cooldown: 1200, ready_at: 0,
  vault: { name: "Santa's vault", emoji: "🎅", balance: 19876543 }, min_vault: 250000, door_dc: 14, prereq: null, open: true, why: null, last: null, ends_at: nowS() + 5 * 3600 + 42 * 60 + 13 }, over);

let base, server;
const post = async (p, body) => {
  const raw = JSON.stringify(Object.assign({ password: "bot" }, body));
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
  const text = await r.text();
  let d = null;
  try { d = JSON.parse(text); } catch (e) { d = null; }
  return { status: r.status, body: d, sent: Buffer.byteLength(raw) };
};

test.before(async () => {
  await runQuery(`CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, displayname TEXT, password TEXT, class TEXT DEFAULT 'pleb',
                  points_balance INTEGER DEFAULT 0, camfrogUsername TEXT, level INTEGER DEFAULT 0, created_at TEXT, casino_banned INTEGER DEFAULT 0)`);
  await runQuery("CREATE TABLE transactions (transactionId TEXT PRIMARY KEY, userId TEXT, type TEXT, points INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, counterparty TEXT)");
  await runQuery("INSERT INTO users (userId, username, displayname, password, camfrogUsername, points_balance, level) VALUES ('u1', 'alice', 'Alice', 'x', 'alice', 100000, 12)");
  const app = express();
  app.use((req, res, next) => (Number(req.get("content-length") || 0) > NGINX_MAX ? res.status(413).send("413 Request Entity Too Large") : next()));
  const own = new Set(["/api/bot/upload/chunk", "/api/gtf/bot/overlay"]);       // index.js: these parse their own bodies
  app.use((req, res, next) => (own.has(req.path) ? next() : express.json()(req, res, next)));
  const deps = { isBotToken: (t) => t === "bot", addUser: (req, res, next) => next() };
  app.set("views", path.join(repo, "views"));
  app.set("view engine", "ejs");
  BU.register(app, Object.assign({ noTimers: true }, deps));
  GTF.register(app, deps);
  G.register(app, deps);
  S.register(app, deps);
  H.register(app, deps);
  M.register(app, deps);
  server = app.listen(0);
  base = "http://127.0.0.1:" + server.address().port;
  await S.init();
});
test.after(() => server && server.close());

// ── a page's own script in a tiny DOM ──
function el() {
  const cls = new Set();
  return { hidden: false, textContent: "", innerHTML: "", className: "", style: {}, attrs: {}, appendChild() {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
           classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) } };
}
function runPage(html, marker, Clock) {
  const src = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes(marker));
  assert.ok(src, "the page's script");
  const els = {}, timers = [], all = [], answer = {};
  // createElement: the pages escape with textContent -> innerHTML
  const made = () => { const e = el(); Object.defineProperty(e, "textContent", { set(v) { e.innerHTML = String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); } }); return e; };
  const document = { documentElement: { lang: "en" }, head: { appendChild() {} }, hidden: false, createElement: made, addEventListener() {},
                     getElementById: (id) => (els[id] = els[id] || el()), querySelectorAll: (q) => { all.push(q); return answer[q] || []; } };
  vm.runInNewContext(src, { document, window: {}, Date: Clock || Date, Intl, setInterval: (fn, ms) => timers.push([ms, fn]), fetch: () => new Promise(() => {}), console });
  return { els, timers, all, answer };
}
async function minimap(jobs, extra = {}, Clock) {
  const board = GTF.cleanBoard(Object.assign({ jobs, running: null, heat_max: 100 }, extra));
  const html = await ejs.renderFile(path.join(repo, "views", "gtf.ejs"), { user: null, links: GTF.LINKS, sheet: null, board: { ok: true, board, at: Date.now(), stale: false, now: Date.now() } },
                                    { root: path.join(repo, "views") });
  return Object.assign(runPage(html, "function render()", Clock), { html });
}
const cards = (s) => s.split("<article ").slice(1);

test("the board keeps ends_at for the event job and adds nothing to the others", () => {
  const end = nowS() + 3600;
  const b = GTF.cleanBoard({ jobs: [POLE({ ends_at: end + 0.7 }), ...FOUR] });
  assert.equal(b.jobs[0].ends_at, end);
  assert.deepEqual([b.jobs[0].job, b.jobs[0].name, b.jobs[0].emoji, b.jobs[0].door_dc, b.jobs[0].vault.name], ["northpole", "North Pole", "🎅", 14, "Santa's vault"]);
  for (const j of b.jobs.slice(1)) assert.equal("ends_at" in j, false, j.job);
  // not a time in epoch seconds = no clock: nothing, text, milliseconds, a number that isn't one, a yes, a list
  for (const bad of [null, undefined, 0, -5, 60, "soon", {}, NaN, Infinity, 1e30, end * 1000, true, [end], String(end)]) {
    assert.equal("ends_at" in GTF.cleanBoard({ jobs: [POLE({ ends_at: bad })] }).jobs[0], false, JSON.stringify(bad));
  }
});

test("the board keeps what's left in the vault for the event job only: whole PAT, 0 counts, anything odd is left out", () => {
  const one = (over) => GTF.cleanBoard({ jobs: [POLE(over)] }).jobs[0];
  assert.deepEqual([one({ left: 14234567.9 }).left, one({ left: 0 }).left, one({ left: 5, amount: 20000000 }).full], [14234567, 0, 20000000]);
  for (const bad of [null, undefined, -1, "14M", {}, [5], true, NaN, 1e30]) {
    const j = one({ left: bad, amount: bad });
    assert.deepEqual(["left" in j, "full" in j], [false, false], JSON.stringify(bad));
  }
  assert.equal("full" in one({ amount: 0 }), false);
  const b = GTF.cleanBoard({ jobs: [Object.assign({ left: 5, amount: 9 }, FOUR[3]), POLE({ ends_at: undefined, left: 5, amount: 9 })] });
  for (const j of b.jobs) assert.deepEqual(["left" in j, "full" in j], [false, false], j.job);
});

test("what's left: Pepe's word first, then the site's own pool, then the vault balance on the board; nobody knows = nothing said", async () => {
  const seen = async (over) => {
    GTF._resetBoard();
    assert.equal((await post("/api/gtf/bot/board", { board: { jobs: [POLE(over), ...FOUR], heat_max: 100 } })).status, 200);
    const v = (await (await fetch(base + "/api/gtf/board")).json()).board.jobs;
    assert.deepEqual(v.slice(1), GTF.cleanBoard({ jobs: FOUR }).jobs, "the other jobs as Pepe sent them");
    return [v[0].left, v[0].full];
  };
  await P.init();
  assert.deepEqual(await seen({}), [19876543, 20000000], "the pools aren't the site's here: the balance Pepe put on the board");
  assert.deepEqual(await seen({ vault: null }), [undefined, undefined], "no word, no pool, no vault: nothing");
  await P._setMeta("live", true);
  P._forgetLive();
  assert.deepEqual(await seen({}), [19876543, 20000000], "the pools live here, but this one was never filled");
  assert.equal((await P.move({ key: "fedgrant-np-test:in", legs: [["northpole", 6000000]], flow: "reserve fund", via: "fed" })).ok, true);
  assert.equal((await P.move({ key: "np-test-loot", legs: [["northpole", -1500000]], flow: "heist loot" })).ok, true);
  assert.deepEqual(await seen({}), [4500000, 6000000], "the pool, and the grant that filled it");
  assert.deepEqual(await seen({ left: 4400000 }), [4400000, 6000000], "Pepe's word goes first");
  assert.deepEqual(await seen({ left: 100, amount: 250000 }), [100, 250000]);
  assert.deepEqual(await seen({ left: 0 }), [0, 6000000], "an empty vault is an answer");
  await P._setMeta("live", false);
  P._forgetLive();
  GTF._resetBoard();
});

// The New York days of the event: it closes when January 5 is over there
const END = Date.parse("2027-01-06T05:00:00Z") / 1000;
const clockAt = (iso) => { const t = Date.parse(iso); return class extends Date { constructor(...a) { super(...(a.length ? a : [t])); } static now() { return t; } }; };

test("the time left on the card: days and hours, from 48 h down the minutes too, the last day a clock with its hours - over New Year as on any day", async () => {
  const says = async (iso) => {
    const Clock = clockAt(iso), t = Clock.now();
    const board = GTF.cleanBoard({ jobs: [POLE({ ends_at: END, left: 14234567 })] });
    const html = await ejs.renderFile(path.join(repo, "views", "gtf.ejs"), { user: null, links: GTF.LINKS, sheet: null, board: { ok: true, board, at: t, stale: false, now: t } }, { root: path.join(repo, "views") });
    const p = runPage(html, "function render()", Clock);
    const m = /<small>Closes in<\/small><span data-ends="1799211600">([^<]+)<\/span>/.exec(p.els.mmEvent.innerHTML);
    // the clock that ticks says the same
    const tickEl = Object.assign(el(), { attrs: { "data-ends": String(END) } });
    p.answer["#mmEvent [data-ends]"] = [tickEl];
    p.timers.find(([ms]) => ms === 1000)[1]();
    assert.equal(tickEl.textContent, m && m[1], iso);
    return m && m[1];
  };
  assert.equal(await says("2026-12-26T01:00:00Z"), "11d 4h");
  assert.equal(await says("2026-12-31T23:59:59Z"), "5d 5h");
  assert.equal(await says("2027-01-01T00:00:01Z"), "5d 4h");
  assert.equal(await says("2027-01-04T05:00:00Z"), "2d 0h");
  assert.equal(await says("2027-01-04T05:00:01Z"), "1d 23h 59m");
  assert.equal(await says("2027-01-04T22:47:30Z"), "1d 6h 12m");
  assert.equal(await says("2027-01-05T05:00:00Z"), "1d 0h 0m");
  assert.equal(await says("2027-01-05T05:00:01Z"), "23:59:59");
  assert.equal(await says("2027-01-06T04:17:50Z"), "0:42:10");
  assert.equal(await says("2027-01-06T04:59:59Z"), "0:00:01");
});

test("the minimap: the event's own card above the map, its own sprite, the time it closes in; the four jobs are drawn as always", async () => {
  const before = await minimap(FOUR);
  assert.equal(before.els.mmEvent.innerHTML, "", "no event: nothing above the map");
  const p = await minimap([POLE(), ...FOUR]);
  assert.equal(p.els.mmCity.innerHTML, before.els.mmCity.innerHTML, "the four jobs' cards are byte for byte the same");
  const ev = cards(p.els.mmEvent.innerHTML);
  assert.equal(ev.length, 1);
  assert.match(ev[0], /class="lot  ev"/);
  assert.match(ev[0], /<span aria-hidden="true">🎅<\/span>North Pole<\/h3><span class="chip">OPEN<\/span><span class="chip hol">HOLIDAY HEIST<\/span>/);
  assert.match(ev[0], /<small>Closes in<\/small><span data-ends="\d+">5:42:1[1-4]<\/span>/);
  assert.doesNotMatch(ev[0], /Santa|class="evbar/, "nobody said what's left: no bar");
  assert.match(ev[0], /1,000 PAT to join <span class="sub">· door DC 14<\/span>/);
  assert.match(ev[0], /<code>!heist northpole<\/code>/);
  assert.doesNotMatch(ev[0], /Heat/, "nobody gets hot at the North Pole");
  assert.equal((ev[0].match(/<div>/g) || []).length + (ev[0].match(/<div /g) || []).length, (ev[0].match(/<\/div>/g) || []).length, "the card's tags close");
  assert.equal((p.els.mmRadar.innerHTML.match(/<i /g) || []).length, 5, "one radar blip per target");
  // the sprite is its own picture, 16 x 16, only palette colours - not the fallback building
  const sprite = (h) => h.slice(h.indexOf("<svg"), h.indexOf("</svg>"));
  const other = cards((await minimap([POLE({ job: "somewhere" })])).els.mmEvent.innerHTML)[0];
  assert.notEqual(sprite(ev[0]), sprite(other));
  const src = fs.readFileSync(path.join(repo, "views", "gtf.ejs"), "utf8");
  const rows = eval("[" + src.slice(src.indexOf("northpole: [") + 12, src.indexOf("]", src.indexOf("northpole: ["))) + "]");
  const PAL = eval("(" + src.slice(src.indexOf("var PAL = {") + 10, src.indexOf("};", src.indexOf("var PAL = {")) + 1) + ")");
  assert.equal(rows.length, 16);
  for (const r of rows) { assert.equal(r.length, 16, r); for (const c of r) assert.ok(c === "." || PAL[c], `'${c}' is a palette colour`); }
  // the clock ticks in both boxes
  p.timers.find(([ms]) => ms === 1000)[1]();
  assert.ok(p.all.some((q) => q.includes("#mmEvent [data-ready]") && q.includes("#mmCity [data-ready]")));
});

test("the vault's bar: 20 blocks for what's left of the grant, red for the last tenth, one lit until the last PAT is gone", async () => {
  const pot = async (left, full = 20000000) => {
    const board = GTF.cleanBoard({ jobs: [POLE({ left, amount: full })] });
    const html = await ejs.renderFile(path.join(repo, "views", "gtf.ejs"), { user: null, links: GTF.LINKS, sheet: null, board: { ok: true, board, at: Date.now(), stale: false, now: Date.now() } }, { root: path.join(repo, "views") });
    const h = runPage(html, "function render()").els.mmEvent.innerHTML;
    const bar = h.slice(h.indexOf('<span class="evbar'), h.indexOf("</span>", h.indexOf('<span class="evbar')));
    return [/>(Santa's vault: [^<]+)<\/dt>/.exec(h)[1], (bar.match(/<b/g) || []).length, (bar.match(/class="on"/g) || []).length, bar.includes("evbar low")];
  };
  assert.deepEqual(await pot(20000000), ["Santa's vault: 20M PAT left", 20, 20, false]);
  assert.deepEqual(await pot(14234567), ["Santa's vault: 14.2M PAT left", 20, 14, false]);
  assert.deepEqual(await pot(1900000), ["Santa's vault: 1.9M PAT left", 20, 2, true]);
  assert.deepEqual(await pot(260000), ["Santa's vault: 260K PAT left", 20, 1, true]);
  assert.deepEqual(await pot(0), ["Santa's vault: 0 PAT left", 20, 0, true]);
});

test("the minimap: a job without ends_at has no clock and no special row; past the end the clock is gone and the card says CLOSED; a job under way still shows", async () => {
  const plain = await minimap([POLE({ ends_at: undefined }), ...FOUR]);
  assert.equal(plain.els.mmEvent.innerHTML, "");
  assert.doesNotMatch(plain.els.mmCity.innerHTML, /Closes in|HOLIDAY HEIST/);
  assert.equal(cards(plain.els.mmCity.innerHTML).length, 5);
  const over = cards((await minimap([POLE({ ends_at: nowS() - 5, left: 1234567 }), ...FOUR])).els.mmEvent.innerHTML)[0];
  assert.match(over, /class="lot shut ev"/);
  assert.match(over, /<span class="chip">CLOSED<\/span>/);
  assert.match(over, /This heist is over\./);
  assert.doesNotMatch(over, /Closes in|Start it|!heist|to join|PAT left/, "nothing on it says it can still be played");
  const last = await minimap([POLE({ ends_at: nowS() - 5 }), ...FOUR], { running: { job: "northpole", phase: "running", round: 6, rounds: 8, crew: 3, room: "a room" } });
  assert.match(cards(last.els.mmEvent.innerHTML)[0], /class="lot hot ev".*HIT IN PROGRESS/);
  assert.match(cards(last.els.mmEvent.innerHTML)[0], /The last job is under way\. No new ones after it\./);
  assert.doesNotMatch(cards(last.els.mmEvent.innerHTML)[0], /Start it|!heist/);
  const off = await minimap([POLE(), ...FOUR], { enabled: false });
  assert.match(cards(off.els.mmEvent.innerHTML)[0], /CLOSED.*Heists are switched off right now\./);
  assert.doesNotMatch(cards(off.els.mmEvent.innerHTML)[0], /Start it/);
  assert.match(cards(off.els.mmCity.innerHTML)[0], /Start it: <code>!heist casino<\/code>/, "the four jobs' cards as they always were");
  assert.match(last.els.mmLiveTxt.innerHTML, /🎅 North Pole: round 6 of 8, 3 still in\./);
  const cooling = cards((await minimap([POLE({ ready_at: nowS() + 600 }), ...FOUR])).els.mmEvent.innerHTML)[0];
  assert.match(cooling, /Ready again in/);
  assert.match(cooling, /Closes in/);
});

const LOBBY = { session: "np1", phase: "lobby", job: "northpole", scenario: "the North Pole", emoji: "🎅", blurb: "Eight rounds and Santa's own door.", rounds: 8, round: 0, buyin: 1000, door: true,
                room: "a room", started_by: "alice", lobby_ends: nowS() + 90, prize: null, crew: [{ name: "alice", seed: 1, status: "in", held: 0 }] };

test("the live page: a North Pole heist's lobby, round, item cues and vault come through as Pepe sent them", async () => {
  assert.equal((await post("/api/gtf/bot/heistlive", { summary: LOBBY, events: [{ event: "lobby", data: { job: "northpole", ends_in: 90 }, t: Date.now() }], lines: [{ t: Date.now(), text: "alice is casing the North Pole" }] })).status, 200);
  const run = Object.assign({}, LOBBY, { phase: "running", round: 6 });
  const cues = ["milk_cookies", "elf_disguise", "sleigh_bells", "reindeer_ride"].map((item, i) => ({ event: "heist", t: Date.now(), data: { action: "item_use", id: "r6-" + i, item, round: 6,
    owner: { name: "alice", seed: 1 }, target: { name: "alice", seed: 1 }, outcome: item === "reindeer_ride" ? "recovered" : "activated", scope: item === "milk_cookies" || item === "sleigh_bells" ? "crew" : "self",
    trigger: item === "reindeer_ride" ? "door_failure" : "check" } }));
  await post("/api/gtf/bot/heistlive", { summary: run, events: [{ event: "heist", t: Date.now(), data: { action: "round", job: "northpole", round: 6, stage: "bribing the reindeer with carrots" } }, ...cues,
    { event: "heist", t: Date.now(), data: { action: "vault", job: "northpole", stage: "opening Santa's vault while he naps next door", door_dc: 14 } }] });
  const f = await (await fetch(base + "/api/gtf/heist/live?since=1")).json();
  assert.equal(f.heist.summary.job, "northpole");
  assert.deepEqual(f.events.map((e) => e.data.item || e.data.action), ["round", "milk_cookies", "elf_disguise", "sleigh_bells", "reindeer_ride", "vault"]);
  assert.equal(f.events[0].data.stage, "bribing the reindeer with carrots");
  assert.equal(f.events[4].data.outcome, "recovered");
  const html = await ejs.renderFile(path.join(repo, "views", "gtfHeist.ejs"), { user: null, first: await H.live(0) });
  const page = runPage(html, "function nextTick");
  assert.match(page.els.hlStatus.innerHTML, /🎅<\/span>the North Pole · round 6 of 8 in a room/);
});

test("the live page says how long the holiday heist is open and what's left, whether a heist runs or not - and nothing once it's over", async () => {
  const line = async (Clock) => {
    const first = await H.live(0);
    if (Clock) { first.now = Clock.now(); first.event = Object.assign(first.event, { ends_at: END }); }
    const html = await ejs.renderFile(path.join(repo, "views", "gtfHeist.ejs"), { user: null, first });
    return { first, el: runPage(html, "function nextTick", Clock).els.hlEvent };
  };
  assert.equal((await post("/api/gtf/bot/board", { board: { jobs: FOUR, heat_max: 100 } })).status, 200);
  let r = await line();
  assert.equal(r.first.event, null);
  assert.equal(r.el.hidden, true);
  await post("/api/gtf/bot/board", { board: { jobs: [POLE(), ...FOUR], heat_max: 100 } });
  r = await line();
  assert.deepEqual([r.first.event.job, r.first.event.name, r.first.event.emoji], ["northpole", "North Pole", "🎅"]);
  assert.equal(r.el.hidden, false);
  assert.match(r.el.innerHTML, /<span class="hol">HOLIDAY HEIST<\/span><span class="ends">Closes in <b>5:4[12]:\d\d<\/b><\/span>/);
  assert.match(r.el.innerHTML, /<p>🎅 North Pole is open until [A-Z][a-z]+ \d+, or until Santa's vault is empty\. Start it in chat with <code>!heist northpole<\/code>\.<\/p>/);
  assert.match(r.el.innerHTML, /Santa's vault: 19\.9M PAT left<\/span><span class="evbar"/);
  // it closes with January 5 in New York, whatever day it is where the reader sits
  for (const [iso, left] of [["2026-12-26T01:00:00Z", "11d 4h"], ["2027-01-04T22:47:30Z", "1d 6h 12m"], ["2027-01-06T04:17:50Z", "0:42:10"]]) {
    const h = (await line(clockAt(iso))).el.innerHTML;
    assert.ok(h.includes(`Closes in <b>${left}</b>`), h);
    assert.match(h, /is open until January 5, or until Santa's vault is empty\./);
  }
  await post("/api/gtf/bot/board", { board: { jobs: [POLE({ vault: null }), ...FOUR], heat_max: 100 } });
  r = await line();
  assert.equal("left" in r.first.event, false);
  assert.doesNotMatch(r.el.innerHTML, /PAT left|evbar/, "nobody knows what's left: no bar");
  await post("/api/gtf/bot/board", { board: { jobs: [POLE({ name: "<b>x</b>" })], heat_max: 100 } });
  assert.match((await line()).el.innerHTML, /<p>🎅 &lt;b&gt;x&lt;\/b&gt; is open/, "a name is text");
  await post("/api/gtf/bot/board", { board: { jobs: [POLE(), ...FOUR], heat_max: 100, enabled: false } });
  assert.equal((await line()).first.event, null, "heists switched off: no call to start one");
  await post("/api/gtf/bot/board", { board: { jobs: [POLE({ ends_at: nowS() - 1 }), ...FOUR], heat_max: 100 } });
  r = await line();
  assert.equal(r.first.event, null);
  assert.equal(r.el.hidden, true);
});

const HELPERS = ["milk_cookies", "elf_disguise", "sleigh_bells", "reindeer_ride"];
const SHOP = { lockpick: { name: "Lockpick", emoji: "🔓", kind: "item", cost: 1000, desc: "DEX rescue" },
               kingpinring: { name: "Kingpin's Ring", emoji: "💍", kind: "item", cost: 0, buyable: false } };
const OPEN_SHOP = Object.assign({}, SHOP, {
  milk_cookies: { name: "Milk & Cookies", emoji: "🍪", kind: "item", cost: 1500, desc: "crew: -1 on every check at the North Pole" },
  elf_disguise: { name: "Elf Disguise", emoji: "🧝", kind: "item", cost: 1500 }, sleigh_bells: { name: "Sleigh Bells", emoji: "🔔", kind: "item", cost: 2000 },
  reindeer_ride: { name: "Reindeer Ride", emoji: "🦌", kind: "item", cost: 2500 }, coal: { name: "Lump of Coal", emoji: "🪨", kind: "item", cost: 0, buyable: false } });
const catalog = (shop) => ({ shop, prices: { sheetregen: 50000, avatarregen: 20000 }, heat_max: 100, heat_decay: 40, levels_per_point: 10, item_cap: 10 });

test("the shop list is what Pepe sends: the four helpers are there only while he lists them, always soulbound - also when he forgets the flag", async () => {
  await post("/api/gtf/bot/meta", { catalog: catalog(SHOP) });
  let c = await S.catalog();
  for (const k of [...HELPERS, "coal"]) assert.equal(c.shop[k], undefined, "not open: " + k);
  await post("/api/gtf/bot/meta", { catalog: catalog(OPEN_SHOP) });
  c = await S.catalog();
  assert.deepEqual(HELPERS.map((k) => [c.shop[k].cost, c.shop[k].buyable, c.shop[k].soulbound]), [[1500, true, true], [1500, true, true], [2000, true, true], [2500, true, true]]);
  assert.deepEqual([c.shop.coal.buyable, c.shop.coal.soulbound], [false, true]);
  assert.equal(c.shop.lockpick.soulbound, false, "the ordinary items stay tradable");
  for (const k of [...HELPERS, "coal"]) assert.equal(S.isSoulbound(k), true, k);
});

test("a sheet holding them after the event (or with an older Pepe): names and pictures, 🔒, the job in the record; never on the market", async () => {
  await post("/api/gtf/bot/meta", { catalog: catalog(SHOP) });               // the event is over: Pepe doesn't list them
  const sheet = JSON.stringify({ stats: { str: 10, dex: 12, con: 10, int: 10, wis: 10, cha: 10 }, loot: 5000, heists: 2, done_northpole: true, items: { coal: 2, sleigh_bells: 1, lockpick: 1 } });
  assert.equal((await post("/api/gtf/bot/sheet-mirror", { full: true, sheets: { alice: sheet }, pvp: {}, display: { alice: "Alice" } })).status, 200);
  const v = await S.view("alice", null);
  const by = Object.fromEntries(v.items.map((i) => [i.key, i]));
  assert.deepEqual([by.coal.name, by.coal.emoji, by.coal.n, by.coal.soulbound], ["Lump of Coal", "🪨", 2, true]);
  assert.deepEqual([by.sleigh_bells.name, by.sleigh_bells.emoji, by.sleigh_bells.soulbound], ["Sleigh Bells", "🔔", true]);
  assert.deepEqual(v.record.done, ["northpole"]);
  const page = await (await fetch(base + "/gtf/sheet/alice")).text();
  assert.match(page, /title="Jobs pulled off[^"]*">🎅<\/span>/);
  assert.match(page, /🪨[\s\S]{0,200}Lump of Coal[\s\S]{0,200}🔒/);
  await post("/api/gtf/bot/meta", { catalog: catalog(OPEN_SHOP) });
  const view = await M.view({ userId: "u1", username: "alice" }, {});
  for (const k of [...HELPERS, "coal"]) assert.equal(k in view.items, false, k + " is no market item");
  for (const item of ["sleigh_bells", "coal"]) {
    const r = await post("/api/gtf/bot/market/act", { op: "list", login: "alice", item, price: "5k", key: "np-" + item });
    assert.equal(r.body.code, "E_SOULBOUND", JSON.stringify(r.body));
  }
});

test("the overlay page arrives in pieces when it's too big for one body, and the route's own rules still decide", async () => {
  const page = (bytes) => { const head = "<!DOCTYPE html><html><body>"; return head + "x".repeat(bytes - head.length); };
  const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
  const target = "/api/gtf/bot/overlay";
  const send = async (payload) => {
    const raw = Buffer.from(JSON.stringify(Object.assign({ password: "bot" }, payload)));
    const id = crypto.randomBytes(8).toString("hex"), slice = 384 * 1024, total = Math.ceil(raw.length / slice);
    for (let i = 0; i < total; i++) {
      const r = await post("/api/bot/upload/chunk", { id, target, seq: i, total, size: raw.length, data: raw.subarray(i * slice, (i + 1) * slice).toString("base64") });
      assert.ok(r.sent < NGINX_MAX);
      if (r.status !== 200) return r;
    }
    return post("/api/bot/upload/finish", { id, target, sha256: crypto.createHash("sha256").update(raw).digest("hex") });
  };
  const html = page(1100 * 1024);
  assert.equal((await post(target, { sha: sha(html), html })).status, 413, "one body is refused in front of the site");
  assert.equal((await post(target + "/have", { sha: sha(html) })).body.have, false);
  const r = await send({ sha: sha(html), html });
  assert.deepEqual([r.status, r.body], [200, { ok: true }], "the route's own answer");
  assert.equal((await post(target + "/have", { sha: sha(html) })).body.have, true);
  assert.equal((await (await fetch(base + "/gtf/heist/overlay")).text()).length, html.length);
  assert.equal((await send({ sha: "0".repeat(64), html })).status, 400, "a wrong sha is refused by the route");
  assert.equal((await send({ password: "nope", sha: sha(html), html })).status, 403, "the route checks the token of the whole body again");
  const big = page(2 * 1024 * 1024 + 1);
  assert.equal((await send({ sha: sha(big), html: big })).status, 400, "2 MB of page is still the route's limit");
  const huge = await send({ sha: "0".repeat(64), html: page(4 * 1024 * 1024 + 10) });
  assert.ok(huge.status >= 400 && huge.status < 500, "over the route's 4 MB body: refused before the first piece is kept");
  assert.equal((await post(target + "/have", { sha: sha(html) })).body.have, true, "the good one is still served");
});
