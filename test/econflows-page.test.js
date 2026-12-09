// Tests for the /admin/economy/flows page (1.99app econ flows): the route's gate (econflows.js), the view's shells
// (views/admin/economy-flows.ejs), the page script's views drawn from test/fixtures/econflows-sample.json (public/js/admin-econflows.js
// exports them; no DOM needed), and admin-shell.js leaving a data-nofilter table whole.
//   NODE_PATH=G:/PATV/node_modules node --test test/econflows-page.test.js     (temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const repo = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "econflows-page-test-"));
process.chdir(tmp);
delete process.env.STAGING;
process.env.ECONFLOWS_JOB = "0";
const express = require("express");
const { runQuery } = require(path.join(repo, "dbUtils"));
const EF = require(path.join(repo, "econflows"));
const V = require(path.join(repo, "public", "js", "admin-econflows.js"));
const SAMPLE = require(path.join(__dirname, "fixtures", "econflows-sample.json"));

const NOW = Date.parse("2026-12-04T23:00:00Z");    // 18:00 in New York, as in econflows.test.js
EF._setClock(() => NOW);
const users = new Map();
let base, server;
const U = {};
async function mkUser(id, name, cls) {
  await runQuery("INSERT INTO users (userId, username, class) VALUES (?, ?, ?)", [id, name, cls]);
  const u = { userId: id, username: name, class: cls };
  users.set(id, u);
  return u;
}
const copy = (x) => JSON.parse(JSON.stringify(x));
const count = (s, re) => (String(s).match(re) || []).length;

test.before(async () => {
  await runQuery("CREATE TABLE users (userId TEXT PRIMARY KEY, username TEXT UNIQUE, class TEXT DEFAULT 'pleb', points_balance INTEGER DEFAULT 0)");
  U.admin = await mkUser("a1", "admin-one", "Admin");
  U.staff = await mkUser("s1", "staff-one", "Staff");
  U.pleb = await mkUser("p1", "member-one", "pleb");
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.flash = () => []; res.locals.ogBase = "http://test"; next(); });
  app.set("views", path.join(repo, "views"));
  app.set("view engine", "ejs");
  const addUser = (req, res, next) => { const u = req.get("x-test-user"); req.user = u ? users.get(u) || null : null; next(); };
  EF.register(app, { isBotToken: () => false, addUser, job: false });
  await new Promise((r) => { server = app.listen(0, r); });
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => server && server.close());

const page = async (who) => {
  const r = await fetch(base + "/admin/economy/flows", { redirect: "manual", headers: who ? { "x-test-user": who.userId } : {} });
  return { status: r.status, location: r.headers.get("location"), cc: r.headers.get("cache-control"), robots: r.headers.get("x-robots-tag"), html: r.status === 200 ? await r.text() : "" };
};

