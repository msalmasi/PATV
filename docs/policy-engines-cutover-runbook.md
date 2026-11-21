# Policy engines cutover runbook: Pepe → the site's scheduler (Phase 4)

The design is `docs/backend-migration-audit.md` §5.12 (policy ticks), §5.13 (room vaults, launchpad, E-4) and §6 Phase 4.
The code:
- **site** `policy/` - `engines.js` (the plans, ported from Python expression for expression), `gather.js` (the inputs from
  the site's tables + Pepe's pushed docs), `apply.js` (the live runs), `scheduler.js` (the clock, modes, shadow reports,
  cutover / rollback, routes), `core.js` (the store); the admin card `views/partials/econ-policy.ejs` + `public/js/admin-policy.js`;
  hooks in `supplyhistory.js` (the site's mints), `jackpotflows.js` (`policy:` House legs), `econstore.js` (the 413 fix).
- **bot** `pepe_policyclient.py` (the switch, effects, shadow reports, the handshake, `!econ engines`), `pepe_policyinputs.py`
  (the inputs object), gates in `pepe_treasury.py`, `pepe_monetary.py`, `pepe_burn.py`; `tools/gen_policy_vectors.py`.

## What moves, what doesn't

| Engine | Pepe's tick | On the site |
|---|---|---|
| **treasury** | `_tr_tick`: the Monday 04:00 UTC surplus waterfall (`_tr_run`) and the daily 04:00 release (`_tr_daily`) | `apply.runTreasuryEpoch` / `runTreasuryDaily`, one transaction each |
| **monetary** | `_mo_tick` (the day part): floor mint, issuance, the Monday guarantee, the ceiling release, the activity rewards | `apply.runMonetary` (mints journaled under the monthly caps; activity payouts one savepoint each) |
| **burn** | `_burn_tick` (the accrual step) | `apply.runBurn` (pool move kind `burn` + a `pat_burns` row) |

Three switches (`policy_client.json` in Pepe, `policy_engines` on the site). Treasury and monetary can move separately
(the site's monetary day reads the epoch / release journals from either side), but the recommendation is all three together.

**Not engines, and why** (the card lists them):
- **automint** - retired. Dead under the economy layers: `_automint_tick` returns at `_layers_no_mint("automint")` and prod has
  `econ_layers` on. Nothing to port.
- **the wheel cut** - already removed in 1.99pk (the House keeps 100% of wheel turnover).
- **the Casino-vault feed** (`_heist_vault_tick`) - a no-op under the live treasury: the feed is 0, the overflow runs in the daily
  release (moved), the Reserve top-up is off. The v1 path (treasury off) needs Pepe's House P&L ledger and stays his.
- **layers recovery** (`_layers_tick`) - subsumed: each site run is one transaction keyed by its period, so there is nothing
  half-done to finish. Pepe keeps it for his own Fed operations.

**Staying in Pepe** (Phase 4b / v2):
- the Fed's *event* operations - `!econ mint`, `!econ fund` (grants), `!econ fedloan`, flash liquidity, donation mints, the seed,
  restores. Their PAT already moves on the site's pools (Phase 1) and their protocol shares on the site's book (Phase 3); what
  stays is the journal and the validation. The site reads those records from Pepe's pushed `econ_layers` (the caps, the loans).
- the E-4 room payout recipe, activity → pad vaults, profile vaults (`pepe_recipe.py`, `pepe_padtopup.py`): they score Camfrog
  observations (anti-AFK chat, speech-verified mic, presence) and pay through convoys (room wars, pinned with the heists). Their
  money legs are already keyed site pool moves. Going live ~2026-10-31; revisit after.
- the launchpad's grant payments (`_lp_tick`: an admin approves on the site, Pepe pays from his setting) and the room vaults' claim
  settling (`_rv_settle_claim` feeds the E-4 inflow journal). Both are event paths; momentum and the review queue are already the site's.
- the incentive budget's week record (`econ_treasury.week`): Pepe's routed payouts count their spend in it at the moment they pay
  (the room games' pacing); the site's activity rewards add their spend through an effect.

## The rules

- **The switch.** Pepe runs an engine ONLY while its switch is explicitly off. On (or `"cutting"`, or an unreadable
  `policy_client.json`) he never runs it, even with the site down: the site runs the period when it is back.
- **One runner per period.** The site's done-key `policy_runs "<engine>:<period>"` is written in the run's transaction; the
  periods Pepe ran before the cutover are recorded as `handed`. Every leg uses the key Pepe's own leg uses (pools
  `"<tid>:out"` / `"<tid>:in"`, the stash move key, `"fedmint-<key>:in"`, the capital booking `"vaults:proto-wf-<epoch>-<vault>"`),
  so even if both sides ever ran one, the second is a no-op leg by leg.
- **One scheduler process.** `policy_lease "scheduler"` (90 s, renewed every 15 s pass). A second process or a restart waits it out.
- **Catch-up cap = 1.** After an outage only the current period runs (late, once). An earlier period that was never run is
  recorded `missed` and never run late - Pepe's `armed_at` rule, which never ran a past day either.
- **Modes.** `off` → `dry` (the site plans each period and records what would move: `policy_sims dry:*`) → `shadow` (the same, plus
  Pepe's report for every period he runs: the **engine diff** = the site's plan on Pepe's inputs vs his plan, must be empty; the
  **inputs diff** = the site's inputs vs his; the **total diff** = the site's plan on its own inputs vs his) → `live` (only through the
  handshake below). Admins switch off / dry / shadow on /admin/economy (audit-logged, `policy_audit` + `admin_audit`).
- **Pepe's books stay his record.** What the site does reaches Pepe as `policy_effects` (epoch / day records, Fed mints with
  `via: "site"`, Fed loan repayments → `_fl_apply_repay`, budget spends, bank-lent samples, cap notices → admin inbox, burns →
  `burns.json` + the announcement, run failures → admin inbox), applied in order, once each, then acked. The site never needs the
  ack to stay right: `gather.js` overlays its own effects on Pepe's pushed docs by content (a loan repayment whose mark isn't in
  `fed_loan_repaid`, a mint whose key isn't in `fed_mints`, ...).
- **Supply.** The waterfall and the release move PAT between pools, the House and stashes (checked `conserved` in each run); the
  monetary day changes the supply by exactly its mints; the burn lowers it by exactly the burn. `supply_history` gets the site's
  mints per day (`site_mints`, merged when read; Pepe leaves the site's records out of his map) and a row update after every live run.

## 0. When

- **After** the pools (Phase 1) and the capital cluster (Phase 3) are live on prod - the waterfall redeems the protocol's shares
  on the site's share book (the site refuses `capital_local`, Pepe refuses too).
- **After** the site fix for `/api/econ/docs/put` is on prod and Pepe's docs have flowed for a day (see §"PayloadTooLarge").
- Not within 20 minutes of 04:00 UTC (both sides refuse), not during a Monday epoch run.
- In a week with no change to the Monday epoch's settings, after at least one clean shadow Monday (engine diff and total diff empty).

## 1. Deploy (site first, then bot)

Site ≥ 1.99uo (`6ff3664`; contains 1.99ug `1529f05` and 1.99um `43f276a`), bot ≥ 1.99un (`a87ed52`; 1.99ug `b4f0d3d`, 1.99um `2d47996`).
Every mode defaults to `off`; with the site's modes off Pepe sends nothing new and runs everything as before.
After the site deploy, check that Pepe's econ docs land again: `sqlite3 /home/PATV/myapp.db "SELECT name, rev, updated FROM econ_docs"`
(`updated` moves within minutes) and that `grep -c PayloadTooLarge ~/.pm2/logs/index-error.log` stops growing.

## 2. Dry run (at least one 04:00 UTC tick)

Admin card (/admin/economy → ⏱️ Policy scheduler): engine `treasury`, mode `dry run`, Set; the same for `monetary` and `burn`.
After 04:00 UTC: the card shows each engine's last plan; `sqlite3 /home/PATV/myapp.db "SELECT key, site_plan FROM policy_sims WHERE mode='dry'"`.
Nothing moves (supply and every pool unchanged). **A prod write (mode rows): the user's go.**

## 3. Shadow (at least one Monday epoch)

Set the three engines to `shadow`. Pepe reads the mode within 20 s and from then on reports every period he runs (before his legs
move). Each report's diffs: the card's "Last diff" column, Pepe's log `[POLICY] shadow <engine> <period>: engine diff N, inputs
diff N, total diff N`, and `SELECT key, engine_diff, input_diff, total_diff FROM policy_sims WHERE mode='shadow' ORDER BY updated`.
Gate for the cutover: every engine diff empty; every total diff empty (input diffs that change no output are fine - e.g. a
journal one push behind). **A prod write: the user's go.**

## 4. Backups

```
TS=$(date -u +%Y%m%dT%H%M%SZ)
sqlite3 /home/PATV/myapp.db ".backup /home/PATV-backups/myapp-pre-policy-cutover-$TS.db"
```
Pepe (prod VM, PowerShell):
```
$ts = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ"); $d = "C:\PATV\backups\policy-cutover-$ts"; New-Item -ItemType Directory $d
Copy-Item C:\PATV\camfrog-bot\turf_data.json, C:\PATV\camfrog-bot\vaults.json, C:\PATV\camfrog-bot\burns.json $d
Copy-Item C:\PATV\camfrog-bot\policy_client.json $d -ErrorAction SilentlyContinue
```

## 5. Cutover

1. Dry run: `!econ engines export all` (or `{"action":"dryrun"}` in `C:\PATV\policy-cutover.request.json`, result in
   `C:\PATV\policy-cutover.result.json`). It lists what will be handed over (the periods Pepe ran, his `armed_at`) and anything
   that blocks it.
2. `!econ engines cutover all confirm` (or `{"action":"cutover","actor":"<who>"}`). Pepe switches the engines to `cutting` (= on:
   nothing runs here from this moment), then the site checks: the pools and the share book live, each engine in shadow; records
   the handed-over periods; sets the engines live with Pepe's `armed_at`. Pepe's switches go on and he pushes his config.
   A refusal turns the switches explicitly off again (Pepe runs them); no answer leaves them on - retry the same key.
3. Verify: `!econ engines status` = `SITE (site mode live)` for each; the card shows `LIVE on the site`;
   `SELECT key, state, via FROM policy_runs ORDER BY created` lists the `handed` periods.
**A prod write: the user's go.**

## 6. After the cutover

- The next 04:00 UTC: `SELECT key, state, error, result FROM policy_runs ORDER BY created DESC LIMIT 5` - `done`, `conserved: true`;
  Pepe's log shows the effects applied; `!econ monetary` / `!econ budget` / the admin card show the site's numbers.
- A failed run is rolled back (nothing moved), retried every 5 minutes, and the admins get an inbox notice.

## 7. Rollback (while the site answers)

`!econ engines rollback all confirm` (or `{"action":"rollback","actor":"<who>"}`). Refused while a run is mid-move. The site sets
the engines back to **shadow**, answers every period it ran and every effect Pepe hasn't applied; Pepe applies them (his journals
then hold the site's periods: his tick never re-runs them) and switches off. The same key again answers the stored result.

## 8. Detach (the site is gone for good)

`!econ engines detach all confirm`. Refused while the site answers and runs them. Pepe switches off and arms his ticks **from now**
(`econ_treasury.armed_at` / `econ_monetary.armed_at`): a period whose boundary passed while the site owned it may have run there,
so it never runs here; the next boundary does.

## 9. PayloadTooLarge (found while checking, fixed in 1.99ug)

The staging site's and prod's `PayloadTooLargeError` (prod: 925 in `index-error.log` on 2026-10-12, growing ~4 a minute) is Pepe's
econ docs push, `POST /api/econ/docs/put`: since the pools cutover Pepe pushes `econ_layers`, `econ_monetary`, `econ_treasury`,
`econ_launchpad`, `econ_rooms`, `vault_marks`, ... (prod: 116,426 bytes of JSON) through index.js's global 100 KB parser. Every
push answered 413; prod's `econ_doc_revs` is `{}` and the site's `econ_docs` still hold the 2026-10-12 cutover copy (so
`fed_journal` and `incentive_groups` on /admin/economy are stale too). Same class as the pools import 413: the route now parses its
own 32 MB body and is on index.js's skip list (`test/import-body-limit.test.js`). On staging the 413s stopped with the deploy and
all eight docs landed in one push. Phase 4's site inputs depend on these docs - this fix must reach prod first.

## 10. Staging rehearsal (2026-10-12)

Site 1.99ug `1529f05` (+ 1.99um `43f276a`, 1.99uo `6ff3664`) and PepeBeta (VM 111, bot 1.99ug `b4f0d3d`, then 1.99un `a87ed52`;
both passed probation; 1.99um `2d47996` was rolled back by an unrelated "Camfrog crashed" at start and redeployed as 1.99un), on
top of staging's live Phase 1 / Phase 3. Prod's `econ_layers`, `econ_treasury` and `econ_monetary` were copied **read-only** from
VM 110 (`scp` of `turf_data.json`, nothing written there) and loaded into PepeBeta with the staging-only inject (`load_prod_copy`;
staging's own kept in `C:\PATV\camfrog-bot\policy_staging_backup_1791843599.json`). Simulated ticks used the staging test clock
with **tagged period ids** (`W2026-10-12-r1`, `D2026-10-13-r2`, ...) so no real period was used up: the Monday at 2026-10-12 04:05
UTC, the Tuesday at 2026-10-13 04:05 (monetary 05:10, after the release window).

| Step | Result |
|---|---|
| vectors | 900 committed cases (300 epoch, 300 daily, 300 monetary + activity payouts) from the REAL Python: every plan equal; 6,000 more (seed 777) checked once: 0 differences; the inverse (Python's plan from an inputs object alone) round-trips all 900 |
| dry run (`r0`) | all three engines `dry`: the Monday epoch planned surplus **11,203,668** (House) → stakers 9,193 / Fed 5,597,237 / incentives 5,597,238 (13 legs); the release planned Fort Knox overflow **205,550**; the monetary days planned (Fed 92.7M in its 50M-150M band: no mint, no release; activity → pads on staging: allowance 0). Supply and pools unchanged |
| shadow (`r1`) - Pepe ran, the site compared | epoch W2026-10-12-r1 (Pepe moved 11,203,668: stakers 9,193, Fed 5,597,237, incentives 5,597,238), release D2026-10-12-r1 (FK overflow 205,550), monetary D2026-10-12-r1 (Monday guarantee **17,254,730**), release D2026-10-13-r1, monetary D2026-10-13-r1: **engine diff 0 and total diff 0 on all five**; inputs diff 0 on the treasury, on the monetary days only the journal one push behind and staging's participation rows (the staging DB is a prod copy, PepeBeta has his own rows) - neither changes a number (activity → pads) |
| cutover `pc4-rehearsal-1` | treasury, monetary, burn live; 11 periods handed over (`handed`), Pepe's `armed_at` kept |
| live (`r2`) - the site ran | epoch W2026-10-12-r2 (surplus 0: r1 had taken it), release D2026-10-12-r2 / D2026-10-13-r2, monetary D2026-10-12-r2 (guarantee **17,254,730** paid by the site, the leg `mo-D2026-10-12-r2-guarantee`) and D2026-10-13-r2; every run `conserved: true`. **Python on the site's own inputs (`--replay`): 5 / 5 plans equal** |
| live burn | PepeBeta's stagetest moved 250,000 Reserve → burn reserve; the site's accrual burned it within the slot (`S1`, `burn:S1-8f490542fe98`, kind `burn`); supply **1,303,320,798 → 1,303,070,798** (−250,000 exactly); Pepe applied the effect (burns.json) and announced "Burned 250,000 PAT … Total burned: 260,000 PAT" |
| rollback `pr4-rehearsal-1` | refused nothing; Pepe's journals hold every site period (epoch `W2026-10-12-r2`, days, monetary days, burn `S1`), his pushed docs back on the site; effects open 0; site → shadow |
| shadow after rollback (`r3`) | Pepe ran epoch / release / monetary: engine diff 0, total diff 0 (inputs: journal lag only) - the books agree after the way back |
| cutover again `pc4-rehearsal-2` | live; `r4` live ticks (3 runs) - **Python replay 3 / 3 equal**; then a 6,000,000 simulated House profit (stagetest, Reserve → House) and a live epoch `W2026-10-12-r5`: surplus **6,000,000** → stakers **10,699** (4 stashes: 231 / 4,521 / 913 / 5,034), Fed **2,994,650**, incentives **2,994,651**; **1,698,212.398…** protocol House shares redeemed on the capital book (`vaults:proto-wf-W2026-10-12-r5-house`); conserved; **Python replay: every number equal** (the stored plan carried a `shares_redeemed` annotation - fixed in 1.99uo, the record is a copy now) |
| rollback `pr4-rehearsal-2` | back to shadow. **Staging is left in SHADOW** (all three engines): PepeBeta runs every real period, the site compares - tonight's 04:00 UTC and the real Monday 2026-10-19 (the Phase 3 soak point) |

Staging state the rehearsal changed (sandbox PAT, all keyed moves): prod's three econ docs replaced staging's (backup above); the
waterfall moved the House surplus twice (r1 11,203,668 by Pepe, r5 6,000,000 by the site after a simulated 6M profit); the Monday
guarantee was paid twice (r1 by Pepe, r2 by the site, 17,254,730 each: a tagged period still reads the untagged epoch's
`incentives_after`, as Python does); 250,000 burned. To keep a real House surplus for the **Phase 3 soak** at 2026-10-19, a further
10,000,000 simulated House profit was moved Reserve → House (`st-houseprofit-1791845646`, supply unchanged): the site's preview of
W2026-10-19 shows surplus 10,000,000 (stakers 17,834, Fed 4,991,083, incentives 4,991,083). The supply moved only by the burn.

Also run before staging: `test/policy.test.js` (13: modes, lease, dry, shadow diffs, the handshake, a live epoch with the
protocol's shares redeemed and stakers paid, a leg Pepe already moved, the monetary day with a floor mint / activity rewards /
the Monday guarantee, the catch-up cap, a burn, rollback, the staging-only routes), `test/policy-vectors.test.js`, the whole site
suite (6 pre-existing failures: `@noble/curves` missing locally), `policy_client_test.py` (48 checks) and the bot's 150 harnesses.

## 11. What the prod cutover needs from the user

- **Now (independent of Phase 4):** a go to deploy site ≥ 1.99uo to prod - it carries the `/api/econ/docs/put` fix; prod's econ docs
  on the site have been stale since the 2026-10-12 pools cutover. Then bot ≥ 1.99un (no behaviour change while the site's modes are off).
- A go for each prod write: §2 (modes → dry), §3 (→ shadow), §5 (the cutover) - each from the admin card or the request file.
- The order with Phase 3: the treasury engine needs the capital cluster live on prod (the waterfall redeems on the site's book).
  Recommended: Phase 3 prod cutover first; Phase 4 dry from the day after the deploy, shadow from the next day through **two**
  Mondays (2026-10-19 = Phase 3's soak point - Pepe runs it, the site only compares - and 2026-10-26), then the cutover on
  **Tuesday 2026-10-27**, after 04:20 UTC, in a week with no epoch-setting change. If Phase 3 reaches prod later, shift by the same.
- The E-4 go-live (~2026-10-31) is independent (the recipe stays in Pepe; `ap_on` reaches the site in Pepe's config push), but
  don't flip it in the same hour as the cutover.
- Decisions: see the audit's Phase 4 open questions (the Fed's event operations - one writer for the mint caps; activity payouts
  to logins with no PATV account).

## 12. Known limits

- **(Fixed by P4-1, `docs/fed-events-cutover-runbook.md`: once the Fed events backend is live the site is the caps' only writer.)**
  **Until then the mint caps have two writers.** The site's floor / issuance mints and Pepe's
  admin / loan / flash / donation mints both journal Fed mints. Each checks the caps against the freshest merged view (Pepe's
  pushed `fed_mints` + the site's `policy_mints`), so a cap can only be overshot by two mints in the same seconds (`mintcap_total`
  is 100M on prod; the floor cap 30M is the site's alone after the cutover).
- **Activity rewards** are paid to the PATV account linked to each login (`capital/core.account`); a login with no account isn't
  paid (Pepe's `find_or_create_user` used to create one) and its share stays in the incentive budget. The participation rows are
  the site's `econ_participation` (Pepe's E-0 sync) - the shadow's inputs diff shows any lag at 04:00 UTC.
- Pepe's daily release first settled pending website grant claims (`_funding_tick`); the site's release reads the incentive budget
  as it stands (those claims are still Pepe's, every ~30 s).
- A shadow report is Pepe's state just before his legs; the site's own gather at the same moment can differ by a journal push
  (the inputs diff says so; Pepe pushes his config after every report).

## 13. Phase 6 / PO-1: the cut-off wait, the boundary handshake, clean periods, the pause

The economy-policy-to-site plan (2026-10-20, slice PO-1) hardened the scheduler before any engine goes live:

- **The Monday cut-off wait.** The epoch (live, dry and shadow alike) waits up to `TR_CUTOFF_WAIT` = 1 h past Monday's boundary for
  the capital cut-off that closes the week's PAT-days bucket (the share book's newest cut-off at or after the boundary) - Pepe's
  `_tr_cutoff_pending`. The Monday daily waits with it (it runs after the epoch). A book with no cut-offs never waits; with no
  cut-off within the hour the epoch runs on what there is. The log says `[policy] treasury W...: waiting for the Monday cut-off`
  once. (On 2026-10-19 the site's sim was at 04:00:08 and the cut-off at 04:00:11.) On staging the capital cut-off runs on the real
  clock, not the policy test clock: a test-clock Monday exercises the wait only when the book's last real cut-off is before it.
  **Past the hour (review fix):** while the site's OWN cut-off is overdue - capital live, vaults on, the capital clock at or past
  the book's `next_epoch`, i.e. the capital tick (same process) runs it at its next pass - the epoch keeps waiting, however long:
  after a site outage across Monday 04:00 the hour is long up when the site comes back, and settling first would pay the week
  without its last day (the I8 late-monday case). Log: `the site's capital cut-off is OVERDUE` once; after 15 minutes an ops alert
  + Pepe notice `... held - the capital cut-off is overdue`. If you get that alert, the capital tick isn't cutting
  (`[capital] epoch:` errors, the staking watch's I8): fix the cut-off; the epoch runs at the first pass after it. Nothing moves
  while it waits.
- **The boundary handshake (T9).** `POST /api/policy/bot/boundary {engine, period, now, guarantee}` (bot token): before Pepe moves a
  leg of an epoch, daily or monetary period he asks the site for its snapshot of that moment - inputs + plan in ONE `dbUtils.tx`,
  stored once in `policy_sims` (`site_boundary_inputs`, `site_boundary_plan`, `boundary_ts`), never overwritten (a second call
  answers `dup`). His report is then compared against it. Only while the engine is dry / shadow (`off` / `live` answer `skipped`).
  The snapshot also keeps the site's OWN decisions of that moment (`boundary_meta`: the monetary day's guarantee - the site's
  decision, the gate, the epoch state it saw, and Pepe's flag); the plan itself is computed on Pepe's flag.
- **Clean (D-15).** `policy_sims.ok = 1` only when the engine diff is empty, a boundary snapshot exists and nothing differs - in
  the PLAN (boundary plan vs Pepe's), in the INPUTS, or in the site's own DECISIONS (the guarantee flag) - outside the whitelist
  (`policy/scheduler.js WHITELIST`, each entry with a condition and a test in `test/policy-boundary.test.js`): the Monday daily's
  `release` and the `week.*` inputs of the Monday daily / monetary day while the site still holds LAST week's record - exactly
  last week's: a site record from the future or from 2+ weeks back blocks (post-move); 1.99afg: the Monday daily's `release` and
  the `week.share` / `week.release_per_day` inputs of the Monday daily / monetary day while the site already holds THIS week's
  record but not filled yet (both exactly null on the site, both set on Pepe's record of the same week - his push opened the
  week before his epoch's share landed, as on prod's D2026-10-19 / D2026-10-26), the week's `budgets` / `spent` still count;
  the Monday guarantee decision "site waits for the epoch / pepe true" (post-move: his epoch ran a moment earlier); the
  participation rows (`rows` / `days` / `skip`) only while no rule reads them (no activity reward paid, issuance not scaled by
  activity). Anything else - any other input, a decided guarantee mismatch, a site gather failure - keeps the period unclean.
  `policy_sims.whitelisted` / `blocking` = `{plan, inputs, decision}`. A report without a snapshot (a Pepe before PO-0c, a
  timed-out handshake) is never clean. Diffs list at most 400 entries (`truncated = 1` when there were more: never clean) -
  1.99afg: except the monetary day's participation while no rule reads it. Pepe's rows also hold active-minute-only rows
  (lines 0, mic 0) the site's gather drops, in his own order, and the E-0 sync lags his counters: compared by position, prod's
  monetary days 10-15..10-26 ran to 523-805 participation entries, so every one of them read truncated. Under that condition the
  participation is diffed apart and excused whole: the row can read `ok = 1` with `truncated = 1` (its list is cut, the admin
  page says so); every other input keeps its own 400 cap, and that cut still blocks. If a rule ever reads participation
  (activity rewards on, issuance scaled by activity) it is compared with the rest again, entry by entry.
  *Staging rehearsals (1.99afg):* the Monday's stale-week excuse is now EXACTLY last week's record (`prevEpochId`). A Monday
  whose site record is 2+ weeks older than the period's week (a test clock jumped 2+ weeks past the real week record, or a site
  that missed a whole week of Pepe's pushes) or that has no week record at all reads unclean (1.99aff excused it): push the
  week's `econ_treasury` doc first, or expect those Mondays' rows to be `ok = 0`.
- **Burn.** Pepe's daily `burn` report (`inputs.kind = "burn"`: the closed policy day `[04:00, 04:00)` UTC - `from`, `to`, `mode`,
  `burned`, `burns`) is planned by `engines.planBurn`; the scheduler records a day summary `<mode>:burn:D<date>` of every closed
  day, even at zero (from the pool history: the `burn` moves out of the burn reserve) - it is also that day's boundary snapshot.
  Only a day that has CLOSED by the pool history's clock (real time + 60 s - never the staging test clock): a boundary call or a
  report for an open day is refused and nothing is recorded. Days a pause or an outage skipped are summarized when the engine
  runs again (7 days back, never before the engine was armed). A paused burn engine summarizes nothing until it is resumed.
- **Pause (T3).** The owner's kill switch, Pepe not needed:
  ```
  cd /home/PATV && node tools/policy-backend.js --actor=<you> pause <treasury|monetary|burn|all> --note "why"
  cd /home/PATV && node tools/policy-backend.js --actor=<you> resume <treasury|monetary|burn|all>
  ```
  or /admin/economy → ⏱️ Policy scheduler → Pause an engine (a Pepe owner, password step-up). One transaction (the flag,
  `policy_audit`, `admin_audit` `policy.pause` / `policy.resume`), then every site admin gets an ops alert (inbox + Telegram).
  A paused engine runs nothing: a live one's due periods are recorded `missed` (`result.missed = "paused"`), nothing is handed
  back, the mode stays. A paused engine can't be cut over. **A prod write: the user's go.** Enforced at write time (review fix):
  every live run re-reads the switch inside its own transaction, so a pause pressed while an earlier run holds the write gate
  stops the rest of that pass; the "missed paused" record is written in a transaction that re-reads the flag (a resume is never
  undone). The shell refuses to run without `./myapp.db` (exit 2, nothing created - run it in `/home/PATV` or pass
  `--dir=/home/PATV`), and pause / resume refuse a database without the site's `users` and `policy_engines` tables.
- **Missed periods (D-18).** Only the current period runs after an outage or a resume, flagged `late` on its result and record
  (`{why: "site_down" | "paused", late_s, seen_at}`) with an admin notice; older ones stay `missed` (the card's "Missed periods").
  `late` is decided by when a scheduler FIRST SAW the period due (`policy_meta seen:<engine>:<period>`, any process): more than
  15 minutes past its boundary = the site was down at it. A cut-off / guarantee wait, a failed run's retry or a lease takeover
  doesn't change it. Every period an outage skipped is recorded `missed` (14 days / 4 weeks back, never before the engine was
  armed), and so is a period whose run was still failing when it ended (`result.missed = "failed"`); one Pepe notice per sweep.
  A missed MONDAY monetary day says the week's guarantee top-up rode on it and was not paid (`result.guarantee_unpaid`).
  An owner's "Run now" for an older period comes with the web-approval flow (PO-7), not here.
- `node tools/policy-backend.js preflight` FAILs while an engine is paused and WARNs on missed periods and on unclean shadow
  periods of the last 14 days.
- Every reader of Pepe's policy push (flags, the epoch hour, burn settings, his journals, the effective `econ_cfg`) reads it
  through `policy/source.js`; PO-2 / H1 switch that one module to the site's own config. `policy/core`'s reader is named
  `_pushForSource` (no `cfg()`): `test/policy.test.js` fails if any other file calls it.

## 14. Phase 6 / PO-2: the policy config store (mirror + dual read)

`policy/config.js` (the store), `policy/cfgspec.js` (the spec: Pepe's `pepe_econcfg` rules, ported - 112 keys: the 69 `econ_cfg`
keys, the economy sink rates, `burn_cfg`, the flags, PAT Routing, the system constants, the read-only v1 knobs) and
`policy/handover.js` (the hand-over). It ships in **MIRROR** mode: `policy_ownership.cfg = pepe`, Pepe is the writer.

- **The mirror.** Every push Pepe makes is normalised into `policy_cfg` (by `pepe`, via `mirror`): his policy config (`econ_cfg`,
  the economy `sink` rates (PO-2's bot change adds them to the push), consts, flags, burn_cfg, skip, tz), his capital config, PAT Routing
  (`/api/econ/settings/put`) and the funding sync's `monetary` block. A key several pushes carry is written from its best source
  (his stored value first, derived copies never) while that push is fresh (25 h); at start the stored copies are replayed. The
  `[policycfg]` log names mirror errors - a push is never refused because of the mirror.
- **The diff report** (/admin/economy → ⚙️ Policy settings → Mirror diff report; `node tools/policy-backend.js status`): keys
  Pepe never pushed (`missing`), keys he has that the site doesn't (`unknown`), values the site's checks would refuse
  (`invalid`, `whole`), two of his pushes disagreeing on a key for more than 10 minutes (`disagree`). The worst counts of each
  UTC day are kept (`cfg_mirror_days`). **H1 gate 1: empty 10-30..11-02.**
- **The dual read.** Each reader compares Pepe's value with the store's, logs every difference (`policy_cfg_dualread`: day,
  reader, key, Pepe's value, the site's, how often) with a per-day check count (`policy_cfg_dualcheck`), and keeps USING PEPE'S:
  `capital.cutoff` (the daily cut-off: ceiling, cushion, Auto cap, staker limit, House float, top-up, dividend),
  `capital.reserve` (the loan terms), `fed.cfgNow` (a Fed op's numbers incl. his per-op `econ_cfg` - T2), `funding.monetary`,
  `policy.source` (every engine reader). **H1 gate 2: no difference on the daily cut-offs 10-31..11-04 and the 11-02 epoch.**
- **After H1 (dormant now):** the readers use `policy_cfg` (`policy/source.js` answers `from: "site"`; `capital/core.cfg()`,
  funding's monetary block and econstore's PAT Routing overlay it); a Fed `mint` / `grant` / `loan_open` ignores the per-op
  `econ_cfg` and must carry `cfg_rev` = the store's rev (else HTTP 409 `E_CFG_REV` with the values - checked inside the op's
  transaction); `capital_ceil_log` gets a row per ceiling-key change; a missing key is never filled with a code default: the
  reader throws `E_CFG_MISSING` (the engine defers that period) and the admins get an ops alert. A release that adds a SPEC key
  ships a migration in `policy/config.js MIGRATIONS` (seeded once, `policy_cfg_seed` + the log via `migration`).
- **Edits (site-owned only):** /admin/economy → ⚙️ Policy settings (a Pepe owner: the class + the owner role on the linked
  login, the password step-up, CSRF, a note, the rev the page loaded - stale: 409 with the saved values) or Pepe's chat through
  `POST /api/policy/bot/cfg/set` (a Pepe owner by role on the site; never Telegram). A fraction key is a percent: chat must
  spell the `%`. Settings an engine reads are frozen from 03:40 UTC until that day's runs are done / handed / missed (423, the
  runs it waits for are named); everything is 423 while frozen for a hand-over or paused. Every save: one rev, a log row each,
  an `admin_audit` `policy.cfg` row.
- **Pepe's read:** `GET /api/policy/bot/cfg?have=<rev>` (header `x-bot-token`, or POST with the token) → `{rev, sha, owner,
  paused, spec_hash, cfg, log_tail}`, or `unchanged` at his rev (the card shows the rev he has).
- **The hand-over (H1, driven by Pepe - PO-3):** `POST /api/policy/bot/handover/freeze` (pepe → cutting: the mirror stops,
  edits 423) → `begin {feature, key = sha256 of the export, size, chunks}` → `chunk {key, idx, data = base64}` (its own 1 MB
  body limit: index.js skips the path) → `commit` (sha checked, every key present and valid, ONE transaction, the money tables
  counted before and after - zero rows or it rolls back, Pepe's change log with its original times and who, his ceiling log;
  a rerun answers `dup`) → `verify` (per-key equality, the digests, `supply_history` gap-free) → `cutover {feature, key}`
  (cutting → site, only if the store still equals that import) / `rollback` (site → pepe, refused while an engine is live or the
  budget is the site's; answers the site's values + its log since the flip for Pepe to write back). Every step names an actor
  with Pepe's owner role ON THE SITE.
- **Pause a feature:** `node tools/policy-backend.js --actor=<you> pause cfg --note "why"` (or `resume`; `features` = all four)
  or the card's "Pause a feature" (owner + step-up). One transaction, `admin_audit` `policy.feature_pause` / `_resume`, an ops
  alert. A paused cfg refuses every edit (423); the readers keep reading.
- `node tools/policy-backend.js preflight` FAILs on a missing key, a paused feature, a feature being handed back and on the H1
  evidence gates (14.1).
- The engines card's anchor is now `/admin/economy#engines`; `#policy` is ⚙️ Policy settings.

### 14.1 Review of PO-2 (before H1)

- **Committed reads only.** Outside a transaction the store is read in a transaction of its own on the chain (the 1.99adl
  `settledMoveStatus` rule): no reader - the cut-off, the engines, funding's monetary block, Pepe's pull - ever sees an open
  edit's / mirror's / import's rows, nor a rev its rollback takes back. Pepe's pull answers `unchanged` only when BOTH the rev
  and the sha he holds are current (`GET /api/policy/bot/cfg?have=<rev>&sha=<sha>`); a Fed `mint` / `grant` / `loan_open` must
  carry `cfg_rev` AND `cfg_sha` (409 `E_CFG_REV` otherwise - not recorded under the op key: Pepe re-previews and retries the
  same key; it is never a terminal refusal).
- **No auto-fallback.** While the site owns the config (or its owner isn't known yet - just after a start, or while it is being
  changed) an unreadable store fails every reader with `E_CFG_UNREADABLE` (503; the cut-off and the engines defer; an ops alert
  "Economy settings unreadable") - never Pepe's push, never the pre-H1 `pat_routes` table, never a guessed "pepe". Funding's
  monetary block keeps the site's last block (tagged `cfg_rev`) when a key is missing or the owner isn't known. While Pepe owns
  the config his push stays the readers' source exactly as before.
- **The run window** also waits for the site's own 04:00 capital cut-off whenever the vaults run on the site (the cut-off reads
  the staking keys), with the engines' flags off too; an OVERDUE cut-off freezes the engine-input keys at any hour
  (`capital:cutoff <day>` in the 423's waiting list).
- **H1 verify / cutover.** `verify.ok` is true only when the store equals the import AND the import equals what every reader
  uses: the values at the freeze (`changed_keys`; the freeze keeps them in `policy_meta.cfg_freeze`) and Pepe's pushes as each
  consumer reads them (`readers`: policy.source, capital, funding.monetary, econstore's routing table). The cutover re-checks
  the readers and is refused (409 `differs`, the keys listed) unless `force` names EXACTLY the keys that differ - the owner's
  explicit go, audited (`forced`). Normal path: Pepe pushes, then exports - nothing differs.
- **Rollback is two steps.** `rollback {feature, actor}` keeps the config on the site (its readers keep its values; every edit is
  423 `returning`; the card shows "Being handed back") and answers its values + rev + sha + log. Pepe writes them back and pushes;
  then `rollback {feature, actor, confirm_sha}` - refused (409 `push_behind`) until his policy push (and his capital push, if he
  sends one) arrived after step 1 and every reader's push value equals the store (or `force` names exactly the keys) - flips to
  Pepe, writes the routes handed back into econstore's table, re-applies funding's block. `rollback {..., cancel: true}` ends
  step 1 with the site still the owner.
- **Every hand-over step** names a Pepe owner and is a chat command: `via` telegram is 403, anything but chat 400; Pepe's
  `cfg/set` is always `via chat` (web / cli refused). The import's money guard also sums the balances (users, pools, stashes,
  escrow holds): a balance UPDATE writes no row. Each step's `admin_audit` row is written in the step's own transaction.
- **PAT Routing from the pools card** (site-owned) sends the rev the card loaded and a note (both required; a stale rev is 409).
- **Evidence.** The dual read's buffer is flushed right after the cut-off, after each scheduler pass and when the site starts to
  stop; a failed flush keeps its rows for the next one. `node tools/policy-backend.js preflight --since=2026-10-30` FAILs when a
  day in the window has no checked mirror record or a non-empty one, when a daily reader (capital.cutoff while capital is live,
  policy.source while an engine is on, funding.monetary while Pepe pushes) has no comparison that day, or on any dual-read
  difference (today included) - no evidence is never a PASS. Only the mirror's own change-log rows are pruned (20,000 kept).

### 14.2 PO-3: Pepe's thin client for the settings (bot `pepe_policycfg.py`; dormant until H1)

- **The switch** is Pepe's `policy_client.json` `features.cfg`: false (ships; nothing changes), "cutting" (frozen: he reads his
  own values, every edit refused), true (he reads the site's: `policy_cfg_cache.json`, the site's last answer). Only the owner's
  chat commands move it: `!econ policy freeze|unfreeze|export|cutover|rollback|detach cfg confirm` (owners by role; never from
  Telegram; refused from 03:40 UTC until that day's runs are done). `!econ policy status` = his half of the preflight.
- **The pull:** `POST /api/policy/bot/cfg {have, sha}` (the POST form of the GET - the token rides the body) every 60 s while the
  site owns / takes the settings (10 min otherwise) and right before each engine period's plan; the shadow report names the
  settings it was planned with (`cfg {rev, sha, src}` -> `policy_sims.pepe_cfg`).
- **H1, as Pepe drives it:** freeze (Pepe first, then the site) -> `export cfg confirm` PUSHES first (policy, PAT Routing,
  capital) and then writes `policy_export_cfg_<ts>.json` + sha256 and uploads it in 60 KB pieces -> verify -> `cutover cfg
  confirm [force k1,k2]`: Pepe flips only after he pulled the site's values. Money still in flight on his side (pools outbox /
  uncertain / inbox, policy outbox / dead letters, capital uncertain, Fed outbox, stash moves, corrections) blocks the cutover.
- **While the site owns them:** `!econ set` / `!econ sink` / `!econ layers|treasury|activitypads on|off` / `!burn mode|set` write
  through `cfg/set` (base_rev = a fresh pull's rev); Pepe's panel shows them read-only with a link to `#policy`; the site down ->
  "the website is unreachable - nothing changed" and his cached copy stays in use. Fed `mint` / `grant` / `loan_open` carry
  `cfg_rev` + `cfg_sha`; a 409 `E_CFG_REV` -> pull, re-preview (a grant that would now cross the Fed floor is refused), the same
  `op_key` again (at most twice) - never terminal.
- **Rollback / detach:** step 1 -> Pepe writes the values back (`_pcf_write_back`), keeps the site's log rows (`econ_cfg_log`,
  via `site:<via>`), pushes, confirms (a `push_behind` with `behind` is pushed again once; a reader difference is shown - `force`
  or `cancel`). Detach writes his cached copy back (refused while the site answers and owns them; `force` past a day old).
- **The contract** is pinned by `test/fixtures/policycfg-contract.json`, byte-identical with the bot's
  `ci/fixtures/policycfg-contract.json` (written by his real code, `tools/gen_policycfg_contract.py`; sha256 pinned in
  `test/policycfg-contract.test.js` and the bot's `policycfg_contract_test.py`): his three pushes mirror to every key with an
  empty diff report; his routing catalog gives checkRoutes the same answer as his `_clean_routes` for every flow x destination
  (a room-vault share needs `rv` or a v2 room flow - `room` alone is not enough; an older catalog without `room_flow` keeps the
  old reading); his export imports with verify ok and cuts over without force; his write-back pushes confirm a rollback without
  force.

### 14.3 Review of PO-3 (2026-10-21, before H1)

What changed in Pepe's half, and what the H1 owner needs to know:

- **The freeze pushes first.** `freeze cfg confirm` sets Pepe "cutting", sends his policy, PAT Routing, capital and funding
  pushes, and only then asks the site to freeze. The site's freeze snapshot (`cfg_freeze`) is what its store holds at that
  moment, so a change made in the last 5 minutes (before the periodic push) is in it. If a push fails, nothing is frozen and
  Pepe writes as before. Two kinds of difference at the export or cutover:
  - a key that differs from the **freeze snapshot** (`changed_keys`) can't be cleared by pushing, because pushes don't write the
    store while it is frozen. Run `unfreeze`, then `freeze` and `export` again, or cut over naming exactly those keys (`force`);
  - a key only the **readers** differ on is cleared by a push and a new export.
- **Each export is its own.** Every export gets a later `at` than the last one, so it has its own sha (the key). A re-export in the
  same second no longer gets the first import's verify back.
- **A refused freeze changes nothing.** The site's own 403 refusals carry a `code` (`owner_only`: a Pepe owner by ACL who isn't
  on the site's pinned owner list; `telegram`). Pepe now reads these as the site's answer, not as "no answer":
  - a refused freeze puts Pepe back as he was;
  - `!econ set` passes the refusal on, instead of saying "the website is unreachable".
  The token check's 403 (no `code`), a 404 (an older site without these routes) and a 429 mean the site never ran the call: the
  freeze is undone. An `unfreeze` that gets no answer, or is refused, asks the site's state. If the site isn't frozen (it says
  Pepe owns the settings, or it has no policy routes), Pepe writes again.
- **One live switch each.** The site keeps the treasury and the activity -> pads switches as one live switch each:
  - `tr_live` = Pepe's treasury switch AND the layers;
  - `ap_on` = his activity switch AND the room payouts recipe.
  While one of Pepe's own switches is on but not live, `freeze`, `export` and `cutover` are refused (`!econ policy status` shows
  "hand-over blocked"). Otherwise the hand-over would quietly turn that switch off on Pepe while verify said every value was
  equal. Settle it first: `!econ treasury off` or `!econ layers on`; `!econ activitypads off` or turn the room payouts on.
- **The treasury switch turned on on the site arms Pepe's scheduler from that moment.** This covers a web edit, the CLI or the
  chat write-through, which Pepe learns of by the pull. Between H1 and H2a Pepe still runs the engines, and this is what his own
  `!econ treasury on` does: the first run is the next boundary, never this week's epoch late or today's release at once. The
  flag log records the site's actor (`via site`).
- **After a detach, when the site comes back still owning the settings:**
  - the CONFLICT log says DETACHED;
  - Pepe stays the writer. A freeze refused `site_owned` no longer leaves him frozen;
  - his Fed ops that need the settings are refused (E_CFG_REV, never recorded, the key free) and are never re-sent under the
    site's rev.
  The way out is **`!econ policy cutover cfg confirm`, which re-attaches Pepe.** Nothing is imported: he pulls the site's values
  and reads them again. Every value of his that differs (changed here since the detach, or on the site meanwhile) is named, and
  `force` must name exactly those keys; his values are dropped. Money in flight blocks it, as it blocks a cutover. To give the
  settings back to Pepe instead: re-attach, then `rollback cfg confirm`, and re-apply anything changed while he was detached.
- **An unreadable `policy_client.json`.** PO-0c's rule still counts every switch as on, but for the settings the site's last
  answer decides:
  - the site said it owns them: Pepe reads the site's values, as before;
  - otherwise (mirror mode): Pepe reads his **own** values and refuses every edit until a human fixes the file. Before, he read
    the site's cached mirror (up to 10 minutes old) and sent every `!econ set` to a site that refuses it in mirror mode.
  `!econ policy status` says UNREADABLE, and every hand-over step is refused until the file is fixed.
- **Rollback.** Pepe's pushes now include the funding sync (its `monetary` block: the Fed band, donations, the grant cap, the
  House floor, flash). The confirm's reader check no longer fails with `differs` when a monetary key was edited on the site in
  the ~90 s before the rollback. The values are written back before Pepe's switch moves, so no reader passes through his old
  values.
- **Pepe's panel while the site owns the settings:**
  - the Sink rates card shows each economy row's value in force (the site's), read-only, with a link to `/admin/economy#policy`;
  - the PAT Routing card shows the site's routes, read-only;
  - a game row (rakes, prices, faucets) still saves. A save that echoes the economy rows is ignored for them (Pepe's own
    override is kept); a changed economy row is refused whole.

