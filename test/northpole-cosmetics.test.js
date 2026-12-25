// 1.99apv (the North Pole heist): the four finds of the one-day job - a name colour, an avatar decoration, a profile border
// and a profile banner. Found only (drop event "northpole"), never in the shop, no season; drawn from the same fields as
// every other item, readable on a dark and on a light ground, nothing in them moves.
//   node --test test/northpole-cosmetics.test.js      (uses a temp DB)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repo = path.resolve(__dirname, "..");
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "northpole-cosmetics-test-")));
const CAT = JSON.parse(fs.readFileSync(path.join(repo, "cosmetics.json"), "utf8"));
const CS = require(path.join(repo, "cosmeticstyle"));
const C = require(path.join(repo, "cosmetics"));
const byId = new Map(CAT.items.map((it) => [it.id, it]));
const view = fs.readFileSync(path.join(repo, "views", "cosmetics.ejs"), "utf8");
const IDS = ["nc_naughty_list", "ad_jingle_bells", "pb_gift_wrap", "bn_workshop_3am"];
// the fifth find, the legendary 🎅 Borrowed Hat, has its own test (northpole-finds.test.js)
const HAT = "gh_borrowed_hat";
const SET = CAT.items.filter((it) => (it.drop_events || []).includes("northpole") && it.id !== HAT);

const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test("the four finds: their names and kinds; found in the North Pole heist only, never for sale at any time", () => {
  assert.deepEqual(SET.map((it) => [it.id, it.kind, it.name]), [
    ["nc_naughty_list", "name_color", "Naughty List"], ["ad_jingle_bells", "avatar_decoration", "Jingle Bells"],
    ["pb_gift_wrap", "profile_border", "Gift Wrap"], ["bn_workshop_3am", "profile_banner", "Workshop at 3 AM"]]);
  const names = CAT.items.filter((it) => !IDS.includes(it.id)).map((it) => it.name.toLowerCase());
  for (const it of SET) {
    assert.deepEqual([it.source, it.drop_events, it.price], [["drop"], ["northpole"], 0], it.id);
    assert.ok(!it.season && !it.unlock && !it.perk && !it.bound, it.id + ": no season (the drop picker leaves seasonal items out), no other way to get it");
    // the weight its rarity has everywhere else
    assert.equal(it.drop_weight, CAT.items.find((x) => x.drop_weight && x.rarity === it.rarity && !IDS.includes(x.id)).drop_weight, it.id);
    for (const day of ["2026-12-01", "2026-12-25", "2026-12-26", "2027-12-25"]) assert.equal(C.onSale(it, Date.parse(day + "T12:00:00Z")), false, it.id + " on " + day);
    assert.ok(!names.includes(it.name.toLowerCase()), it.name + ": a name of its own");
    assert.match(it.desc, /North Pole heist/, it.id);
    assert.doesNotMatch(it.name + " " + it.desc, /money|cash|dollar|\$/i, it.id);
  }
});

test("only the event northpole drops them - and that event can drop each of the four", async () => {
  const rnd = Math.random;
  const pick = (event, share) => { const got = new Set(); for (let i = 0; i < 400; i++) { let n = 0; Math.random = () => (n++ ? (i + 0.5) / 400 : 0); const it = C.pickDrop(event, null, share); if (it) got.add(it.id); } return got; };
  try {
    assert.deepEqual([...pick("northpole", 0.5)].sort(), [...IDS, HAT].sort(), "the event's own half");
    for (const event of ["crack", "door", "store", "convoy", "arena", "bingo", "bounty", "bounty_post", "duel", "brawl", "lotto", "wheel", "wheel_jackpot", ""]) {
      const got = pick(event, 1);
      assert.ok(!IDS.some((id) => got.has(id)), event + " never drops one");
    }
  } finally { Math.random = rnd; }
  // the chance is Pepe's: his table is imported whole, and an older Pepe's has no such row
  const cfg = await C.dropConfig();
  assert.ok("crack" in cfg && "door" in cfg, "the table is there");
  assert.ok(!("northpole" in cfg));
});

test("they are drawn: a name colour that reads on dark and on light, a hard-edged wreath with a bell, wrapping paper, a workshop at night", () => {
  const nc = byId.get("nc_naughty_list"), ad = byId.get("ad_jingle_bells"), pb = byId.get("pb_gift_wrap"), bn = byId.get("bn_workshop_3am");
  for (const c of nc.style.gradient) for (const ground of ["#111312", "#ffffff"]) assert.ok(contrast(c, ground) >= 3, `${c} on ${ground}: ${contrast(c, ground).toFixed(2)}`);
  assert.match(C.render(nc).css, /linear-gradient/);
  assert.equal(ad.style.emoji, "🔔");
  assert.deepEqual(CS.lookOf(ad).deco.ring.colors, ["#1c7a4c", "#ffcf4d", "#e23b45"], "the hub's look: pine, gold, berry");
  assert.match(C.render(ad).conic, /^background: conic-gradient\(/);
  assert.match(C.render(pb).css, /border-image: repeating-linear-gradient\(135deg/);
  assert.deepEqual(CS.lookOf(pb).border.colors, ["#c8313a", "#ffd166", "#fff6e6", "#1c7a4c"]);
  assert.ok(CS.lookOf(bn).banner.colors.includes("#17132b"), "the dark workshop is the banner's base");
  // what sits in the round window stays in it: the window is 20 px wide around its middle, places are a % of the banner
  const win = bn.style.banner.find((g) => g.stops.some((s) => s[1] === "0 20px"));
  const inside = bn.style.banner.filter((g) => g !== win && g.fn === "radial" && Math.abs(g.at[0] - win.at[0]) < 5);
  assert.equal(inside.length, 5, "the moon and four flakes");
  for (const w of [280, 760, 1240]) for (const g of inside) {
    const d = Math.hypot((g.at[0] - win.at[0]) / 100 * w, (g.at[1] - win.at[1]) / 100 * 92);
    assert.ok(d <= 19, `${JSON.stringify(g.at)} at ${w} px: ${d.toFixed(1)} px from the window's middle`);
  }
  // calm for everyone: no spin, shift, pulse or hue on any of them
  for (const it of SET) for (const k of ["spin", "animate", "animated", "hue"]) assert.ok(!it.style[k], it.id + "." + k);
});

test("the shop page says where they come from; the other drops keep their words", () => {
  const src = view.slice(view.indexOf("const srcText = (it) => {"), view.indexOf("// What the item is and where it shows"));
  const srcText = new Function(src + "; return srcText;")();
  for (const it of SET) assert.equal(srcText(it), "North Pole find", it.id);
  assert.equal(srcText({ source: ["drop"], drop_events: ["bounty"] }), "Bounty drop");
  assert.equal(srcText({ source: ["drop"] }), "Game drop");
  const expr = view.match(/🎲<\/span> <%= (.*?) %> — or buy one on the market/)[1];
  const from = new Function("it", "return " + expr);
  for (const it of SET) assert.equal(from(it), "Found behind Santa's vault door in the one-day North Pole heist");
  assert.equal(from({ drop_events: ["bounty"] }), "Drops from completed bounties");
  assert.equal(from({}), "Drops from heists, the arena, bingo and bounties");
});