test("route: the admin area's gate, then econ.telemetry_policy - Staff see 'Admins only.' and no data", async () => {
  for (const who of [null, U.pleb]) {
    const r = await page(who);
    assert.equal(r.status, 302, "signed out / a member: redirected like /admin/economy");
    assert.equal(r.location, "/login");
  }
  let r = await page(U.staff);
  assert.equal(r.status, 200);
  assert.equal(r.cc, "no-store");
  assert.equal(r.robots, "noindex");
  assert.match(r.html, /Admins only\./);
  assert.ok(!r.html.includes("admin-econflows.js"), "no script for Staff");
  assert.ok(!r.html.includes('id="efTiles"'), "no data shells for Staff");
  assert.ok(!r.html.includes('href="/admin/economy/flows"'), "the nav sub-link is the capability's");
  r = await page(U.admin);
  assert.equal(r.status, 200);
  assert.equal(r.cc, "no-store");
  assert.equal(r.robots, "noindex");
  assert.match(r.html, /class="adm-side"/, "inside the admin shell");
  assert.match(r.html, /<a href="\/admin\/economy" aria-current="true">/, "under Economy (the current section)");
  assert.equal(count(r.html, /href="\/admin\/economy\/flows" aria-current="page">Flows \(daily\)</g), 2, "the nav sub-link is the current page (sidebar and sub-bar)");
  assert.equal(count(r.html, /aria-current="page"/g), 2, "nothing else is");
  assert.match(r.html, /href="\/admin\/economy#reserve">Reserve &amp; flows</, "Economy's anchors point back at /admin/economy from here");
  for (const id of ["flows-range", "flows-totals", "flows-chart", "flows-players", "flows-sources", "flows-diagram", "flows-vaults", "flows-recon",
                    "efTiles", "efChart", "efLegend", "efPlayers", "efPlayersFoot", "efSources", "efDiagram", "efPairs", "efVaults", "efRecon", "efReconMore", "efMsg"]) {
    assert.ok(r.html.includes(`id="${id}"`), "#" + id);
  }
  assert.match(r.html, /data-today="2026-12-04" data-max="92"/, "today in New York and the longest range");
  assert.match(r.html, /id="efFrom" name="from" max="2026-12-04"/);
  for (const n of [7, 14, 30, 90]) assert.ok(r.html.includes(`data-days="${n}"`), n + " days");
  assert.equal(count(r.html, /<table data-nofilter/g), 3, "players, by source and vaults opt out of the row filter");
  assert.match(r.html, /<script src="\/public\/js\/admin-econflows\.js\?v=1" defer><\/script>/);
  assert.match(r.html, /admin\.css\?v=4/);
  assert.match(r.html, /admin-shell\.js\?v=2/);
  assert.match(r.html, /New York days/);
  assert.ok(!/money/i.test(r.html.replace(/<script[\s\S]*?<\/script>/g, "").split('id="admMain"')[1]), "PAT, never money");
});