### 14.4 PO-3 follow-up (2026-10-21, after the staging review of 1.99adv)

- **Armed before the readers see it.** When a pull brings a copy that turns Pepe's treasury switch on, his treasury scheduler is
  armed *before* the copy becomes the cache and his readers' view. The same holds when the switch itself moves (a cutover or a
  re-attach). Before, a treasury tick on the GTF loop (another thread) could land in the ~1 ms window between the two, read the
  switch on with the old `armed_at`, and run this week's epoch late and today's release at once. If the readers end up seeing
  something else than expected, the arming follows what they see.
- **An unreadable `policy_client.json`, the site's answer changing.** The settings follow the site's last answer (14.3); the pull
  now rebuilds the readers' view when that answer moves who owns them, not only when the values change.
- **The re-attach refuses a switch that is on but not live**, as the freeze, export and cutover do: with the site's `tr_live` and
  layers both off there is no difference to name, so the re-attach would quietly turn Pepe's treasury switch off. Settle it
  first (`!econ treasury off` or `!econ layers on`; `!econ activitypads off` or the room payouts on). A Pepe left frozen by the
  old freeze goes back to writing his own settings so it can be settled, then re-attaches.
- **Pepe's panel, unreadable file.** Its refusal says the file is unreadable (as chat does), no longer "frozen for their
  hand-over" - no hand-over is running then.
