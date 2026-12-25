// idemclaim.js - 1.99apv: a keyed bot move and its stored answer in ONE transaction.
//
// index.js idemBegin claims a request's idempotency key, the route moves PAT, done() stores the answer for a repeat. Those were three
// steps: a process that died after the wallet row and before done() left a claim without an answer, so every repeat heard 409
// "in_progress" for good - Pepe could never learn whether a buy-in was taken (a charge that was, with nobody to give it back).
// /api/wager/charge and /payout now use commit(): the wallet row and the answer land together or not at all. So a claim marked here
// that still has no answer moved nothing: once it's older than a minute its process is gone and takeOver() lets a repeat run it.
// Two runners of one key can't both land - commit() stores the answer only on a claim that has none, and rolls its own move back
// otherwise. Claims of the other routes (no mark), and those made before this version, answer 409 as before.
"use strict";
const { runQuery, tx } = require("./dbUtils");

const MARK = "tx";                 // idempotency_keys.body of an open claim whose move commits together with its answer
const DEAD_S = 60;                 // a request doesn't take this long; a claim older than that lost its process

/** Take `key` over from a process that died before it moved anything. -> true: the caller holds the claim now. */
async function takeOver(key) {
  const r = await runQuery(`UPDATE idempotency_keys SET created_at = CURRENT_TIMESTAMP WHERE key = ? AND status IS NULL AND body = ?
                            AND created_at <= datetime('now', ?)`, [key, MARK, `-${DEAD_S} seconds`]);
  if (!r || r.changes !== 1) return false;
  console.log(`[idem] ${String(key).slice(0, 60)}: its first run never finished (nothing was moved) - running it again`);
  return true;
}

/** Run `move()` (-> {status, body}: a refusal is an answer too) and store what it answers, in one transaction. No key: just run it. */
async function commit(key, endpoint, move) {
  if (!key) return move();
  await require("./ledger").ensure();          // its one-time setup never runs inside a transaction (ledger.post does the same)
  return tx(async () => {
    const out = await move();
    await require("./huboutbox").idemDone(key, endpoint, out.status, out.body, { strict: true });
    return out;
  });
}

module.exports = { MARK, DEAD_S, takeOver, commit };
