// The North Pole heist's fifth find - the legendary 🎅 Borrowed Hat, a hat for the heist avatar (layer santahat) - and the three
// looks only its achievements give: 💍 Five Golden Rings, Silent Night and Nothing Left But Crumbs. The hat comes about once in
// twelve finds; it never covers an eye, a mask's front or a mouth. The unlocks are never for sale and never drop; nothing moves.
//   node --test test/northpole-finds.test.js      (uses a temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "northpole-finds-test-")));
require(path.join(repo, "public", "js", "avatar.js"));
const { runQuery, getQuery } = require(path.join(repo, "dbUtils"));
const CS = require(path.join(repo, "cosmeticstyle"));
const C = require(path.join(repo, "cosmetics"));
const CAT = JSON.parse(fs.readFileSync(path.join(repo, "cosmetics.json"), "utf8"));
const ACH = JSON.parse(fs.readFileSync(path.join(repo, "achievements.json"), "utf8")).achievements;
const byId = new Map(CAT.items.map((it) => [it.id, it]));
const HAT = byId.get("gh_borrowed_hat");
const UNLOCKS = [["ad_five_rings", "avatar_decoration", "Five Golden Rings", "cf_np_days5", "rare"], ["nc_silent_night", "name_color", "Silent Night", "cf_np_silent", "rare"],
                 ["bn_empty_vault", "profile_banner", "Nothing Left But Crumbs", "cf_np_last", "legendary"]];
const DAYS = ["2026-12-01", "2026-12-25", "2027-01-05", "2027-01-06", "2027-12-25"].map((d) => Date.parse(d + "T12:00:00Z"));

const f = globalThis.pepeAvatarSVG, L = globalThis.pepeAvatarLayers;
const RECT = /<rect x="(\d+)" y="(\d+)" width="([\d.]+)" height="[\d.]+" fill="([^"]+)"\/>/g;
const grid = (svg) => {
  const g = Array.from({ length: 17 }, () => Array(17).fill(null));
  for (const m of svg.matchAll(RECT)) for (let i = 0; i < Math.round(Number(m[3]) - 0.02); i++) g[+m[2]][+m[1] + i] = m[4];
  return g;
};
const RED = ["#D01F2E", "#F04452", "#8F0F1E"], FUR = ["#FFFFFF", "#B4C4D6"];
const cells = (g, colors) => g.flatMap((row, y) => row.map((c, x) => (colors.includes(c) ? [y, x] : null)).filter(Boolean));

test("🎅 Borrowed Hat: a legendary hat for the heist avatar, found in the North Pole heist only, never for sale", () => {
  assert.deepEqual([HAT.kind, HAT.name, HAT.rarity, HAT.price, HAT.source, HAT.drop_events, HAT.style], ["gtf_hat", "Borrowed Hat", "legendary", 0, ["drop"], ["northpole"], { layer: "santahat" }]);
  assert.ok(!HAT.season && !HAT.unlock && !HAT.perk && !HAT.bound);
  for (const at of DAYS) assert.equal(C.onSale(HAT, at), false);
  assert.match(HAT.desc, /North Pole heist/);
  assert.doesNotMatch(HAT.desc, /money|cash|dollar|\$|one.day|today/i);
  assert.ok(L.hat.includes("santahat"), "avatar.js paints it");
  assert.ok(CS.GTF_LAYERS.gtf_hat.includes("santahat"), "the hub's look enum knows it");
  assert.deepEqual(CS.lookOf(HAT), { gtf: ["hat", "santahat"] });
  const r = C.render(HAT);
  assert.deepEqual([r.opt, r.layer, r.emoji], ["hat", "santahat", "🎅"]);
});

test("a find is the hat about 1 time in 12; the other four keep their odds among themselves; no other event drops it", () => {
  const finds = CAT.items.filter((it) => (it.drop_events || []).includes("northpole"));
  assert.equal(finds.length, 5);
  const sum = finds.reduce((a, it) => a + it.drop_weight, 0);
  assert.ok(Math.abs(sum / HAT.drop_weight - 12) < 0.25, `1 in ${(sum / HAT.drop_weight).toFixed(2)}`);
  // the picker itself, over an even sweep of the dice (share 1: the event's own things, as Pepe's North Pole roll does it)
  const rnd = Math.random, got = {}, N = 6000;
  try {
    for (let i = 0; i < N; i++) { let n = 0; Math.random = () => (n++ ? (i + 0.5) / N : 0); const it = C.pickDrop("northpole", null, 1); got[it.id] = (got[it.id] || 0) + 1; }
    assert.equal(Object.keys(got).length, 5);
    assert.ok(N / got.gh_borrowed_hat > 11.5 && N / got.gh_borrowed_hat < 12.5, `1 in ${(N / got.gh_borrowed_hat).toFixed(2)}`);
    assert.ok(Math.abs(got.nc_naughty_list / got.bn_workshop_3am - 3) < 0.05, "12 to 4 as before");
    for (const event of ["crack", "door", "store", "convoy", "arena", "bingo", "bounty", "duel", "brawl", "lotto", "wheel_jackpot", ""]) {
      for (let i = 0; i < 400; i++) { let n = 0; Math.random = () => (n++ ? (i + 0.5) / 400 : 0); const it = C.pickDrop(event, null, 1); assert.notEqual(it && it.id, "gh_borrowed_hat", event); }
    }
  } finally { Math.random = rnd; }
});