- **Pepe's links** to `/admin/economy#policy` use the public site (`staging.publicaccess.tv` on staging), never the staging
  router's backend address.
- **The Phase 4b switches on /admin/economy.** Room vaults, room payouts (the recipe), profile vaults, convoys, verified
  watch-minutes, mic challenges and the pad launchpad stay Pepe's (D-1: never handed over, never in the H1 export or the config
  store). Pepe's policy push now carries them (`phase4b`: `{setting: {on, live}}`) and the Policy settings card shows them
  read-only: owner Pepe, changed by a Pepe admin or owner with the chat command in each row (`!econ roomvaults on|off`, ...) or
  on Pepe's admin panel. A push from an older Pepe has no block: the card says so and shows nothing as on or off.
- **`pools_client.json` unreadable is never overwritten.** Pepe treats the pools as on (unknown) in memory, as before, but no
  longer saves that stand-in over the file (a transient Windows sharing violation at start left the pools switch on for good).
  A readable file that carries an old `unreadable` marker (saved by an older Pepe) is read with the marker dropped and a log
  line naming its switch - check it with `!econ pools backend status` (not `!pools`, which lists the escrow betting pools).
- **Test hygiene.** Every bot harness writes only into temp folders; `ci/harness_main.py` fails a harness that writes a JSON
  file into the bot's own folder (`test_hygiene_test.py`).

