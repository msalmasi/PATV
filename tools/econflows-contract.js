#!/usr/bin/env node
// tools/econflows-contract.js - the shared econ-flows classifier contract (econflows-rules.js exportContract), pure: no database.
//
//   node tools/econflows-contract.js             print it (the exact bytes of the fixture)
//   node tools/econflows-contract.js --write     write test/fixtures/econflows-contract.json (then copy it, byte for byte, to
//                                                camfrog-bot's data/econflows-contract.json and re-pin BOTH tests:
//                                                test/econflows-shared.test.js PIN and the bot's econcontract_test.py PIN)
//   node tools/econflows-contract.js --check     exit 1 when the committed fixture is not what the rules export now
//   node tools/econflows-contract.js --sha       the sha256 of what the rules export now
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const R = require(path.join(__dirname, "..", "econflows-rules"));

const FIXTURE = path.join(__dirname, "..", "test", "fixtures", "econflows-contract.json");
const text = R.contractJson();
const sha = crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const arg = process.argv[2] || "";
if (arg === "--write") {
  fs.writeFileSync(FIXTURE, text, "utf8");
  process.stdout.write(`wrote ${path.relative(process.cwd(), FIXTURE)} (${Buffer.byteLength(text)} bytes, sha256 ${sha})\n`);
} else if (arg === "--check") {
  const cur = fs.existsSync(FIXTURE) ? fs.readFileSync(FIXTURE, "utf8") : null;
  if (cur !== text) {
    process.stderr.write(`test/fixtures/econflows-contract.json is stale: node tools/econflows-contract.js --write (now ${sha})\n`);
    process.exit(1);
  }
  process.stdout.write(`up to date (sha256 ${sha})\n`);
} else if (arg === "--sha") {
  process.stdout.write(sha + "\n");
} else {
  process.stdout.write(text);
}