test("the hat's art: red with white fur and a pompom, tilted, wider than the head - and unlike every other hat", () => {
  const g = grid(f(42, 64, { hat: "santahat" }));
  const red = cells(g, RED), fur = cells(g, FUR).filter(([y]) => y <= 7);
  assert.ok(red.length >= 25, "mostly red: " + red.length);
  assert.ok(fur.length >= 20, "a real fur trim: " + fur.length);
  const xs = [...red, ...fur].map(([, x]) => x);
  assert.ok(Math.min(...xs) < 4 && Math.max(...xs) > 12, "wider than the head (canvas cols 4-12): a size too big");
  // tilted: the brim's white is higher on the right than on the left
  const top = (x) => Math.min(...cells(g, ["#FFFFFF"]).filter(([y, cx]) => cx === x && y <= 5).map(([y]) => y));
  assert.ok(top(12) < top(5), `right ${top(12)}, left ${top(5)}`);
  // the pompom: a 3-wide white ball at the left, lower than the brim
  assert.deepEqual([1, 2, 3].map((x) => g[5][x]), ["#FFFFFF", "#FFFFFF", "#FFFFFF"]);
  const me = f(42, 64, { hat: "santahat" });
  for (const hat of L.hat) if (hat !== "santahat") assert.notEqual(f(42, 64, { hat }), me, hat);
});

test("the hat covers no eye, no mouth and nothing a mask or an outfit shows on the face (200 seeds, every mask and outfit)", () => {
  // the frog's face is canvas rows 6-12, cols 4-12 (its eyes rows 6-7): there the hat changes nothing - against the Beanie, which
  // also drops the seed's own hat
  const same = (seed, o, what) => {
    const a = grid(f(seed, 64, { bg: "city", ...o, hat: "santahat" })), b = grid(f(seed, 64, { bg: "city", ...o, hat: "beanie" }));
    for (let y = 6; y < 17; y++) for (let x = 4; x < 17; x++) assert.equal(a[y][x], b[y][x], `seed ${seed} ${what}: the hat paints ${y},${x}`);
    for (let y = 8; y < 17; y++) for (let x = 0; x < 4; x++) assert.equal(a[y][x], b[y][x], `seed ${seed} ${what}: the hat paints ${y},${x}`);
  };
  for (let seed = 0; seed < 200; seed++) same(seed, {}, "bare");
  for (const seed of [3, 42, 99, 1234]) {
    for (const mask of L.mask) same(seed, { mask }, mask);
    for (const outfit of L.outfit) same(seed, { outfit }, outfit);
    for (const prop of L.prop) same(seed, { prop }, prop);
  }
});

test("the three unlocks: free with their achievement, never sold, never dropped, names of their own, readable, nothing moves", () => {
  for (const [id, kind, name, ach, rarity] of UNLOCKS) {
    const it = byId.get(id);
    assert.ok(it, id);
    assert.deepEqual([it.kind, it.name, it.rarity, it.price, it.source, it.unlock], [kind, name, rarity, 0, ["achievement"], { achievement: ach }], id);
    assert.ok(!it.drop_weight && !it.drop_events && !it.season && !it.perk, id);
    for (const at of DAYS) assert.equal(C.onSale(it, at), false, id);
    const a = ACH.find((x) => x.id === ach);
    assert.ok(a && it.desc.startsWith(a.name + ": "), id + ": its text says how to get it");
    assert.doesNotMatch(it.name + it.desc, /money|cash|dollar|\$|one.day|today/i, id);
    assert.equal(CAT.items.filter((x) => x.name.toLowerCase() === it.name.toLowerCase()).length, 1, id);
    for (const k of ["spin", "animate", "animated", "hue"]) assert.ok(!it.style[k], `${id}.${k}`);
  }
  // no picker ever returns one
  const rnd = Math.random;
  try {
    for (const share of [0, 1]) for (let i = 0; i < 400; i++) { let n = 0; Math.random = () => (n++ ? (i + 0.5) / 400 : 0.5); const it = C.pickDrop("northpole", null, share); assert.ok(!it || !UNLOCKS.some((u) => u[0] === it.id)); }
  } finally { Math.random = rnd; }
});