### 14.5 Review of the PO-3 follow-up (2026-10-21)

- **One reader of Pepe's push (T14).** The Phase 4b card on `/admin/economy` reads Pepe's push through `policy/source.js`
  (`phase4b()`), like every other reader. The guard in `test/policy.test.js` now also fails on a `meta("cfg")` call made on a
  binding of `policy/core` (any name, destructured, or chained on the `require`). `capital/core` and `gangs` have their own
  `cfg` rows and are not caught.
- **The treasury is armed when it goes live, not only when its switch turns on.** It runs only while its switch *and* the
  layers are on. Pepe now arms the scheduler whenever that pair goes from not live to live, before any reader sees it:
  - on the site, after H1: an edit of `layers` while `tr_live` is already on;
  - on Pepe: `!econ layers on` while the treasury switch is on, and the panel's save of `econ_layers` / `econ_treasury`
    (an echo save moves nothing; the file Pepe loads at start never arms).
  Before, the treasury went live with an old `armed_at`, and the next tick ran this week's epoch late and today's release at once.
  When it stops being live, the flag log gets a row `live: false` that names who moved it.
- **The staging inject (`policy-inject.json {"action": "econ"}`) is narrower.**
  - It runs only `!econ policy ...`. Every other `!econ` command is refused and nothing runs.
  - It checks roles as a typed line does: `!econ` is an owner power, so an admin or staff login is refused.
  - It runs one at a time, on Pepe's policy worker. Write the next inject only after `policy-inject.result.json` says
    `final: true` for ITS args. One written earlier is not refused in the usual case: the heartbeat reads it while the first
    one's hand-over step is running, it is queued behind that step, and it runs after the first one's final (serialized). Its
    own result follows and overwrites the first one's final within milliseconds, so a script that polls slowly can miss that
    final. Only one read while the first command is still being handled (before its steps are queued) is refused; nothing runs
    for it, and the first one's final result lists it under `refused_while_running`. A script that expects a refusal and sends
    the same step again would run that step twice.
  - Pepe's answers are collected only while that command and the items it queued are running. Another command's answer is
    posted to the room as usual.
  - Each hand-over step it runs sends `note: "rehearsal-inject (policy-inject.json): !econ policy ..."`. The site keeps that
    note on the ownership record (via stays `chat`), and Pepe's switch log names it too. A typed step sends no note.
