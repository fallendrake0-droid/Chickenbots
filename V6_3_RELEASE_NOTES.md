# Chickenbots V6.3 release notes

**Version:** `6.3.0`
**Type:** bug-fix release (verified completion across mining, clearing and site statistics)
**Baseline:** `6.2.0`
**Branch:** `arena/de11bd2d-chickenbots`

## What changed

Every action in this release has one rule: **the world has to agree.** Nothing is
counted as dug, cleared, placed or reported until the block has been re-read and
the result matches. V6.3 does not change mining policy, targets, safety rules,
navigation, work zones or the public command/dashboard surface.

- **Mining completion.** `_digVerified()` re-reads the target after every dig.
  A `digBlock({ok:true})` that leaves the block standing returns
  `DIG_UNVERIFIED`, and `mineOre()`, `mineBlocks()`, `branchMine()` and
  `_digStairStep()` do not increment mined counts, record an ore deposit or
  satisfy a quota. The check is one block read per successful dig, not a scan.
- **Mining cancellation.** A stop observed during the safe-shaft fallback no
  longer falls through into `branchMine()`. The public branch command still
  clears the stop latch for a genuine new operation; the internal fallback is
  guarded by the current cancellation state.
- **Survival-base clearing.** The vegetation pass re-reads each cell it digs and
  reports the real reason when a cell stays blocked: the adapter error, or
  `<block> is still present after the dig`. A failed clearance no longer
  surfaces later as an unexplained "not placed".
- **Farm preparation.** The plot clearance re-reads the cell above every plant
  position, drops only the cells it could not clear, and refuses the plot with a
  coded error when no cell is clear.
- **Site preparation totals.** `cleared`, `excavated` and `levelled` are raised
  only after the world confirms the removal; an unconfirmed dig counts as a
  failure. Builder and site reports therefore match the world.

## Evidence

- `npm test` — **799/799**
- `npm run lint` — **PASSED (235 files)**
- `npm run validate` — **VALIDATION PASSED** (secret scan, lint, tests, 10,000
  schematics, consistency 11/11)
- `npm run deploy:check` — **13/13**
- `npm run commands:audit` — **48/49, 0 failures**
- `npm run perf:status` — **pass**
- New regressions: `tests/verified-completion.test.js` (5) and the two Round 78
  mining regressions in `tests/mining-scan.test.js` (22). Each new test was
  re-run against the previous build with `git stash` and failed there.

## Compatibility

No Express route, HTTP method, URL, response shape, status code, CLI command,
parameter, result convention or dashboard control changed. The only new value is
the mining error code `DIG_UNVERIFIED`, which follows the established
`{ok:false, code, error}` convention. Configuration keys are unchanged; no
dependency was added or replaced.

## Known limitations

- The live Paper/Aternos server, real chunk streaming, real plugin adapters,
  browser-engine E2E and a live five-bot session were not available from this
  sandbox. All evidence above is deterministic tests, `MockWorld` and the local
  simulator.
- `BUG-27-10` remains partially fixed: bounded cooperative mining scans are
  proven in unit and simulator runs, but live p99 and maximum event-loop delay
  are unverified.
- One navigation limitation is recorded in `BUG_LEDGER.md`: a tree whose base
  sits inside a leaf canopy can exhaust the 700 ms planning budget and return
  `PATH_PLAN_TIMEOUT`. It is reported honestly and never as a success.