const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test("they are drawn: five gold rings one inside the other; night blue climbing to starlight; a bare vault with a plate of crumbs and one sock", () => {
  const ring = byId.get("ad_five_rings").style.ring, bn = byId.get("bn_empty_vault").style.banner, nc = byId.get("nc_silent_night").style.gradient;
  // rings: the border and every second shadow are gold, with a dark gap between (Countdown is twelve strokes on ONE ring)
  const gold = (c) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)); return r > 230 && g > 180 && b < 140; };
  const sh = ring.shadows;
  assert.equal([ring.border, ...sh.map((s) => s.color)].filter(gold).length, 5, "five golden rings");
  sh.forEach((s, i) => { assert.equal(gold(s.color), i % 2 === 1, "gap, ring, gap, ring"); assert.ok(s.spread > (i ? sh[i - 1].spread : 0), "each outside the last"); });
  assert.ok(sh[sh.length - 1].spread <= 12, "fits the small cards");
  assert.ok(sh.every((s) => Number.isInteger(s.spread)), "whole pixels: half ones blur the five rings into a coil");
  assert.equal(byId.get("ad_five_rings").style.emoji, "🍐", "the partridge left its pear (Windows draws the ring emoji silver)");
  // the name: every stop reads on the site's grounds, and it only ever gets lighter
  for (const c of nc) for (const ground of ["#111312", "#1a1a1a", "#17301a"]) assert.ok(contrast(c, ground) >= 3.5, `${c} on ${ground}: ${contrast(c, ground).toFixed(2)}`);
  for (const c of nc) assert.ok(contrast(c, "#1a1a1a") >= 4.5, c);
  nc.reduce((p, c) => { assert.ok(lum(c) > lum(p), `${c} is lighter than ${p}`); return c; });
  assert.ok(parseInt(nc[0].slice(5), 16) > 200 && parseInt(nc[0].slice(1, 3), 16) < 110, "it starts blue");
  // the banner: every crumb lies on the plate or right beside it, the sock hangs together - at any width (px from one place)
  const css = CS.bannerCss(bn);
  assert.match(css, /radial-gradient\(circle at calc\(58% - 17px\) calc\(80% - 2px\), #d9964e/);
  const at = (x, y) => bn.filter((g) => g.fn === "radial" && g.at[0] === x && g.at[1] === y);
  assert.equal(at(58, 80).filter((g) => g.shape === "circle").length, 8, "crumbs");
  for (const g of at(58, 80)) assert.ok(Math.abs(g.at[2] || 0) <= 70 && Math.abs(g.at[3] || 0) <= 8, JSON.stringify(g.at));
  assert.equal(at(36, 25).filter((g) => /^#d8343c$/.test(g.stops[0][0])).length, 2, "one sock: a leg and a foot");
  // the vault door is the badges' own: gold and peppermint, with a four-armed gold wheel on it - not a set of plain rings
  const door = at(86, 46), face = door[door.length - 1].stops.map((s) => s[0]);
  for (const c of ["#ffcf4d", "#d8343c", "#f7f1ea"]) assert.ok(face.includes(c), "door: " + c);
  assert.deepEqual(door.filter((g) => Math.abs(g.at[2] || 0) + Math.abs(g.at[3] || 0) === 16).map((g) => g.at.slice(2)), [[16, 0], [-16, 0], [0, 16], [0, -16]], "the wheel's four knobs");
});

test("a gradient's place may carry a px offset; a place without one is written as it always was", () => {
  const g = (at) => CS.gradient({ fn: "radial", shape: "circle", at, stops: ["#fff", "#000"] });
  assert.equal(g([20, 30]), "radial-gradient(circle at 20% 30%, #fff, #000)");
  assert.equal(g([20, 30, 0, 0]), g([20, 30]));
  assert.equal(g([20, 30, 5, -1.5]), "radial-gradient(circle at calc(20% + 5px) calc(30% - 1.5px), #fff, #000)");
});

test("the achievement hands its look over, once", async () => {
  await runQuery("CREATE TABLE IF NOT EXISTS users (userId TEXT PRIMARY KEY, username TEXT, displayname TEXT, camfrogUsername TEXT, points_balance INTEGER DEFAULT 0, level INTEGER DEFAULT 1, avatar TEXT)");
  await runQuery("INSERT INTO users (userId, username) VALUES ('u-bob', 'bob')");
  await C.ready;
  for (const [id, , , ach] of UNLOCKS) {
    await C.grantUnlocks("u-bob", { achievement: ach });
    await C.grantUnlocks("u-bob", { achievement: ach });
    assert.equal((await getQuery("SELECT COUNT(*) AS n FROM user_cosmetics WHERE user_id = 'u-bob' AND item_id = ?", [id]))[0].n, 1, id);
  }
  assert.equal((await getQuery("SELECT COUNT(*) AS n FROM user_cosmetics WHERE user_id = 'u-bob'"))[0].n, 3, "nothing else");
});
