// 1.99apv north pole: the one-day holiday heist on the GTF pages.
//   * the board (/api/gtf/bot/board): a job may carry ends_at; nothing else changes for the jobs without it
//   * /gtf's minimap: the event has its own card and its own sprite above the map, "closes in" from ends_at; a board without the event is
//     drawn exactly as the four jobs always were; past ends_at there is no clock and the card says CLOSED (a job under way still shows)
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
delete process.env.STAGING;
process.env.SECRET_KEY = "test-secret";
process.env.HM_NO_AUTO_SWEEP = "1";
process.env.BOTUPLOAD_DIR = path.join(tmp, "bu");
require.cache[require.resolve(path.join(repo, "achievements"))] = { id: "ach", filename: "ach", loaded: true, exports: { awardCount: async () => [], poke: () => {} } };
const express = require("express");
const { runQuery } = require(path.join(repo, "dbUtils"));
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
  const els = {}, timers = [], all = [];
  // createElement: the pages escape with textContent -> innerHTML
  const made = () => { const e = el(); Object.defineProperty(e, "textContent", { set(v) { e.innerHTML = String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); } }); return e; };
  const document = { documentElement: { lang: "en" }, head: { appendChild() {} }, hidden: false, createElement: made, addEventListener() {},
                     getElementById: (id) => (els[id] = els[id] || el()), querySelectorAll: (q) => { all.push(q); return []; } };
  vm.runInNewContext(src, { document, window: {}, Date: Clock || Date, Intl, setInterval: (fn, ms) => timers.push([ms, fn]), fetch: () => new Promise(() => {}), console });
  return { els, timers, all };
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
  for (const bad of [null, undefined, 0, -5, "soon", {}, NaN]) assert.equal("ends_at" in GTF.cleanBoard({ jobs: [POLE({ ends_at: bad })] }).jobs[0], false, String(bad));
});

test("the minimap: the event's own card above the map, its own sprite, the time it closes in; the four jobs are drawn as always", async () => {
  const before = await minimap(FOUR);
  assert.equal(before.els.mmEvent.innerHTML, "", "no event: nothing above the map");
  const p = await minimap([POLE(), ...FOUR]);
  assert.equal(p.els.mmCity.innerHTML, before.els.mmCity.innerHTML, "the four jobs' cards are byte for byte the same");
  const ev = cards(p.els.mmEvent.innerHTML);
  assert.equal(ev.length, 1);
  assert.match(ev[0], /class="lot  ev"/);
  assert.match(ev[0], /<span aria-hidden="true">🎅<\/span>North Pole<\/h3><span class="chip">OPEN<\/span><span class="chip day">ONE DAY ONLY<\/span>/);
  assert.match(ev[0], /<small>Closes in<\/small><span data-ready="\d+">5:42:1[1-4]<\/span>/);
  assert.match(ev[0], /19\.9M PAT/);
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

test("the minimap: a job without ends_at has no clock and no special row; past the end the clock is gone and the card says CLOSED; a job under way still shows", async () => {
  const plain = await minimap([POLE({ ends_at: undefined }), ...FOUR]);
  assert.equal(plain.els.mmEvent.innerHTML, "");
  assert.doesNotMatch(plain.els.mmCity.innerHTML, /Closes in|ONE DAY ONLY/);
  assert.equal(cards(plain.els.mmCity.innerHTML).length, 5);
  const over = cards((await minimap([POLE({ ends_at: nowS() - 5 }), ...FOUR])).els.mmEvent.innerHTML)[0];
  assert.match(over, /class="lot shut ev"/);
  assert.match(over, /<span class="chip">CLOSED<\/span>/);
  assert.doesNotMatch(over, /Closes in/);
  const last = await minimap([POLE({ ends_at: nowS() - 5 }), ...FOUR], { running: { job: "northpole", phase: "running", round: 6, rounds: 8, crew: 3, room: "a room" } });
  assert.match(cards(last.els.mmEvent.innerHTML)[0], /class="lot hot ev".*HIT IN PROGRESS/);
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

test("the live page says how long the one-day job is open, whether a heist runs or not - and nothing once it's over", async () => {
  const line = async () => {
    const first = await H.live(0);
    const html = await ejs.renderFile(path.join(repo, "views", "gtfHeist.ejs"), { user: null, first });
    return { first, el: runPage(html, "function nextTick").els.hlEvent };
  };
  assert.equal((await post("/api/gtf/bot/board", { board: { jobs: FOUR, heat_max: 100 } })).status, 200);
  let r = await line();
  assert.equal(r.first.event, null);
  assert.equal(r.el.hidden, true);
  await post("/api/gtf/bot/board", { board: { jobs: [POLE(), ...FOUR], heat_max: 100 } });
  r = await line();
  assert.deepEqual([r.first.event.job, r.first.event.name, r.first.event.emoji], ["northpole", "North Pole", "🎅"]);
  assert.equal(r.el.hidden, false);
  assert.match(r.el.innerHTML, /^🎅 North Pole is open for one day only and closes in 5:4[12]:\d\d\. Start it in chat with <code>!heist northpole<\/code>\.$/);
  await post("/api/gtf/bot/board", { board: { jobs: [POLE({ name: "<b>x</b>" })], heat_max: 100 } });
  assert.match((await line()).el.innerHTML, /^🎅 &lt;b&gt;x&lt;\/b&gt; is open/, "a name is text");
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
