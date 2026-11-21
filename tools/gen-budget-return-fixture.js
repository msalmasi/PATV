#!/usr/bin/env node
// tools/gen-budget-return-fixture.js - the shared fixture of the incentive week's hand-back (1.99apm): the site's REAL return export
// (policy/budgethandover.returnExport, what a rollback's step 1 hands Pepe) from a seeded throwaway database, written to
// test/fixtures/budget-return-contract.json. The bot keeps a byte-identical copy (ci/fixtures/) and applies return.text with his real
// absolute import: it must give `expect` (the current week, the closed weeks by id, the settled claims), twice the same, and refuse a
// changed byte.
//   node tools/gen-budget-return-fixture.js            # (re)write the fixture
//   node tools/gen-budget-return-fixture.js --check    # exit 1 when the fixture isn't what the code writes now
// It runs in a temp folder of its own (never the site's database): the seeds below are the whole input.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const repo = path.resolve(__dirname, "..");
const OUT = path.join(repo, "test", "fixtures", "budget-return-contract.json");
const HOUR = 4;
const AT = Date.UTC(2026, 11, 9, 15, 0, 0) / 1000;               // Wed 2026-12-09 15:00 UTC: week W2026-12-07, the flip's week W2026-11-30
const FLIP_KEY = "9f".repeat(32);
const GROUPS = ["welcome", "levelup", "achievements", "misc", "royalties", "roomgames", "turf", "season", "launchpad", "activity"];
const SEED = {
  flip: { key: FLIP_KEY, week: "W2026-11-30", at: Date.UTC(2026, 11, 1, 14, 8, 0) },
  weeks: [["W2026-11-23", 512000, 73142], ["W2026-11-30", 600000, 85714], ["W2026-12-07", 642187, 91741]],
  // [key, eid, grp, amount, status, ts (ms)] - the flipped import's absolute totals, the site's own spends, rows that never count
  spends: [
    ...GROUPS.map((g, i) => [`import:${FLIP_KEY.slice(0, 12)}:W2026-11-23:${g}`, "W2026-11-23", g, i * 1000, "paid", Date.UTC(2026, 11, 1, 14, 0, 0)]),
    ...GROUPS.map((g, i) => [`import:${FLIP_KEY.slice(0, 12)}:W2026-11-30:${g}`, "W2026-11-30", g, i * 2500, "paid", Date.UTC(2026, 11, 1, 14, 0, 0)]),
    ["beg:u1:aaaaaa", "W2026-11-30", "roomgames", 2000, "paid", Date.UTC(2026, 11, 2, 10, 0, 0)],
    ["act-D2026-12-03-ann", "W2026-11-30", "activity", 1500, "paid", Date.UTC(2026, 11, 3, 4, 10, 0)],
    ["beg:u2:bbbbbb", "W2026-12-07", "roomgames", 3000, "paid", Date.UTC(2026, 11, 8, 9, 0, 0)],
    ["sheist:9:u2:1", "W2026-12-07", null, 1000, "paid", Date.UTC(2026, 11, 8, 9, 5, 0)],          // a House payout: no group
    ["beg:u3:cccccc", "W2026-12-07", null, 99999, "refused", Date.UTC(2026, 11, 8, 9, 6, 0)],      // refused: never counted
    ["g:turf-tick:2026-12-08:aa11bb22", "W2026-12-07", "turf", 7000, "paid", Date.UTC(2026, 11, 8, 4, 30, 0)],
  ],
  // [claim_id, seq, eid, grp, amount, ts (ms), source]
  settled: [
    ["c-import-1", null, "W2026-11-23", null, 0, Date.UTC(2026, 10, 25, 12, 0, 0), "import"],       // Pepe's own (an uncounted marker): not handed back
    ["c-legacy-1", 1, "W2026-11-30", "achievements", 4000, Date.UTC(2026, 11, 1, 14, 9, 0), "legacy"],
    ["c-site-1", 2, "W2026-11-30", "levelup", 25000, Date.UTC(2026, 11, 4, 18, 0, 0), "site"],
    ["c-site-2", 3, "W2026-12-07", "welcome", 1500, Date.UTC(2026, 11, 8, 20, 0, 0), "site"],
    ["c-staff-1", 4, "W2026-12-07", null, 7000, Date.UTC(2026, 11, 9, 8, 0, 0), "site"],           // a staff grant: no group
  ],
};

async function build() {
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "budget-return-fixture-")));
  delete process.env.STAGING;
  const D = require(path.join(repo, "dbUtils"));
  const C = require(path.join(repo, "policy", "core"));
  const B = require(path.join(repo, "policy", "budget"));
  const BH = require(path.join(repo, "policy", "budgethandover"));
  await C.init();
  await B.init();
  await D.tx(async () => {
    for (const [eid, share, rpd] of SEED.weeks) await D.runQuery("INSERT INTO incentive_weeks (eid, opened_at, share, release_per_day, via) VALUES (?, ?, ?, ?, 'seed')", [eid, BH.weekStartOf(eid, HOUR), share, rpd]);
    for (const [key, eid, grp, amount, status, ts] of SEED.spends) {
      await D.runQuery("INSERT INTO incentive_spends (key, eid, grp, flow, amount, status, ts, result) VALUES (?, ?, ?, 'seed', ?, ?, ?, '{}')", [key, eid, grp, amount, status, ts]);
    }
    for (const [id, seq, eid, grp, amount, ts, source] of SEED.settled) {
      await D.runQuery("INSERT INTO incentive_settled (claim_id, seq, eid, grp, amount, ts, source) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, seq, eid, grp, amount, ts, source]);
    }
    await C.setMeta(`budget_flip:${FLIP_KEY}`, { at: SEED.flip.at, by: "fixture", via: "cli", week: SEED.flip.week });
  });
  const ex = await D.tx(() => BH.returnExport({ actor: "owner_cf", flipKey: FLIP_KEY, at: AT, hour: HOUR }));
  const ret = JSON.parse(ex.text);
  const fixture = {
    v: 1,
    generated_by: "tools/gen-budget-return-fixture.js (the site's policy/budgethandover.returnExport on the seeded database below)",
    seed: SEED, at: AT, hour: HOUR,
    return: { text: ex.text, sha: ex.sha, size: ex.size },
    expect: { week: ret.week, weeks: ret.weeks, settled: Object.fromEntries(ret.settled.map(([id, ts]) => [id, ts])) },
  };
  await new Promise((r) => D.db.close(() => r()));
  return JSON.stringify(fixture, null, 1) + "\n";
}

if (require.main === module) {
  build().then((text) => {
    if (process.argv.includes("--check")) {
      const have = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8").replace(/\r\n/g, "\n") : "";
      if (have !== text) { console.error(`${path.relative(repo, OUT)} differs from what the code writes now - run node tools/gen-budget-return-fixture.js`); process.exit(1); }
      console.log(`${path.relative(repo, OUT)}: identical (sha256 ${crypto.createHash("sha256").update(text).digest("hex")})`);
      process.exit(0);
    }
    fs.writeFileSync(OUT, text);
    console.log(`wrote ${path.relative(repo, OUT)} (sha256 ${crypto.createHash("sha256").update(text).digest("hex")})`);
    process.exit(0);
  }).catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { build, SEED, AT, HOUR, FLIP_KEY, OUT };