- **The pools command.** The status of the protocol pools is `!econ pools backend status` (14.4's line, and Pepe's own log
  and hints, said `!pools`, which lists the escrow betting pools).

### 14.6 Loose ends of the 1.99adw staging rehearsal (2026-10-21)

- **The participation skip list no longer depends on which account Pepe runs as.** Pepe's policy push carries `skip`, the
  logins left out of participation. The site's mirror stores it, its engines read it and the H1 export carries it. Pepe used to
  add his own login, read from his username, which says `pepefrog` until the room's join packet names the real account. So
  every PepeBeta restart pushed a list with `pepefrog`, then about 5 minutes later one with `pepebeta`. On staging that made
  mirror revs 4/5, 6/7, 8/9 and 14/15 (`by pepe via mirror`), and the 1.99adw restart left a `policy.source` dual-read
  difference that failed the staging preflight's "dual read clean" for 2026-10-21.
  - Now the list is the room's pseudo-senders, BOTH of Pepe's accounts (`pepefrog`, `pepebeta`) and the room bots (Pepe's
    `room_bots` setting plus the ignored bots). It is the same on prod and staging, before and after the join packet, from
    his first push on. Pepe's own activity day and his shadow reports' inputs read the same list
    (`pepe_policyinputs.econ_skip`).
  - Prod never flipped: its login is `pepefrog`, the same as the fallback (read-only check on 2026-10-21: prod's stored push
    lists `pepefrog` only, and prod has no `policy_cfg_log` yet). At the 10-27 promote, the new bot's first push adds
    `pepebeta` to prod's list. That is ONE expected mirror row on `skip` (`by pepe via mirror`) on 10-27, and at most one
    `policy.source` dual-read difference that day. Both fall before the H1 evidence days (gate 1 from 10-30, gate 2 from 10-31).
    After it there must be no further `skip` rows on a restart. Staging gets the same single row when 1.99adx deploys.
  - A login that is neither of Pepe's accounts (a test account) is never added automatically, because that would make the list
    depend on the login again. Pepe logs once that it belongs in `room_bots`.
- **Who moved the treasury.** The flag log's `by` (at most 40 characters) cuts the site actor, never its ` via <via>` suffix.
  Staging logged `... (stgcfownb4a79d08) via `, which lost the `web`.
- **`capital_client.json` unreadable is never overwritten**, as 14.4 does for `pools_client.json`. Pepe counts the capital
  cluster as on (unknown) in memory, never saves that stand-in over the file, and drops an old `unreadable` marker that an
  older Pepe saved into a readable file, logging its switch. While the file is unreadable, `!capital backend cutover`,
  `rollback` and `detach` are refused, because their result would live only in memory and the switch would read ON again at
  the next start. `!capital backend status` says UNREADABLE. Fix the file and restart Pepe.
- **Tests for the reverify gaps.** The panel's save arms the treasury before the switches are visible, now tested from an old
  `armed_at` (mutant N1 is killed). The Phase 4b card's `at` must be the push's own time in ms, not the read's clock and not
  seconds (S2 and S4 are killed).
- **The shared contract fixture** `policycfg-contract.json` is regenerated (its pushes, rollback and export carry the new
  `skip`) and re-pinned in both repos.

### 14.7 PO-4: the derived state, the weekly audit and digest, the readers on `policy_runs` (shadow; 1.99aju)

PO-4 moves no PAT and changes no live decision. It derives what Pepe still pushes, compares it with his push once a day, audits
his settled week the way he does, and gets the staking readers ready to read the site's own records after H2a. Nothing reads a
derived value for a decision until H2a: the loans desk's `cfgAge() > 7200` refusals (capital/reserve.js) and the vaults' two
(capital/vaults.js) stay as they are.

**What is compared, and when (the derived dual read, policy/scheduler.js `derivedPass`).**
- Pepe's copy: his capital push as stored (`capital_meta` `cfg`): `targets` (bank / house / mm), `fl_room`, `flash.room`,
  `credit` (both sides through credit.js `cleanWeights`) and `flows`. While the funding sync is at most 10 minutes old, its
  `monetary.fedloan_room` and `week_start` too; otherwise the row says `funding: "stale - not compared"`.
- The site's copy: policy/derived.js `derive(gather(push.at))`, from the site's own tables at Pepe's push instant. The settings
  come from `policy_cfg` (site-owned since H1), the two v1 keys from the config snapshot, and only the loan terms
  (`rloan_base`, `rloan_per_level`) from capital/core `cfg`. The capital book gives the Bank's cash and NAV and the Market maker's
  seeds. The bank-lent samples are the `econ_treasury` doc plus the site's `bank_lent` effects. The loans come from the Fed's own
  journal (`fed_records`). `since` is the book's newest cut-off. It never reads a target, `fl_room`, `credit` or `flows` from a
  push.
- When: once a day per policy day `D<date>`, from 04:30 UTC and after that day's capital cut-off, on a push not used before,
  received after that moment and at most 600 s old. Pepe pushes every 300 s, so the first attempt normally lands by about 04:35.
- A tagged tick (`/api/policy/admin/tick` with `tag`) writes `D<date>-<tag>` and skips the cut-off condition, because the capital
  cut-off runs on the real clock. With a test clock set, an untagged pass writes nothing.

**The flows whitelist** (the one new `WHITELIST` entry: plan / derived / derived / `flows`). Pepe's `flows` comes from his own vault
flow ledger. That ledger holds only the moves he makes himself, tagged with flow names or his caller's frame name, and is mostly
`{}`. The site rebuilds it best-effort (`siteLedger`), and the rebuild is NOT close: on prod `lotto_pot` has no `bot:` rows (the
lotto source maps nothing), and the `jackpot-adjust` rows are every House adjust Pepe makes (blackjack payouts, lotto fees, ...),
most of which his `_vault_log` never logs. So expect a whitelisted `flows…` entry on most days' rows. That is fine: the cut-off
only copies flows into the epoch record for /staking, and no PAT path reads it. `test/policy-derived.test.js: flows is display-only` proves this two ways: a source scan, and two cut-offs whose
flows differ writing the same PAT rows. So a flows difference is excused, and every other difference blocks.

**When a row is final** (policy_sims `shadow:derived:<D>`, mode `shadow`, engine `derived`, the shadow-report shape: site_inputs
{asof, push_at, fp, the inputs summary, funding, attempts}, site_plan, pepe_plan, total_diff, whitelisted / blocking {plan},
truncated, ok; boundary_ts = the push's time).
- A clean attempt is final with `ok = 1`.
- The same blocking list AND the same site fingerprint (sha256 of the site's values + inputs) twice in a row is final with
  `ok = 0` and `final: "stable difference"`.
- Any other unclean attempt is retried on the next fresh push, at most 24 a day. A gather error (e.g. `E_CFG_MISSING`) is an
  unclean attempt with no fingerprint, so it is never "stable".
- An unclean attempt whose fingerprint differs from the final clean one is noted `state moved between push and read`.
- At the day's end the next day's first pass closes it: `ok = 0` with `final: "no clean attempt by the day's end"`, or
  `"no fresh capital push"` when nothing was compared all day. It also closes any older untagged day an outage across more than
  one day boundary left open. A tagged rehearsal row (`D…-<tag>`) is never closed this way.
- A final row is never rewritten. `capital_meta` `derived` keeps the last attempt's values for display.

**The weekly audit and digest (policy/digest.js, table `policy_epoch_audit`).**
- SHADOW (now, `via = shadow`): from 10 minutes after Pepe's push says the week is done (`wf_settled`), the site rebuilds his
  record from its own rows:
  - his plan and inputs: policy_sims `shadow:treasury:<eid>`;
  - the legs that landed: stash / pool moves `<tid>:in`, House `vl:<tid>:in`;
  - the refused stash legs: a `refused` stash move plus its `<tid>:back`;
  - the notices: inbox / inbox_pending `wf:<eid>:s<id>`;
  - the track: engines.trackOf on his inputs.

  It then renders the audit notice and digest Pepe would send and compares them with his own rows, `wf-audit:<eid>` and
  `wf-digest:<eid>`. The audit matches when the title is exact and the problems are equal as a multiset, with a cut last item
  compared as a prefix. The digest matches when the text is exact after his trailing replay-audit line is split off. The row is
  final once both of his rows are seen, or 2 hours after his done (a row still missing means he sent none). Every pass that runs
  PO-4 also finishes any other shadow audit still pending (an outage past its week, a tagged rehearsal), on the real clock. It
  sends nothing.
- Reading a mismatch: the site counts a stash as notified only when its `wf:<eid>:s<id>` row landed in inbox / inbox_pending,
  while Pepe counts it as soon as he called notify_user. A payout-notice push that was lost, or landed more than 2 hours late,
  gives "N paid stash(es) got no payout notice" on the site's side only, so audit_match = 0. Check
  `SELECT ref FROM inbox WHERE ref LIKE 'wf:<eid>:s%'` (and inbox_pending) against the paid stashes before calling it a real
  difference.
  Pepe's P3.1 sums (`conserved`, `pools_before/after`) are not pushed, so they are `na`. They are info only and not in his notice.
- LIVE (dormant until the treasury engine runs here; the first one is Mon 11-23): after `runTreasuryEpoch` commits, the audit
  notice (problems only) and the digest (when `track.pool > 0`) go to every Pepe-owner account's inbox. They carry Pepe's title
  and text, link /admin/economy, and refs `wf-audit:<eid>` / `wf-digest:<eid>`, plus `opsalerts` source `staking-digest`. Each
  is recorded as sent in `audit_sent_at` / `digest_sent_at` only after it went out, so a crash mid-send is resent by the retry
  (harmless: the inbox keeps one row per account and ref, and opsalerts files it under the same ref). The scheduler retries a
  site-run week without them for 7 days. The epoch's result also carries `p31 {before, after}`: the P3.1 base read before and
  after the legs, equal when conserved, and `null` on a side whose read failed (logged; a monitoring read never aborts the
  settlement). The replay-audit line stays Pepe's until PO-8 (the site's digest has none).

**Readers on `policy_runs`** (capital/vaults.js `wfView` / `publicRecord`). While the treasury engine isn't live, every reader gets
Pepe's push object unchanged: lateMonday, publish (/staking's list, staking_state), lastSettled / patDaysNow, and capital/watch
weekly / trackCap / adminData. Once it is live they get the treasury's weekly rows of `policy_runs` instead:
- a site-run row is rendered in Pepe's `_tr_public_records` shape;
- a handed row is the push row that the cutover now keeps (`result.public`, `done_s`);
- a tagged run is dropped from the list but counted by lastSettled.

