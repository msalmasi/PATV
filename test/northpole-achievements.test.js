// The North Pole heist's twelve achievements (achievements.json, side bot: Pepe counts them) and their group on /achievements:
// open until the end of January 5, 2027 in New York, or until Santa's vault is empty. After it the ones a player doesn't have
// leave every count, so nobody's "x of y" gets worse; the ones they have stay. The same clock words the three unlocks' cards on
// /cosmetics. Every date is passed in - nothing here depends on today.
//   node --test test/northpole-achievements.test.js      (uses a temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ejs = require("ejs");

const repo = path.resolve(__dirname, "..");
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "northpole-achievements-test-")));
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const EVENT = "northpole-2026";
const END = Date.parse("2027-01-06T05:00:00Z");
const DURING = Date.parse("2026-12-30T12:00:00Z");
// id, name, emoji, metric, threshold, tier, xp, pat
const TWELVE = [
  ["cf_np_first", "Not on the Nice List", "📜", "np_jobs", 1, "common", 1000, 5000],
  ["cf_np_door", "Ho Ho Whoa", "🎅", "np_doors", 1, "uncommon", 3000, 10000],
  ["cf_np_presents", "Present Perfect", "🎁", "np_presents", 3, "uncommon", 3000, 10000],
  ["cf_np_coal", "Coal Portfolio", "🪨", "np_coal", 3, "common", 2000, 5000],
  ["cf_np_solo", "Home Alone", "🏠", "np_solo", 1, "uncommon", 5000, 15000],
  ["cf_np_sleigh", "Full Sleigh", "🛷", "np_sleigh", 1, "uncommon", 5000, 15000],
  ["cf_np_ride", "No Eye Contact", "🦌", "np_ride", 1, "uncommon", 5000, 15000],
  ["cf_np_silent", "Silent Night", "🤫", "np_silent", 1, "rare", 8000, 25000],
  ["cf_np_items", "Stocking Stuffer", "🧦", "np_item_kinds", 4, "rare", 8000, 25000],
  ["cf_np_500k", "Santa's Sack", "💰", "np_won_pat", 500000, "rare", 10000, 25000],
  ["cf_np_days5", "Five Golden Heists", "💍", "np_days", 5, "rare", 10000, 25000],
  ["cf_np_last", "Cleaned Out", "🧹", "np_last", 1, "legendary", 20000, 50000],
];
let A, pools, xp = [];

test.before(async () => {
  await runQuery("CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT, displayname TEXT, camfrogUsername TEXT, email TEXT, points_balance INTEGER DEFAULT 0, points INTEGER DEFAULT 0, level INTEGER DEFAULT 1, xp INTEGER DEFAULT 0, avatar TEXT)");
  await runQuery("CREATE TABLE badges (badgeId TEXT PRIMARY KEY, name TEXT, description TEXT, icon TEXT, points INTEGER, requirement TEXT, pat INTEGER DEFAULT 0)");
  await runQuery("CREATE TABLE user_badges (userId TEXT, badgeId TEXT, PRIMARY KEY (userId, badgeId))");
  await runQuery("INSERT INTO users (userId, username, displayname, camfrogUsername) VALUES ('u-alice', 'alice', 'Alice', 'alice')");
  pools = require(path.join(repo, "pools"));
  await pools.init();
  A = require(path.join(repo, "achievements"));
  A.setUpdateLevel(async (userId, amount) => { xp.push([userId, amount]); return null; });
  await A.ready;
});

test("the twelve: ids, names, what Pepe counts, tiers and rewards; all of one event, seeded as badges", async () => {
  const rows = A.list().filter((a) => a.id.startsWith("cf_np_"));
  assert.deepEqual(rows.map((a) => [a.id, a.name, a.emoji, a.metric, a.threshold, a.tier, a.xp, a.pat]), TWELVE);
  for (const a of rows) {
    assert.deepEqual([a.side, a.event], ["bot", EVENT], a.id);
    assert.doesNotMatch(a.name + " " + a.desc, /money|cash|dollar|\$|one.day|24 hours|today/i, a.id);
  }
  assert.deepEqual(A.list().filter((a) => a.event).length, 12, "nothing else belongs to an event");
  assert.equal(new Set(A.list().map((a) => a.name)).size, A.list().length, "no two achievements share a name");
  const b = (await getQuery("SELECT name, points, pat, requirement FROM badges WHERE badgeId = 'cf_np_500k'"))[0];
  assert.deepEqual(b, { name: "Santa's Sack", points: 10000, pat: 25000, requirement: "Camfrog: np_won_pat ≥ 500000" });
});