test("totals, the message and the reconciliation line come from the range", () => {
  assert.equal(V.message(SAMPLE), "New York days · 2026-11-21 to 2026-12-04 · today so far");
  const t = V.tiles(SAMPLE);
  for (const s of ["+106,708,573", "304,510,715", "197,802,142", "116,260,797", "93,000,000", "−1,513,575", "+299,187", "−250"]) assert.ok(t.includes(s), s);
  assert.ok(!t.includes("ef-amber"), "−250 over 14 full days isn't amber");
  const line = V.reconLine(SAMPLE);
  for (const s of ["Wallets +171,646,768", "stashes −16,152,833", "escrow −50,000,000", "+105,493,935", "+105,494,185", "R = ΔP − S = <b>−250</b>", "Unexplained R + ΔF <b>−250</b>"]) assert.ok(line.includes(s), s);
  const more = V.reconMore(SAMPLE);
  assert.match(more, /Heists, gangs &amp; turf<\/td><td class="num">−2,471,685<\/td><td class="num">0<\/td><td class="num">−2,471,435<\/td><td class="num">−250<\/td><td>untagged heist moves<\/td>/);
  assert.match(more, /changed <b>\+116,258,097<\/b>; expected <b>\+116,258,097<\/b>/);
  assert.match(more, /adm-pill ok">0</, "supply gap 0");
  assert.match(more, /Unclassified wallet rows: <b>0<\/b>.*Unmapped flow names: <b>0<\/b>/);
  assert.match(more, /every day is after every family's cutover/);
});

test("the tiles' note: staking and the Treasury payout are holders too, shown apart", () => {
  assert.equal(V.TILES_NOTE, "Paid, Taken and Net count what moved between players (wallets, stashes, escrow) and every source; staking and the " +
                             "Treasury payout are shown apart, and moves between players are left out.");
  const src = fs.readFileSync(path.join(repo, "public/js/admin-econflows.js"), "utf8");
  assert.ok(!/every other holder/.test(src));
  assert.match(src, /\$\('efTilesNote'\)\.textContent = d\.days\.length \? TILES_NOTE : ''/);
});

test("the retry while older days compute: the same days change only the message; new days redraw and keep what the owner opened", () => {
  // the decision
  const fewer = Object.assign(copy(SAMPLE), { days: SAMPLE.days.slice(1), pending: ["2026-11-21"] });
  assert.equal(V.retryAction(null, SAMPLE), "render", "the first answer / a range the owner picked");
  assert.equal(V.retryAction(fewer, copy(fewer)), "message", "a retry with the same days: nothing redrawn");
  assert.equal(V.retryAction(fewer, SAMPLE), "keep", "a retry that brought a day: redraw, keep the view");
  // the wiring: load(true) on the timer, the decision taken against what the page shows
  const src = fs.readFileSync(path.join(repo, "public/js/admin-econflows.js"), "utf8");
  assert.match(src, /var act = retryAction\(retry \? st\.data : null, b\);/);
  assert.match(src, /if \(act === 'message'\) msg\(line\(b\)\);/);
  assert.match(src, /else if \(act === 'keep'\) \{ var v = viewState\(doc\); render\(b\); restoreView\(doc, v, toggle\); \}/);
  assert.match(src, /st\.timer = win\.setTimeout\(function \(\) \{ load\(true\); \}, 60000\)/);
  // the view state: open rows by id, the tables' and the open detail boxes' scroll
  const fakeDoc = (open, tables, details) => {
    const ids = ["efPd-2026-12-04", "efPd-2026-11-25", "efSrc-house", "efV-house"];
    const rows = {};
    const btns = ids.map((id) => {
      const det = { scrollLeft: (details[id] || 0), closest: () => rows[id] };
      rows[id] = { id, hidden: !open.includes(id), querySelector: () => det, det };
      return { attrs: { "aria-controls": id, "aria-expanded": String(open.includes(id)) }, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; } };
    });
    const tbls = tables.map(([l, t]) => ({ scrollLeft: l, scrollTop: t }));
    return {
      btns, rows, tbls,
      querySelectorAll(sel) {
        if (sel === '.ef-x[aria-expanded="true"]') return btns.filter((b) => b.attrs["aria-expanded"] === "true");
        if (sel === ".ef-tbl") return tbls;
        if (sel === ".ef-subrow:not([hidden]) .ef-detail") return Object.values(rows).filter((r) => !r.hidden).map((r) => r.det);
        throw new Error("unexpected selector " + sel);
      },
      querySelector(sel) { const m = /^\.ef-x\[aria-controls="([^"]+)"\]$/.exec(sel); return m ? btns.find((b) => b.attrs["aria-controls"] === m[1]) || null : null; },
      getElementById(id) { return rows[id] || null; },
    };
  };
  const before = fakeDoc(["efPd-2026-11-25", "efV-house", "efPd-2026-11-20"], [[0, 0], [140, 0], [35, 60]], { "efPd-2026-11-25": 80 });
  const v = V.viewState(before);
  assert.deepEqual(v, { open: ["efPd-2026-11-25", "efV-house"], tables: [[0, 0], [140, 0], [35, 60]], details: [["efPd-2026-11-25", 80]] });
  // after the redraw everything is closed and at 0; the rows still there reopen (as a click would), the scroll comes back
  const after = fakeDoc([], [[0, 0], [0, 0], [0, 0]], {});
  const toggled = [];
  V.restoreView(after, Object.assign({}, v, { open: [...v.open, "efPd-2026-10-01"] }), (b) => {
    const id = b.getAttribute("aria-controls");
    toggled.push(id);
    b.attrs["aria-expanded"] = "true";
    after.rows[id].hidden = false;
  });
  assert.deepEqual(toggled, ["efPd-2026-11-25", "efV-house"], "a row that isn't there any more is skipped");
  assert.deepEqual(after.tbls.map((t) => [t.scrollLeft, t.scrollTop]), [[0, 0], [140, 0], [35, 60]]);
  assert.equal(after.rows["efPd-2026-11-25"].det.scrollLeft, 80);
  V.restoreView(after, null, () => assert.fail("nothing to restore"));
});

test("players table: newest first, one detail row per day, range totals in the footer", () => {
  const p = V.playersTable(SAMPLE);
  assert.equal(count(p.body, /class="ef-row"/g), 14);
  assert.equal(count(p.body, /class="ef-subrow" id="efPd-/g), 14);
  assert.ok(p.body.indexOf("2026-12-04 (so far)") < p.body.indexOf("2026-11-21"), "newest first, today so far");
  assert.match(p.foot, /14 days<\/th><td class="num">304,510,715<\/td><td class="num">197,802,142<\/td><td class="num ef-pos">\+106,708,573<\/td><td class="num">−1,513,575<\/td><td class="num">\+299,187<\/td><td class="num">567,576,001<\/td><td class="num">−250<\/td>/);
  const d27 = V.dayDetail(SAMPLE, SAMPLE.days.find((x) => x.day === "2026-11-27"));
  assert.match(d27, /Residual −250\. Website queues in flight 0/);
  assert.match(d27, /Heists, gangs &amp; turf: wallet −163,565, holders 0, vaults −163,315, difference −250 \(usually untagged heist moves\)/);
  assert.match(d27, /between players \(fees shown under Taken\)/, "the within bands");
  assert.match(d27, /data-nofilter/, "nested tables opt out too");
  const d30 = V.dayDetail(SAMPLE, SAMPLE.days.find((x) => x.day === "2026-11-30"));
  assert.match(d30, /📈 Staking<\/th><td class="num">0<\/td><td class="num">3,000,000<\/td><td class="num ef-neg">−3,000,000<\/td>/);
});

test("by source: largest net first, groups open to their members, staking and the Treasury last", () => {
  const s = V.sourcesTable(SAMPLE);
  const order = [...s.matchAll(/aria-controls="efSrc-([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order.slice(0, 4), ["mint", "incentives", "house", "rooms"]);
  assert.deepEqual(order.slice(-2), ["_staking", "_treasury"]);
  assert.match(s, /🎰 House \(casino bankroll\)<\/button><\/th><td class="num">164,881,250<\/td><td class="num">175,332,480<\/td><td class="num ef-neg">−10,451,230<\/td>/);
  assert.match(s, /🏠 Pad vaults \(2\)<\/button><\/th><td class="num">16,774,707<\/td><td class="num">6,724,500<\/td><td class="num ef-pos">\+10,050,207<\/td>/);
  assert.match(s, /🪙 Fort Knox<\/button><\/th><td class="num">2,883,641<\/td><td class="num">10,259,225<\/td><td class="num ef-neg">−7,375,584<\/td>/);
  assert.match(s, /🐸 Pepe-local<\/button><\/th>.*?<td class="num ef-neg">−773,150<\/td>/);
  assert.ok(s.includes(">Pad A<") && s.includes(">Unlisted pad #726619<") && s.includes(">Fixture Gang<") && s.includes(">Market #94<"), "members by label");
  assert.ok(!/room:|gang:|p:5f61f2/.test(s), "no raw keys or member ids");
  assert.match(s, /All sources<\/th>.*with staking and the Treasury payout \+105,494,185/);
});

test("the chart: net by source (top six + Others, the net line, today faded) and gross; tokens only, no hex", () => {
  const c = V.chart(SAMPLE, "net", 900);
  assert.equal(count(c.svg, /class="ef-day"/g), 14);
  assert.equal(count(c.legend, /<li>/g), 8, "six sources + Others + the net line");
  assert.match(c.legend, /ef-b7"><\/i>Others \(8\)/);
  assert.match(c.svg, /<g opacity="\.5">/, "today is drawn faded");
  assert.match(c.svg, /role="group" aria-labelledby="efChartTitle efChartDesc"/);
  assert.match(c.svg, /<desc id="efChartDesc">14 New York days from 2026-11-21 to 2026-12-04\. Net to players over the range \+106,708,573 PAT/);
  assert.match(c.svg, /aria-label="2026-11-27: net to players \+8,068,607; Mint \+7,153,846/);
  assert.equal(c.tips.length, 14);
  assert.match(c.tips[13], /12-04 \(so far\)/);
  assert.ok(!/#[0-9a-f]{3,6}\b|fill="#|rgb\(/i.test(c.svg), "colours come from classes / CSS tokens");
  assert.equal(count(c.svg, /<text class="ef-axis" x="[\d.]+" y="274" text-anchor="middle">/g), 2, "every 7th day labelled (12-04, 11-27)");
  const g = V.chart(SAMPLE, "gross", 360);
  assert.match(g.legend, /Paid to players.*Taken from players.*Net to players/);
  assert.match(g.svg, /class="ef-fpaid"/);
  assert.match(g.svg, /class="ef-ftaken"/);
  assert.match(g.svg, /viewBox="0 0 360 220"/, "phone height");
  // 90 days on a phone: bars never under 3 px, a label every 21 days
  const long = copy(SAMPLE);
  while (long.days.length < 90) long.days.unshift(Object.assign(copy(SAMPLE.days[0]), { day: V.addDays(long.days[0].day, -1) }));
  const l = V.chart(long, "net", 310);
  assert.equal(count(l.svg, /class="ef-day"/g), 90);
  const widths = [...l.svg.matchAll(/<path class="ef-f\d" d="M([\d.]+) [\d.]+H([\d.]+)V/g)].map((m) => +m[2] - +m[1]);
  assert.ok(widths.length && Math.min(...widths) >= 2.95, "bars >= 3 px: " + Math.min(...widths));
  assert.ok(count(l.svg, /text-anchor="middle">\d\d-\d\d</g) <= 6, "x labels thinned on a phone");
});

test("the flow diagram: horizontal on a desktop, vertical with a key on a phone; between vaults ranked, no player-side pairs", () => {
  const h = V.diagram(SAMPLE, "net", 900);
  assert.match(h.svg, /👛 Players · net \+107M/);
  for (const s of ["🖨️ Mint", "🎁 Incentive budget", "🎰 House (casino bankroll)", "🪙 Fort Knox"]) assert.ok(h.svg.includes(s), s);
  assert.match(h.svg, /class="ef-rib in"/);
  assert.match(h.svg, /class="ef-rib out"/);
  assert.equal(h.key, "");
  const v = V.diagram(SAMPLE, "net", 360);
  assert.match(v.key, /🖨️ Mint<\/span><span class="num">93,000,000/);
  assert.match(v.key, /🎰 House \(casino bankroll\)<\/span><span class="num">10,451,230/);
  assert.match(v.key, /Others \(\d\)/, "small sources merge (3% on a phone)");
  const gr = V.diagram(SAMPLE, "gross", 900);
  assert.match(gr.svg, /Players · paid 305M · taken 198M/);
  const pairs = V.pairsList(SAMPLE);
  assert.ok(pairs.indexOf("🏛️ Federal Reserve <span aria-hidden=\"true\">→</span>") < pairs.indexOf("🖨️ Mint <span"), "largest first");
  assert.match(pairs, /^<li><span class="ef-pair">🏛️ Federal Reserve .*🎁 Incentive budget<\/span><span class="num">29,286,135<\/span>/);
  assert.ok(count(pairs, /<li/g) <= 21, "top 20 + Others");
  assert.ok(!/Players(&#39;|') (wallets|stashes)|Escrow holds/.test(pairs), "between vaults only");
  assert.ok(!/color-mix/.test(fs.readFileSync(path.join(repo, "public/css/admin.css"), "utf8")), "no color-mix (older WebKit)");
});

test("vaults: the players' side apart, open / in / out / close / change, a detail per holder", () => {
  const t = V.vaultsTable(SAMPLE);
  assert.ok(t.indexOf("Players' side") < t.indexOf("👛 Players&#39; wallets") && t.indexOf("👛 Players&#39; wallets") < t.indexOf('colspan="6">Vaults<'));
  const change = (label) => { const m = new RegExp(label.replace(/[()]/g, "\\$&") + "</button></th>(?:<td class=\"num[^\"]*\">[^<]*</td>){4}<td class=\"num[^\"]*\">([^<]*)</td>").exec(t); return m && m[1]; };
  assert.equal(change("🎰 House (casino bankroll)"), "+7,821,579");
  assert.equal(change("🏛️ Federal Reserve"), "−7,002,139");
  assert.equal(change("🎁 Incentive budget"), "+2,616,548");
  assert.equal(change("🪙 Fort Knox"), "−1,030,595");
  assert.equal(change("🏠 Pad vaults (2)"), "+6,805,979");
  assert.equal(change("🎩 Gang treasuries (1)"), "−1,083,997");
  assert.equal(change("🔮 Market pots (5)"), "−1,143,757");
  assert.equal(change("🎟️ Lotto pot"), "+1,116,000");
  assert.equal(change("👛 Players&#39; wallets"), "+171,646,768");
  assert.match(t, /Casino rows are per-round net/);
  const house = t.slice(t.indexOf('id="efV-house"'), t.indexOf("</tr>", t.indexOf("Casino rows are per-round net")));
  assert.match(house, /Players&#39; wallets<\/th><td class="num">175,328,158<\/td><td class="num">164,881,250<\/td>/);
  assert.match(house, /aria-label="Per day"/);
  assert.equal(count(house.slice(house.indexOf('aria-label="Per day"')), /<tr><td>2026-/g), 14);
});

test("before a cutover: n/a (before cutover), never a number; amber over the warning line; labels escaped", () => {
  const d = copy(SAMPLE);
  d.days[0].coverage = { full: false, missing: ["pools", "escrow"] };
  d.days[0].recon.residual = null;
  d.days[0].recon.unexplained_site = null;
  d.range.recon.residual = null;
  d.range.recon.unexplained_site = null;
  d.range.full_days = 13;
  d.range.coverage = { full: false, missing: ["pools", "escrow"] };
  const p = V.playersTable(d);
  assert.equal(count(p.body, /n\/a \(before cutover\)/g), 1);
  assert.match(p.foot, /n\/a \(before cutover\)/);
  assert.match(V.tiles(d), /<b>Residual<\/b><span>n\/a<\/span><small class="ef-sub">1 of 14 days before the cutover of pools, escrow<\/small>/);
  assert.match(V.reconLine(d), /Residual <b>n\/a<\/b> \(before the cutover of pools, escrow on 1 day\(s\)\)/);
  assert.match(V.reconMore(d), /1 of 14 days are before the cutover of pools, escrow/);
  assert.match(V.dayDetail(d, d.days[0]), /Residual n\/a: before the cutover of pools, escrow/);
  // one rule everywhere: a day is amber over 10,000 (not at it), a range over 10,000 x its full days (n/a days don't count) - on
  // Unexplained (R + the website's queues in flight), which is R when nothing is in flight
  const flat = (rc, v) => { rc.residual = v; rc.unexplained_site = v; };
  const a = copy(SAMPLE);
  flat(a.range.recon, 140001);
  flat(a.days[6].recon, 10001);
  flat(a.days[7].recon, -10000);
  assert.match(V.tiles(a), /<div class="ef-amber"><b>Residual<\/b><span>\+140,001/);
  assert.equal(count(V.playersTable(a).body, /class="num ef-amber"/g), 1, "a day over 10,000 is amber, a day at 10,000 isn't");
  assert.match(V.playersTable(a).foot, /class="num ef-amber">\+140,001</);
  assert.match(V.reconLine(a), /<b class="ef-amber">\+140,001<\/b>/);
  flat(a.range.recon, 140000);
  assert.ok(!V.tiles(a).includes("ef-amber") && !V.playersTable(a).foot.includes("ef-amber") && !V.reconLine(a).includes("ef-amber"), "14 x 10,000 isn't");
  a.range.full_days = 13;
  assert.ok(V.tiles(a).includes("ef-amber") && V.playersTable(a).foot.includes("ef-amber") && V.reconLine(a).includes("ef-amber"), "over 13 full days it is");
  a.range.recon.by_cat = [["heists", 0, 0, -130001, 130001], ["commands", 0, 0, -130000, 130000]];
  assert.equal(count(V.reconMore(a), /ef-amber/g), 1, "a category's difference: the range's rule");
  assert.deepEqual([V.amber(10000, 1), V.amber(10001, 1), V.amber(-10001, 0), V.amber(140000, 14), V.amber(140001, 14)], [false, true, true, false, true]);
  const x = copy(SAMPLE);
  x.labels.members["p:5f61f2"] = "<img src=x onerror=alert(1)>";
  x.labels.src.house = "🎰 <b>House</b>";
  const all = V.sourcesTable(x) + V.vaultsTable(x) + V.chart(x, "net", 900).svg + V.diagram(x, "net", 900).svg + V.pairsList(x);
  assert.ok(!all.includes("<img") && !all.includes("<b>House"), "labels are escaped");
  assert.ok(all.includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("the Residual is amber only when Unexplained is: a residual the website's queues in flight explain is plain and names them", () => {
  const casino = (rc, R, part, U) => {
    rc.residual = R;
    rc.unexplained_site = U;
    rc.inflight_site = { open: 0, close: part, delta: part, parts: { claims: 0, unrouted: 0, inbox: 0, casino_tables: part } };
  };
  // the Residual cell of a day in the players table (its row: the button controls efPd-<day>; the cell: the row's last <td>)
  const cell = (body, day) => {
    const i = body.indexOf('aria-controls="efPd-' + day + '"');
    const row = body.slice(i, body.indexOf("</tr>", i));
    return row.slice(row.lastIndexOf("<td"));
  };
  const u = copy(SAMPLE);
  const ex = u.days[6], un = u.days[7], pl = u.days[8];
  casino(ex.recon, -70000, 70000, 0);       // chips at a casino table across midnight: R −70,000, explained in flight
  casino(un.recon, 12000, 0, 12000);        // nothing in flight: unexplained, over the line
  casino(pl.recon, -12000, 2000, -10000);   // partly explained, under the line once explained
  const body = V.playersTable(u).body;
  assert.equal(cell(body, ex.day), '<td class="num">−70,000<small class="ef-why">in flight: casino tables +70,000</small></td>', "explained: plain, the part named");
  assert.equal(cell(body, un.day), '<td class="num ef-amber">+12,000</td>', "unexplained: amber");
  assert.equal(cell(body, pl.day), '<td class="num">−12,000<small class="ef-why">in flight: casino tables +2,000</small></td>');
  assert.equal(count(body, /class="num ef-amber"/g), 1, "one amber Residual cell: the unexplained day's");
  const dd = V.dayDetail(u, ex);
  assert.ok(!dd.includes("ef-amber"), "the explained day's detail has no amber");
  assert.match(dd, /Residual −70,000\. Website queues in flight \+70,000 \(claims 0, route intents 0, turf inbox 0, casino tables \+70,000\)\. Unexplained 0\./);
  assert.match(V.dayDetail(u, un), /Unexplained <span class="ef-amber">\+12,000<\/span>/);
  // the range: R over 14 x 10,000, explained in flight -> plain in the tile, the footer and the reconciliation, with the note
  casino(u.range.recon, -700000, 700000, 0);
  assert.match(V.tiles(u), /<div><b>Residual<\/b><span>−700,000<\/span><small class="ef-sub">unexplained after the website's queues 0 · in flight: casino tables \+700,000<\/small><\/div>/);
  assert.match(V.playersTable(u).foot, /<td class="num">−700,000<small class="ef-why">in flight: casino tables \+700,000<\/small><\/td><\/tr>$/);
  assert.match(V.reconLine(u), /Residual R = ΔP − S = <b>−700,000<\/b> \(in flight: casino tables \+700,000\)\. Website queues in flight \+700,000\. Unexplained R \+ ΔF <b>0<\/b>\./);
  // ... and amber everywhere once Unexplained is over the line
  u.range.recon.unexplained_site = 140001;
  assert.match(V.tiles(u), /<div class="ef-amber"><b>Residual<\/b><span>−700,000<\/span>/);
  assert.match(V.playersTable(u).foot, /<td class="num ef-amber">−700,000<\/td><\/tr>$/);
  assert.match(V.reconLine(u), /Residual R = ΔP − S = <b class="ef-amber">−700,000<\/b>\. .*Unexplained R \+ ΔF <b class="ef-amber">\+140,001<\/b>/);
});

test("the boot's query, the clipped range's notice, the supply line and the by-category help", () => {
  // a malformed ?from= leaves the default range (it used to throw in boot and leave the page on Loading)
  assert.deepEqual(V.query("?from=%E0%A4%A&to=2026-12-04"), { from: "", to: "2026-12-04" });
  assert.deepEqual(V.query("?from=2026-11-01&to=2026-12-04#recon"), { from: "2026-11-01", to: "2026-12-04#recon" });
  assert.deepEqual(V.query(""), {});
  assert.deepEqual(V.query("?a&b=1&%ZZ=2"), { a: "", b: "1" });
  // render() keeps the clipped notice on the message line
  assert.equal(V.message(SAMPLE, 92), "New York days · 2026-11-21 to 2026-12-04 · today so far · clipped to 92 days");
  assert.equal(V.message(SAMPLE, 0), V.message(SAMPLE));
  const src = fs.readFileSync(path.join(repo, "public/js/admin-econflows.js"), "utf8");
  assert.match(src, /function line\(d\) \{ return message\(d, st\.clipped \? MAXD : 0\); \}/);
  assert.ok(!/decodeURIComponent\(kv\[1\]/.test(src), "no unguarded decode in boot");
  // the supply line and the by_cat table's help
  const more = V.reconMore(SAMPLE);
  assert.match(more, /from Pepe-local [\d,]+ · to Pepe-local [\d,]+, plus the unknown, the residual and cutover corrections\); gap/);
  const d = copy(SAMPLE);
  d.range.recon.by_cat = [["heists", 0, 0, -250, 250]];
  assert.match(V.reconMore(d), /<h3>By category<\/h3><p class="adm-help">Wallet = the wallet side, Holders = stashes and escrow, Vaults = the vault side; Difference = Wallet \+ Holders − Vaults\.<\/p><div class="adm-tbl">/);
  assert.ok(!/money/i.test(src), "PAT, never money");
});

test("an empty range and every view: no NaN / undefined anywhere", () => {
  const empty = Object.assign(copy(SAMPLE), { days: [], range: { days: 0, full_days: 0, coverage: { full: true, missing: [] }, players: { src: [], staking: { in: 0, out: 0, by: {} }, treasury: { in: 0, by: {} }, within: [], tot: { paid: 0, taken: 0, net: 0, staking: 0, treasury: 0, within_moved: 0, minted_to_wallets: 0 } }, vaults: {}, matrix: [], recon: null } });
  assert.match(V.message(empty), /the range starts after today/);
  assert.match(V.playersTable(empty).body, /No days in this range/);
  assert.match(V.chart(empty, "net", 600).svg, /No days in this range/);
  assert.match(V.diagram(empty, "net", 600).svg, /Nothing moved/);
  for (const d of [SAMPLE, empty]) {
    const out = [V.message(d), V.tiles(d), V.chart(d, "net", 900).svg, V.chart(d, "gross", 340).svg, V.playersTable(d).body, V.playersTable(d).foot, V.sourcesTable(d),
                 V.diagram(d, "net", 900).svg, V.diagram(d, "gross", 340).svg, V.diagram(d, "net", 340).key, V.pairsList(d), V.vaultsTable(d), V.reconLine(d), V.reconMore(d)].join("\n");
    assert.ok(!/NaN|undefined|Infinity|\[object/.test(out), "clean output");
  }
});

test("admin-shell.js: a table marked data-nofilter gets no filter box (its detail rows stay with their rows)", () => {
  const src = fs.readFileSync(path.join(repo, "public/js/admin-shell.js"), "utf8");
  const mk = (tag) => ({ tag, value: "", children: [], attrs: {}, appendChild(c) { this.children.push(c); }, setAttribute(k, v) { this.attrs[k] = String(v); },
                         getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }, hasAttribute(k) { return k in this.attrs; },
                         addEventListener() {}, classList: { toggle() {}, add() {}, remove() {} } });
  const inserted = [];
  const main = { querySelectorAll: () => tables };
  const table = (attrs) => {
    const t = mk("table");
    Object.assign(t.attrs, attrs);
    const rows = Array.from({ length: 20 }, () => ({ textContent: "row", classList: { toggle() {} } }));
    t.tBodies = [{ rows }];
    t.rows = rows;
    t.closest = () => null;
    t.parentElement = { className: "adm-tbl", parentNode: { insertBefore: (bar) => inserted.push([t, bar]) } };
    return t;
  };
  const tables = [table({ "data-nofilter": "" }), table({})];
  const ctx = { window: { addEventListener() {} }, location: { hash: "" }, document: { getElementById: (id) => (id === "admMain" ? main : null), querySelectorAll: () => [], createElement: mk } };
  ctx.window.document = ctx.document;
  vm.runInNewContext(src, ctx);
  assert.equal(inserted.length, 1, "one filter box");
  assert.equal(inserted[0][0], tables[1], "on the plain table only");
  assert.ok(!("data-filtered" in tables[0].attrs));
});