This works with no capital push at all. `wfView` never throws: the capital cut-off awaits it inside its one transaction that moves PAT,
so an error there (the policy tables unreadable) gives the readers Pepe's push instead, logged at most every 10 minutes. It
reads only the 16 newest weekly periods and the 8 newest plain ones, which is all the readers keep.

**The H2a gate-5 reading (Mon 11-09, or 11-16).**
- `node tools/policy-backend.js preflight` should show these two lines PASS:
  - "derived dual read clean since <day>", with "N days in a row, Mondays: ..." including the Monday;
  - "shadow audit = Pepe's (W2026-11-09)".
- `sqlite3 -readonly myapp.db "SELECT key, ok, blocking FROM policy_sims WHERE engine='derived' ORDER BY period"`
- `sqlite3 -readonly myapp.db "SELECT eid, via, audit_match, digest_match FROM policy_epoch_audit"`

"Recorded every day" must PASS from the first row (it starts at the first derived row, or at `--since` when that is later). The
engines' "shadow periods clean" line counts only treasury, monetary and burn.

**Staging: a test-clock Monday** (the first real Monday comes after the prod deadline). The site runs PO-4 and PepeBeta is
unchanged.
1. Clear the clock: `POST /api/policy/admin/test-clock {at: null}`. The next real 04:00Z, then 04:35Z and one capital push, gives
   `shadow:derived:D<date>` with ok = 1.
2. Rehearsal tag `p4a`:
   1. `POST /api/policy/admin/test-clock {at: <Mon 2026-11-09 04:06Z>}`.
   2. PepeBeta: `C:\PATV\policy-inject.json` `{"action": "run", "engine": "epoch", "at": <Mon 04:05Z>, "tag": "p4a"}`, then wait
      for `policy-inject.result.json` ok. That runs the real legs, the boundary handshake, his report, notices, audit and digest.
   3. `POST /api/policy/admin/tick {at: <Mon 04:31Z>, tag: "p4a"}`.
   4. After 10 minutes or more (his next capital push and his notices), tick again.
   5. Expect `shadow:derived:D2026-11-09-p4a` ok = 1, and `policy_epoch_audit` `W2026-11-09-p4a` via shadow, state `pending`,
      digest_match = 1, audit_match NULL. Neither side has a problem: his plan's `ts` is the simulated Monday while his `done` is
      the real (earlier) time, so "legs took" is negative on both sides and he sends no `wf-audit` row. With no audit row from
      him, the audit is only final 2 hours (real) after his done.
3. Clear the clock again: `POST /api/policy/admin/test-clock {at: null}`.
4. At least 2 hours (real) after his done (`record.done` in `policy-inject.result.json`), the next untagged pass finishes the
   pending audit on the real clock (or tick once more: `POST /api/policy/admin/tick {at: <Mon 04:31Z>, tag: "p4a", engines: []}`,
   which runs PO-4 only). Expect `W2026-11-09-p4a` state `final`, audit_match = 1 and digest_match = 1.

## 15. H2a rehearsal (forced legs) - `tools/policy-rehearse.js` (1.99aom)