const mv = async (key, amount, after) => {
  await runQuery("INSERT INTO pool_moves (key, kind, ts, legs) VALUES (?, 'adjust', 1, '[]')", [key]);
  await runQuery("INSERT INTO pool_move_legs (move_key, i, pool, amount, after, ts) VALUES (?, 0, 'northpole', ?, ?, 1)", [key, amount, after]);
  await runQuery("INSERT INTO pools (key, balance) VALUES ('northpole', ?) ON CONFLICT(key) DO UPDATE SET balance = excluded.balance", [after]);
};
const over = async (at) => (await A.eventState(at))[EVENT].over;

test("the event's clock: open to the last second of January 5 in New York; an unfilled vault isn't an empty one; an emptied one ends it early", async () => {
  const st = (await A.eventState(DURING))[EVENT];
  assert.deepEqual(st, { name: "Rob the North Pole", ends: END, over: false }, "before the grant: nothing says it's over");
  assert.equal(new Date(END - 1).toLocaleString("en-US", { timeZone: "America/New_York" }), "1/5/2027, 11:59:59 PM");
  assert.deepEqual([await over(END - 1), await over(END), await over(END + 864e5)], [false, true, true]);
  await mv("grant", 20000000, 20000000);
  assert.equal(await over(DURING), false, "the vault is full");
  await mv("haul-1", -19750000, 250000);
  assert.equal(await over(DURING), false, "250,000 left is still open");
  await mv("haul-2", -1, 249999);
  assert.equal(await over(DURING), true, "below it the event closes");
  await mv("back", 60000, 309999);
  assert.equal(await over(DURING), false, "loot that came back opens it again");
  await mv("last-job", -309999, 0);
  assert.equal(await over(DURING), true, "cleaned out");
});

test("an award that arrives after the end is still paid (a job under way plays out), once", async () => {
  const COS = require(path.join(repo, "cosmetics"));
  await COS.ready;
  const r = await A.award({ camfrogUsername: "alice" }, "cf_np_last", async (u, n) => { xp.push([u, n]); return null; });
  assert.deepEqual([r.ok, r.awarded, r.name, r.xp], [true, true, "Cleaned Out", 20000]);
  assert.deepEqual(await A.award({ camfrogUsername: "alice" }, "cf_np_last"), { ok: true, awarded: false, already: true });
});

const render = (extra) => ejs.renderFile(path.join(repo, "views", "achievements.ejs"),
  Object.assign({ achievements: A.list(), holders: {}, owned: null, viewing: null, own: true, user: "alice", signedIn: true }, extra), { root: path.join(repo, "views") });
const OPEN = { [EVENT]: { name: "Rob the North Pole", ends: END, over: false } }, OVER = { [EVENT]: { name: "Rob the North Pole", ends: END, over: true } };
const grp = (html, slug) => { const m = html.match(new RegExp(`<section class="grp" data-group="${slug}"[\\s\\S]*?</section>`)); return m ? m[0] : ""; };
const score = (html) => html.match(/<div class="big px">(\d+)(?: <small>\/ (\d+)<\/small>)?/).slice(1, 3).map((x) => (x ? Number(x) : null));
const tiers = (html) => [...html.matchAll(/<div class="(common|uncommon|rare|legendary)"><b>([\d/]+)<\/b>/g)].map((m) => m[2]);
const states = (html) => [...html.matchAll(/data-state="(got|locked|over)">/g)].map((m) => m[1]);
const N = () => A.list().length - 12;               // the catalog without the event