The plan's last H2a gate is a staging rehearsal on a fresh copy of prod that **forces the legs prod never had**: a floor mint
(including the monthly floor-mint cap binding - prod's November cap was nearly used by 11-17), the Monday guarantee top-up, a
Fed ceiling release, a burn and a Fort Knox overflow; then pause / resume with staging Pepe stopped, rollback and re-cutover.
It does not certify a handover by itself: every other H2a gate (D-15 on prod's real days included) still holds. PAT amounts
below are points. Live with the owner; never 03:30-04:30 UTC.

### 15.1 The tool

`node tools/policy-rehearse.js <command> --db=<staging copy>/myapp.db [...]`, in the staging checkout, with `PATV_ENV=staging`
and `STAGING=1` set **on the command itself** (`PATV_ENV=staging STAGING=1 node tools/policy-rehearse.js ...`, never `export`ed
into the shell: the same SSH session may run prod's H2a commands later). It refuses without both.

| Command | Options | What it does |
|---|---|---|
| `status` | `--at` [`--leg`] | read only: engines (mode, paused, armed), owners, a test clock on the database (WARN), Pepe's push age, the system pools, the copy's Telegram reach (prod members' `telegram_links` / unsent `telegram_outbox` rows: WARN), every setup still open (`open setup rehearse:<tag>:<leg> ...` with its undo command; WARN, and a FAIL with exit 3 from 02:30 to 04:30 UTC: the real 04:00 run would act on a forced state), the settings the legs read, and per leg what the setup would move and plan at `--at` (reachable / refused and why) |
| `setup` | `--leg --tag --at` [`--margin`] [`--allow-notices`] | forces the leg's state: ONE keyed pool move between system pools (`pool_moves` `rehearse:<tag>:<leg>`, flow `policy_rehearsal`, via `staging`, net 0) + its receipt (`policy_meta` `rehearse:<tag>:<leg>`: before / after balances, the legs, the plan it reaches), in ONE `dbUtils.tx`. A state already there moves nothing (the receipt still records it). Rolled back whole when the leg isn't reached. `guarantee` / `overflow` (their ticks run a tagged epoch: staking payout notices) are refused while the copy holds Telegram links or unsent alerts, unless `--allow-notices` |
| `tick` | `--leg --tag --at` | one pass of the REAL scheduler (`policy/scheduler.js pass`) in this process at `--at`, period ids `<id>-<tag>`, only the leg's engines; prints `ran`, the rows written during the pass, the supply before / after vs the expected change, the evidence and the verdict. The pass files its inbox notices but queues no Telegram alert (the tool's process only) |
| `inspect` | `--tag` [`--leg`] | read only: the receipts, the tag's runs, the site's plan next to Pepe's report (field by field, `ok`, the boundary, the blocking diffs), the effects (cap notices), the mints, the pool moves, the burns since the setup, the verdict |
| `undo` | `--leg --tag --at` [`--after-run`] | reverses exactly the setup's own legs (ONE keyed move `rehearse:<tag>:<leg>:undo`). Without `--after-run` the system pools must be as the setup left them (every balance back to the PAT). With it (an engine leg - or anything else - moved them since) it still reverses only the setup's legs and prints what is left and the moves that explain it. Refused once the burn reserve moved (giving it back would pay out of the burn reserve) |
| `snapshot` | | read only, JSON: PAT-row counts and the max rowid of each PAT table, the time, the supply, the modes |
| `cutcheck` | `--before=<snapshot file>` | read only: after the cutover - the engines live, every period of Pepe's pushed journals (every done epoch, the last 30 release / monetary days: what his handshake hands) `handed` / `done`, no period he handed run again by the site, no PAT row from the hand-over (no cutover / import row, no leg of a period he handed, no engine leg that no site run since the snapshot explains), the supply reconciled with the burns and mints since the snapshot. Live activity in between - the staging site's own burn accrual (live from the cutover on), its runs of periods that fell due, Pepe's last burns, charges - prints as `INFO`, never a FAIL |

**Legs** (`--leg`): `floor` (the Fed under its floor with cap room: mints min(need, daily, room)), `floorcap` (the Fed under its
floor while the month's floor cap binds: mints the room left - 0 too - and writes `cap_hit:floor-<month>`), `guarantee` (a Monday:
incentives ALWAYS moved to 0 - into the Fed - even when they are already under the target: the guarantee's base is the tagged
epoch's `incentives_after`, and that epoch's own share can lift them over the target before the top-up; prod's copy: ~20.6M
into the Fed; then the tagged epoch, the release, the top-up), `ceiling` (the Fed at its ceiling + the margin: the excess
released by `fed_ceiling_action`), `burn` (+250,000 into the burn reserve), `overflow` (Fort Knox at its cap + the margin, the cap
as the daily plan computes it on both the test clock and the real clock). `--margin` (default 10,000) is how far past the line
the ceiling / overflow / floor are put. One leg per tag; a tag is 3-8 lowercase letters / digits, a letter first, never reused.
Day rules: `guarantee` on a Monday; `floor`, `floorcap`, `ceiling`, `overflow` not on a Monday; all but `burn` at least an hour
past 04:00 (before that the monetary day waits for the release and the epoch for the cut-off).

**Safety.** The database must not be prod's: never under `/home/PATV` (its database, its `backups/`) or `/home/PATV-backups`,
never a path with a `PATV` / `PATV-backups` / `prod` / `production` / `live` folder, never a hard link of `/home/PATV/myapp.db`
(the resolved path, links followed, before anything opens SQLite). `/home/PATV-staging/myapp.db` (a fresh prod copy after
`refresh-staging-db.sh`) is the intended one. Setup / undo move PAT only between reserve, incentives, fortknox, heist, bank and
mm (the burn reserve as a destination) - never a wallet, the House, an escrow pool, a room vault, stakers or vaultfloat. The
Bank / Market-maker cash is taken last (only the ceiling can need it) and the receipt / `status` say so: their share prices read
it until the undo. The scheduler's clock is set in the tool's process only (`policy/core` and `fed/service`, restored after): no
test clock is written to the database, so the staging site's own scheduler never jumps. No write 03:30-04:30 UTC. Exit codes:
0, 2 refused (nothing written), 3 a FAIL verdict, 1 an error. stdout is the tool's own (summary lines, then the evidence JSON;
`--json`: JSON only); the site's module logs go to stderr.

**What reads as a pass.** Only a `PASS ...` line. `WAIT` (no Pepe report yet, nothing ran), `FAIL`, an empty `ran`, or a
supply line that doesn't read `reconciled` is not. A setup refusal ("the configuration / journal keeps the leg from being
reached", "not enough PAT in the system pools") is not a passed leg: record it with `status`'s line; never change a setting to
force one.

### 15.2 Before you start

1. Not 03:30-04:30 UTC; no other promote that day. The staging site runs 1.99aom or later.
2. Backups: `TS=$(date -u +%Y%m%dT%H%M%SZ); sqlite3 /home/PATV-staging/myapp.db ".backup /root/staging-backups/staging-pre-h2a-rehearsal-$TS.db"`;
   staging Pepe (VM 111): `turf_data.json`, `vaults.json`, `burns.json`, `policy_client.json` to `C:\PATV\backups\pre-h2a-rehearsal-<ts>`.
3. A fresh prod copy: `bash /home/PATV/deploy/refresh-staging-db.sh`. It carries prod's engines (shadow), the settings owned
   by the site (H1, `cfg = site`), the Fed's books (this month's floor mints - the cap's room) and the pools.
4. Staging Pepe like prod Pepe:
   - prod's econ docs: `C:\PATV\policy-inject.json {"action": "load_prod_copy", "path": "<read-only copy of prod's turf_data.json>"}`
     (made by the reviewed read-only script, plan 6.2; `bot_settings.json` is never copied);
   - the economy settings owned by the site, as on prod: `!econ policy status` says `cfg` site at the staging site's rev. If he
     still owns them, re-cut H1 on staging first (sections 14.2-14.6). Otherwise every monetary comparison differs on the
     settings (staging 11-17: `floor_room` site 30,000,000 / pepe 22,604,460);
   - his engine switches OFF (he runs the engines) and the site's three engines `shadow`: `!econ engines status`.
5. `status` (below) shows no test clock (`WARN the database carries a test clock`: clear it with
   `POST /api/policy/admin/test-clock {at: null}` first).
6. **Notices.** The refresh keeps prod's `telegram_links` and prod's unsent `telegram_outbox` rows (it scrubs only web push).
   Every staging inbox notice for a linked member becomes a Telegram alert (`inbox.add` -> `telegram.onNotice`), and staging Pepe
   drains that queue: the tagged epochs' staking payouts (Pepe's in shadow, the staging site's live), the weekly digest, the
   pause's ops alerts. Staking alerts are opt-in, ops alerts default on for admins. Scrub the staging copy right after the
   refresh, before any rehearsal step (staging only; staging has no use for prod members' links):
   ```bash
   sqlite3 /home/PATV-staging/myapp.db "DELETE FROM telegram_links; DELETE FROM telegram_outbox WHERE sent_at IS NULL;"
   ```
   `status` WARNs while either is non-zero and `setup` refuses `guarantee` / `overflow` until then (`--allow-notices` only once
   staging Pepe is confirmed to have no Telegram token). The tool's own ticks never queue an alert; the staging site and staging
   Pepe do.
7. On the VPS (the environment rides on each command - never `export` it: the same shell may run prod's section 16 later):
   ```bash
   cd /home/PATV-staging
   DB=/home/PATV-staging/myapp.db
   R="env PATV_ENV=staging STAGING=1 node tools/policy-rehearse.js"
   $R status --db=$DB --at=2026-11-24T05:10:00Z      # every leg at that clock: reachable / refused, the setup legs, the settings
   ```

Clocks and tags (any fresh tags work; the inject's `at` is the same instant in seconds):

| Leg | `--at` | inject `at` | shadow tag | live tag | Notes |
|---|---|---|---|---|---|
| guarantee | 2026-11-23T05:10:00Z (Mon) | 1795410600 | `sguar` | `lguar` | epoch, daily, then monetary `guarantee: true` |
| floorcap | 2026-11-24T05:10:00Z (Tue) | 1795497000 | `sfcap` | `lfcap` | November: the cap's room (0 after prod's 11-18 04:00Z floor mint) |
| ceiling | 2026-11-24T05:10:00Z | 1795497000 | `sceil` | `lceil` | needs ~112M more in the Fed: `status` says if the system pools hold it |
| overflow | 2026-11-26T05:10:00Z (Thu) | 1795669800 | `sover` | `lover` | Pepe's inject `daily` plans on the REAL clock (the tag aside) |
| floor | 2026-12-01T05:10:00Z (Tue) | 1796101800 | `sflor` | `lflor` | December: the cap's full room - the site's live mint is journaled in December |
| burn | 2026-11-24T05:10:00Z | - | `sburn` | `lburn` | Pepe's accrual (shadow) / the site's (live) burns it |

### 15.3 The shadow round (staging Pepe runs, the site compares)

For each leg: `setup`, wait 30 s (Pepe's pool mirror refreshes every 15 s), staging Pepe's inject at the same instant and tag,
wait for `C:\PATV\policy-inject.result.json` `ok`, then `inspect`. His run takes the boundary snapshot, moves his legs (sandbox
PAT) and reports; the site compares.

```bash
$R setup   --db=$DB --leg=floorcap --tag=sfcap --at=2026-11-24T05:10:00Z
# Pepe: {"action": "run", "engine": "monetary", "at": 1795497000, "tag": "sfcap", "guarantee": false}
$R inspect --db=$DB --tag=sfcap
$R undo    --db=$DB --leg=floorcap --tag=sfcap --at=2026-11-24T05:10:00Z --after-run
```

| Leg | Pepe's inject (`C:\PATV\policy-inject.json`) | Expected verdict |
|---|---|---|
| floorcap | `{"action":"run","engine":"monetary","at":1795497000,"tag":"sfcap","guarantee":false}` | `PASS shadow floorcap: monetary D2026-11-24-sfcap ok=1 vs the boundary snapshot - Pepe's plan = the site's (floor_need N, daily 5,000,000, room R, floor_mint R)`; R = the room left (0 on a copy after 11-18 04:00Z) |
| ceiling | `{"action":"run","engine":"monetary","at":1795497000,"tag":"sceil","guarantee":false}` | `PASS shadow ceiling: ... (fed 150,010,000, excess 10,000 -> <fed_ceiling_action>)` |
| overflow | `{"action":"run","engine":"daily","at":1795669800,"tag":"sover"}` | `PASS shadow overflow: treasury D2026-11-26-sover ok=1 ... (fortknox F, overflow O (loans L))` |
| floor | `{"action":"run","engine":"monetary","at":1796101800,"tag":"sflor","guarantee":false}` | `PASS shadow floor: ... floor_mint 5,000,000` (his own mint is refused by the staging Fed's real-time November cap - expected; only the plans compare) |
| guarantee | `epoch`, then `daily`, then `{"action":"run","engine":"monetary","at":1795410600,"tag":"sguar","guarantee":true}` (same `at` / tag each) | `PASS shadow guarantee: monetary D2026-11-23-sguar ok=1 ... (target T, base B, paid P)` + `PASS shadow guarantee: treasury W2026-11-23-sguar ok=1` + `... treasury D2026-11-23-sguar ok=1`; the monetary row's decision "site waits for the epoch / pepe true" is whitelisted (section 13) |
| burn | none: his accrual burns the burn reserve within 5 min | `PASS burn: 250,000 PAT burned since the setup (...) - by the accrual on its real slot`; the closed day's `shadow:burn:D<day>` row compares after 04:01 UTC the next day (preflight's shadow line) |

Every inspect prints the site's boundary plan next to Pepe's, field by field (`<- differs` marks a difference) and the blocking
diffs of a row that isn't clean. `undo --after-run` gives the synthetic setup back after his legs moved (not after the burn:
it is final); `left` is what his legs did.

### 15.4 The cutover (staging Pepe's handshake)

```bash
$R snapshot --db=$DB > /root/staging-backups/h2a-rehearsal-before-cutover.json
# Pepe (owner, in the staging room): !econ engines export all     -> what he hands over, nothing blocking
# Pepe: !econ engines cutover all confirm   (or C:\PATV\policy-cutover.request.json {"action":"cutover","actor":"<owner login>","key":"pc-h2areh-1"})
$R cutcheck --db=$DB --before=/root/staging-backups/h2a-rehearsal-before-cutover.json
```
Run `cutcheck` right after the cutover. Expected: `PASS engines live on the site: treasury=live monetary=live burn=live`,
`PASS every period in Pepe's pushed journals is handed / done here (N)`, `PASS no period Pepe handed was run by the site since the
snapshot`, `PASS the cutover wrote no PAT row: ...`, `PASS supply reconciled: ...`. The staging site's burn engine is live from the
cutover on and burns whatever sits in the burn reserve at its next 5-minute accrual slot; that, Pepe's last burns before his
switches went off and any PepeLab charge show as `INFO since the snapshot ...` lines and in the supply line's `burned` - not a
FAIL. A FAIL names the row (a hand-over row, a leg of a period he handed) or the unexplained supply difference (run it again
once if a burn landed while it read). Pepe: `!econ engines status` = `SITE (site mode live)` x3.

### 15.5 The live round (the site runs each leg at its tag)

`setup`, then `tick` (same options), then a second `tick` (a retry: `ran: nothing`, no rows), then `undo --after-run` (not for
the burn). The order matters for one thing: a live treasury tick runs its tagged week's epoch first - run `guarantee` before
`overflow` so that epoch finds the House surplus already settled.

```bash
$R setup --db=$DB --leg=guarantee --tag=lguar --at=2026-11-23T05:10:00Z
$R tick  --db=$DB --leg=guarantee --tag=lguar --at=2026-11-23T05:10:00Z
```

| Leg | `ran` | Expected verdict / supply |
|---|---|---|
| guarantee | `treasury W2026-11-23-lguar; treasury D2026-11-23-lguar; monetary D2026-11-23-lguar` | `PASS live guarantee: the epoch W2026-11-23-lguar and the release D2026-11-23-lguar first, then the top-up P once (mo-D2026-11-23-lguar-guarantee; target T, base B); conserved=true`; supply `reconciled` (+0) |
| floorcap | `monetary D2026-11-24-lfcap` | `PASS live floorcap: the monthly cap bound - need N, daily 5,000,000, room R -> minted R; cap notice cap_hit:floor-2026-11`; supply +R |
| floor | `monetary D2026-12-01-lflor` | `PASS live floor: minted 5,000,000 once (floor-D2026-12-01-lflor; need N, daily 5,000,000, room 30,000,000)`; supply +5,000,000; `fed_records` mint month `2026-12` (it uses 5M of staging's December cap) |
| ceiling | `monetary D2026-11-24-lceil` | `PASS live ceiling: released 10,000 once to <the burn reserve / incentives> (mo-D2026-11-24-lceil-ceiling; ...)`; supply +0 (a release to the burn reserve is burned by the next accrual) |
| overflow | `treasury W2026-11-23-lover; treasury D2026-11-26-lover` | `PASS live overflow: O over the cap moved once (tr-D2026-11-26-lover-fkover[-loan]; loans repaid L); conserved=true`; supply +0 |
| burn | `burn A<slot>-lburn 250000` - or nothing when the staging site's own accrual burned it first (its real slot) | `PASS burn: 250,000 PAT burned since the setup (burn:S<n>-...)`; supply -250,000 when the tick burned it |

A FAIL names what is missing (`not done`, `moved twice / once-sided`, `conserved=false`, a missing cap notice). A run that
`failed` or was recorded `missed` is a FAIL with its error.

### 15.6 Pause / resume with staging Pepe stopped

1. Stop staging Pepe (the bot; Camfrog may stay).
2. `node tools/policy-backend.js --dir=/home/PATV-staging --actor=<owner login> pause all --note "H2a rehearsal"`
3. `$R setup --db=$DB --leg=ceiling --tag=lpaus --at=2026-11-27T05:10:00Z`, then `$R tick` (same options): `ran: nothing
   (monetary is paused - nothing runs (a tagged tick records nothing))`, the balances as the setup left them, no `policy_runs` row.
4. `node tools/policy-backend.js --dir=/home/PATV-staging --actor=<owner login> resume all`
5. `$R tick` again: `PASS live ceiling: ...`; a second tick runs nothing. `undo --after-run`.
6. Start staging Pepe; his effects drain (`node tools/policy-backend.js --dir=/home/PATV-staging status`).

### 15.7 Rollback, shadow again, re-cutover

1. Pepe: `!econ engines rollback all confirm` (or `{"action":"rollback","actor":"<owner login>","key":"pr-h2areh-1"}`). The site
   goes back to shadow and answers every period it ran (`ran`) and every effect he hasn't applied; he applies them (his journals
   then hold the site's tagged periods). `status`: shadow x3; preflight "policy effects acked".
2. A fresh shadow leg (`ceiling`, tag `sreceil`, 2026-11-27T05:10:00Z, inject `at` 1795756200): `PASS shadow ceiling: ...`.
3. Re-cutover: a new snapshot, `cutover` with a new key (`pc-h2areh-2`), `cutcheck`; a fresh live leg (`ceiling`, tag
   `lreceil`, 2026-12-02T05:10:00Z): `PASS live ceiling: ...`.
4. Final rollback (`pr-h2areh-2`): staging is left in shadow, as before.
5. **End check, before 03:30 UTC:** `$R status --db=$DB` lists no `open setup` line (each one prints its own `undo ...
   --after-run` command; a burn setup is closed once its PAT was burned). An open setup at 04:00 means the real run acts on a
   forced state (the ceiling's Fed, a drained incentive budget); from 02:30 UTC `status` FAILs on it (exit 3). Or refresh
   staging from prod again.

What the rehearsal leaves on staging (sandbox PAT, all keyed): the tagged epochs' waterfalls (Pepe's `sguar`, the site's
`lguar` / `lover` / `lreceil`... - the second and later ones of a week find little surplus), a 5,000,000 December floor mint
(`lflor`), November's room minted (`lfcap`), two 250,000 burns, the ceiling excesses (burned if `fed_ceiling_action` is burn),
staking notices in staging inboxes, and the synthetic setups given back.

## 16. H2a on prod (the cutover day)

Live with the owner, on the date the owner set after the gates (plan section 4; D-15: a D-day that isn't clean moves it a week).
Stop rule: not cut over by 16:00 UTC - don't start; never 03:30-04:30 UTC; no other promote that day; no bot restart within
10 min of 04:00.

0. **A clean shell.** A shell that ran the rehearsal may still carry its environment: `unset STAGING PATV_ENV`, then
   `env | grep -E '^(STAGING|PATV_ENV)='` prints nothing. Every command below runs in `/home/PATV` against prod.
1. **Preflight (T0).** `cd /home/PATV && node tools/policy-backend.js preflight --since=<the first D-day of the clean window>`:
   0 FAIL, "shadow periods clean (14 days, D-15)" PASS, "derived dual read clean since ..." and "shadow audit = Pepe's" PASS.
   With 1.99aom on prod the H1 gate reads `INFO H1 done (cfg=site): dual read retired` (it can't record after H1). Before that
   (prod still on 1.99aoi) the same line is a FAIL `dual read recorded every day ...`: excusable only when it is the only FAIL,
   `status` shows `feature cfg site`, and the next line "dual read clean ... (today included)" is PASS. A D-15 day the owner
   waived in writing keeps the "shadow periods clean" line a WARN listing only that day for 14 days. Pepe's half, the
   owner: `!econ policy status` - pvault unsure / outbox, corrections unsure / paying, pools outbox / uncertain / inbox, policy
   outbox and dead letters, capital outbox all 0; the last W record notified / audit / digest.
2. **Backups.** `TS=$(date -u +%Y%m%dT%H%M%SZ); sqlite3 /home/PATV/myapp.db ".backup /home/PATV-backups/myapp-pre-h2a-$TS.db"`;
   Pepe (VM 110): `turf_data.json`, `vaults.json`, `burns.json`, `policy_client.json` to `C:\PATV\backups\pre-h2a-<ts>`.
3. **Before** (read only, saved): `sqlite3 -readonly /home/PATV/myapp.db "SELECT (SELECT COUNT(*) FROM pool_moves), (SELECT COUNT(*) FROM stash_moves), (SELECT COUNT(*) FROM fed_records), (SELECT COUNT(*) FROM jackpot_rakes), (SELECT COUNT(*) FROM pat_burns)"`.
4. **Dry run.** Owner: `!econ engines export all` - the periods he hands, nothing blocking.
5. **Cutover.** Owner: `!econ engines cutover all confirm`. Pepe: `!econ engines status` = `SITE (site mode live)` x3.
6. **Verify** (read only): `SELECT engine, mode, paused, armed_at FROM policy_engines` (live x3, Pepe's armed_at);
   `SELECT key, state, via FROM policy_runs WHERE state = 'handed' ORDER BY created` - every done epoch of his journal and his
   last 30 release / monetary days; the counts of step 3 unchanged but for live activity in between (`SELECT key, kind FROM
   pool_moves ORDER BY rowid DESC LIMIT 20`: no policy move); `SELECT day, total FROM supply_history ORDER BY day DESC LIMIT 3`
   continuous.
7. **+5 min: pause / resume once** (owner's go): `node tools/policy-backend.js --actor=<owner login> pause all --note "H2a smoke"`,
   then `resume all`. Preflight after: no engine paused.
8. **Watch.** The next 04:00 UTC: `SELECT key, state, error, result FROM policy_runs ORDER BY created DESC LIMIT 6` - the daily
   and the monetary day `done` (the treasury runs carry `conserved: true`; a monetary run has no `conserved` - read its
   `done_legs` / `skipped` / `notes` and the supply change), the burn slots `done`; effects acked by Pepe; the floor and the
   guarantee (Monday) as the rehearsal showed. The floor mints min(need, `fed_floor_mint_daily`, the month's room) where the room
   is `mintcap_floor` minus that month's floor mints so far: when the room is under the day's want, expect a mint of exactly the
   room (0 once it is used up) and one `cap_hit:floor-<month>` effect - not a failure (prod 2026-11: ~760,797 left after the
   11-17 mint, so the first November site-run day mints at most that, then 0 until 12-01). The first site-run Monday: the epoch,
   the audit + digest once each, the I6 notices, conservation.
9. **Rollback** (while the site answers): `!econ engines rollback all confirm` - the site back to shadow, Pepe applies every
   effect; it never undoes a leg the site ran. Pepe stops at the first effect that fails to apply ("[POLICY] effect ... left for
   the next pass") but switches his engines on anyway, so check before the next boundary: `SELECT COUNT(*) FROM policy_effects
   WHERE acked_at IS NULL` = 0. Not 0 = his journal may lack a period the site ran, and his next tick could run it again:
   investigate (pause his side if needed) before 03:40 UTC.

## 17. The incentive week on the site (1.99aop: dark)

`policy/budget.js` is the weekly incentive budget as a site service, `policy/budgetshadow.js` its read-only check. Nothing here moves a point while `policy_ownership.budget` is not `site`.

- **While Pepe owns the week (today):** `POST /api/policy/bot/spend` answers `409 not_owner` and records nothing, `spend-status` answers `unknown`, `week` answers `week: null` and the latest check. Every hook in `funding.js`, `pools.js`, `gangs.js`, `launchpad.js`, `econstore.js`, `policy/apply.js` and `policy/gather.js` starts with the owner check and falls through to the old lines. `incentive_weeks`, `incentive_spends` and `incentive_settled` exist and stay empty.
- **The check:** every funding sync leaves Pepe's live `spent` in memory (no database write). From 05:00 to 03:30 UTC, after the day's runs, at most every 15 minutes, the scheduler compares a quiet sample with the sum of the incentive pool's legs per group. `policy_sims` rows, engine `budget`: `shadow:budget:D<date>` (`ok` 1 = one clean read that day, 0 = none by the day's end) and `shadow:budget:W<date>` (the closed week against Pepe's `weeks[]`). A leg nobody can name blocks the day. A count and its leg on either side of Monday's boundary are excused only as a recorded per-group carry: the two weeks' drifts cancel exactly and named legs add up to it.
- **Read it:** `/admin/economy#budgets`, `node tools/policy-backend.js status`, and `preflight`, where these lines are information or a warning. `preflight --for=budget` makes a missing or unclean day, or an unreconciled closed week, a FAIL: seven consecutive clean policy days are the gate for handing the week over.
- **Shared with camfrog-bot:** `test/fixtures/policy-budget-vectors.json.gz` and `test/fixtures/budget-contract.json` come from its `tools/gen_budget_vectors.py`, byte-identical in both repos, sha256 pinned in both repos' tests.
- **The hand-over itself** (freeze, import, flip, rollback): section 18.

## 18. The incentive budget's hand-over (tools; 1.99apm)

The week record moves from Pepe to the site in seven steps; Pepe drives the chat ones, the site's are the shell tool and `/admin/economy#budgets`. Every step is one `dbUtils.tx` and audited (`policy_audit`, `admin_audit`); none writes a points row or moves a balance (checked inside the transaction). The code: `policy/budgethandover.js`, the budget branches of `policy/handover.js` (freeze, rollback), `tools/policy-backend.js budget ...`, `tools/budget-rehearse.js`.

| Step | Who | Command | What changes |
|---|---|---|---|
| freeze | Pepe's owner, in a room | `!econ policy freeze budget confirm` | Pepe holds every incentive-funded spend; the site's `policy_ownership.budget` pepe -> `cutting` (`/spend` 423, website grants book claims for Pepe, the engines read his pushed week). Refused unless the engines, the settings, the pools and the Fed are on the site, and never 03:00-05:00 UTC or Sunday 20:00 - Monday 05:00 UTC |
| drain | Pepe, then the operator | `!econ policy drain budget`; `node tools/policy-backend.js budget drain` | nothing (read). Pepe reports every 30 s while held (`POST /api/policy/bot/budget/report`, stored in `policy_meta budget_pepe`) |
| export | Pepe's owner | `!econ policy export budget` | the file `policy_export_budget_<ts>.json` + `.sha256` next to his `policy_client.json` (v2: his week, his closed weeks, per group budget / spent / remaining, the incentive balance and its time, the hold, the week digest) |
| import | the operator, the owner's go | `node tools/policy-backend.js --actor=<an owner login> budget import --file=<export> --sha=<sha> --size=<bytes>` (first with `--dry-run`) | `incentive_weeks` (upserted), `incentive_spends` as absolute per-group totals `import:<sha12>:<week>:<group>`, his settled claims as uncounted markers in `incentive_settled` (group NULL, amount 0), `policy_handovers` (feature budget, state imported). The same sha again: dup. Another export over it: `--force --note "why"`, before the flip only |
| verify | the operator | `node tools/policy-backend.js budget verify` | nothing (read): per group budget / spent / remaining at the export's instant = Pepe's, the balance at his refresh time = his |
| flip | an owner | `/admin/economy#budgets` (note + password) or `node tools/policy-backend.js --actor=<an owner login> budget flip --key=<sha> --note "why"` (first with `--check`) | `cutting` -> `site` under the import's key, only when every check passes (Pepe's report under 120 s naming that export with a PASS drain and his week unchanged since it, his push = the import, 0 difference per group unless forced naming exactly the differing groups, the import's week and the windows, no run moving, no effect open). Then `pools.settleClaims` sweeps the claims booked before it within a minute, and Pepe follows within 30 s |
| smoke | the operator | `node tools/policy-backend.js budget smoke --since=<unix s of the flip>` | nothing (read): a keyed `!beg` paid once, a level-up claim settled in one transaction, the gang tick, Pepe's report (guard hits and hold refusals since the flip - the count at the flip is kept with it; an outbox still sending reads WAIT) |

- **Rollback** (any time, but never started 03:00-05:00 UTC or Sunday 20:00 - Monday 05:00 UTC): `!econ policy rollback budget confirm`. Step 1 (the site): `site` -> `cutting` with `return_sha`; the site's week handed back as absolute totals built in the same transaction (canonical JSON, the current week, every closed week since the flip's, the claims it settled); spends answer 423 from that moment, a queued one Pepe gives up on is voided for good. Pepe resolves his queue, writes the totals (never adds them), pushes. Step 2 (`confirm_sha`, once his push carries every returned week by id): -> `pepe`, and the returned weeks are retired - their spend rows `status = 'returned'` (spend-status still answers `paid`, a resend its recorded answer), their settled rows uncounted markers, the import `returned` - so the same week can be handed over again without counting anything twice. Then `!econ policy unfreeze budget confirm`. `cancel: true` before Pepe applied the totals gives the week back to the site. While the week is being handed back the engines read the site's own record (`policy/gather.week`). A 04:00 UTC run while the week is being handed back pays its activity rewards from the incentive pool and writes the `budget_spend` effect for Pepe (the site doesn't own the week then); it is counted once: Pepe leaves it unacked while his switch is on and counts it once his rollback has switched him off, step 2 accepts his push with the hand-back's totals plus the effects his `site_spends` names (kept in `returned:budget.late`), and a cancel counts the ones he hasn't on the site (`return:<sha12>:<effect key>` rows) and acks them.
- **Order:** the engines' rollback and the settings' rollback are refused while the budget is frozen for its hand-over, not only while it is the site's.
- **Read it:** `node tools/policy-backend.js status` (one `budget` line), `preflight --for=budget` (prerequisites, guard hits over 7 days of Pepe's reports, the freeze, the drain, the import = his export, his push = the import, 0 difference). The guard line is FAIL with `--for=budget` where Pepe's switch has been on here on fewer than 7 of the last 7 complete days (staging), and with `--require-guard` also where it never was; INFO only where it never was (prod before the flip). Once the site owns the week the drift gate is one INFO line (no shadow row is written then); after a rollback the days the site owned are left out of it.
- **Rehearsal:** `PATV_ENV=staging STAGING=1 node tools/budget-rehearse.js sequence --db=<staging copy>/myapp.db --tag=<tag> --actor=<an owner login> [--simulate-pepe] [--file= --sha= --size=] [--user=<a test account id>] [--gang=<gang id>] [--until=drain|import|verify]`, then `leg --leg=pool-refusal|site-kill|rollback|rehandover|idempotent|wrong-sha|gangtick` and `undo --leg=pool-refusal`. `--until=<step>` stops after that step with the budget still frozen, so the rest can run by hand with `tools/policy-backend.js budget import / verify / flip` (the go-day commands) or the `wrong-sha` leg can run before the flip; the same command again stands Pepe's push and report in afresh (the freeze and the import answer dup). The engines kit's guard (never prod's database), no write 03:30-04:30 UTC, setups only between system pools with an exact undo, PASS / FAIL per step, exit 3 on a FAIL.
- **Shared with camfrog-bot:** `test/fixtures/budget-export-contract.json` (Pepe's real export of a fixed state - the site's engine gives his remaining for every group) and `test/fixtures/budget-return-contract.json` (the site's real hand-back of a seeded week - `node tools/gen-budget-return-fixture.js --check`), byte-identical in both repos, sha256 pinned in both.