test("/achievements while it runs: a group of its own at the top, with the last day; it counts like any other", async () => {
  const html = await render({ owned: new Set(["cf_chat_100", "cf_np_first"]), events: OPEN });
  const g = grp(html, "northpole");
  assert.match(g, /🎅 Rob the North Pole/);
  assert.match(g, /<p class="evt">Until January 5, 2027, or until Santa's vault is empty<\/p>/);
  assert.doesNotMatch(g, /This event is over/);
  for (const [id] of TWELVE) assert.ok(g.includes(`/ach/${id}.png`), id);
  assert.ok(!grp(html, "heists").includes("cf_np_") && !grp(html, "else").includes("cf_np_"), "nowhere else");
  assert.equal(html.match(/<section class="grp" data-group="([a-z]+)"/)[1], "northpole", "first (no PATV badges in this render)");
  assert.deepEqual(score(html), [2, N() + 12]);
  assert.match(g, /<span class="gp">1 \/ 12<\/span>/);
  assert.match(html, /data-group="northpole"[^>]*>🎅 Rob the North Pole<small>1\/12<\/small>/);
  assert.match(g, /\+20,000 XP[\s\S]*\+50,000 PAT/);
});

test("/achievements after it: 'x of y' is never worse than without the event - for someone with none, some or all of them", async () => {
  const base = A.list().filter((a) => !a.event);
  const all = base.map((a) => a.id), np = TWELVE.map((r) => r[0]);
  for (const [who, mine] of [["none", []], ["everything else", all], ["three of the twelve", ["cf_chat_100", ...np.slice(0, 3)]], ["all of it", [...all, ...np]]]) {
    const owned = new Set(mine);
    const before = score(await render({ achievements: base, owned, events: OVER }));
    const html = await render({ owned, events: OVER });
    const now = score(html), k = np.filter((id) => owned.has(id)).length;
    const had = mine.length - k;
    assert.deepEqual(before, [had, N()], who);
    assert.deepEqual(now, [had + k, N() + k], who + ": theirs count in both numbers, the others in neither");
    assert.ok(now[0] / now[1] >= before[0] / before[1], who);
    // the rarity boxes add up to the same two numbers
    const sum = tiers(html).map((s) => s.split("/").map(Number)).reduce((a, b) => [a[0] + b[0], a[1] + b[1]], [0, 0]);
    assert.deepEqual(sum, now, who);
    const g = grp(html, "northpole");
    assert.equal(/<p class="evt over">This event is over<\/p>/.test(g), k < 12, who + ": said to those who miss some");
    assert.doesNotMatch(g, /Until January/);
    assert.deepEqual(states(g), np.map((id) => (owned.has(id) ? "got" : "over")), who + ": not under Locked - there is nothing left to do for them");
    assert.equal((g.match(/class="chip pat"/g) || []).length, k, who + ": no reward on what can't be earned");
    assert.match(g, new RegExp(`<span class="gp">${k || ""}</span>`), who);
  }
  const full = await render({ owned: new Set(all), events: OVER });
  assert.deepEqual(score(full), [N(), N()], "someone who had it all still has it all");
  assert.match(full, /--p: 100%/);
  const out = await render({ owned: null, user: null, events: OVER });
  assert.equal(score(out)[0], N(), "signed out: the badges one can still get");
  assert.match(grp(out, "northpole"), /This event is over/);
  assert.ok(out.indexOf('<section class="grp" data-group="northpole"') > out.indexOf('<section class="grp" data-group="heists"'), "no longer at the top");
});

test("the page without the event's state (an older caller) shows the group and counts it, with no date", async () => {
  const html = await render({ owned: new Set() });
  assert.deepEqual(score(html), [0, N() + 12]);
  assert.doesNotMatch(grp(html, "northpole"), /class="evt/);
});

test("index.js hands the page the event's state; /cosmetics words the three unlocks by it", async () => {
  const idx = fs.readFileSync(path.join(repo, "index.js"), "utf8");
  assert.match(idx, /achievements: site\.concat\(achievements\.list\(\)\), events: await achievements\.eventState\(\)/);
  const C = require(path.join(repo, "cosmetics"));
  const d = await C.pageData({ query: {}, user: null, get: () => null });
  assert.deepEqual(Object.keys(d.achEvent).sort(), TWELVE.map((r) => r[0]).sort());
  assert.equal(d.achEvent.cf_np_last.ends, END);
  const src = fs.readFileSync(path.join(repo, "views", "cosmetics.ejs"), "utf8").replace(/\r\n/g, "\n");
  const a = src.indexOf("{ const ev = typeof achEvent"), b = src.indexOf("    <% } else { %>\n      <div class=\"cxp-muted\"><span class=\"ds-ic\" aria-hidden=\"true\">🎲", a);
  assert.ok(a > 0 && b > a);
  const word = (id, achEvent) => ejs.render("<% " + src.slice(a, b) + "<% } %>", { it: { unlock: { achievement: id } }, achEvent });
  assert.match(word("cf_np_last", { cf_np_last: { ends: END, over: false } }), /Free with the achievement, until January 5</);
  assert.match(word("cf_np_last", { cf_np_last: { ends: END, over: true } }), /Its event is over — find one on the <a/);
  assert.match(word("cf_heist_1", { cf_np_last: { ends: END, over: true } }), /Free with the achievement</);
});
