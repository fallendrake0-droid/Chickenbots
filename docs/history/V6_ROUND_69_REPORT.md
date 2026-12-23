# Chickenbots V6.1 — Round 69 report

**Branch:** `arena/de11bd2d-chickenbots`  
**Starting head:** `da1bec2` (Round 68 docs)  
**Fix commit:** `aa1cbe5` — `fix: report mid-scan disconnects and score busy team work`  
**Version:** `6.1.0` unchanged; `v6.1.0` remains at `9bc9d02`  
**Scope:** post-release hardening, not a release claim

## Evidence boundary

Unit tests, failure injection, deterministic simulation and local HTTP checks
were available. No live Paper server and no real browser engine were available.
Nothing in this report is a live-server or browser acceptance result.

## Fixed defects

| # | Sev | Component | Reproduction | Root cause | Fix | Regression |
|---|-----|-----------|--------------|------------|-----|------------|
| 69.1 | P2 | Live World / `/api/world` | A selected bot disconnects after its world scan has read some blocks. The scan yields several times; its terrain finishes and is returned with `ok:true` and freshness `LIVE` even though the bot is now offline. The UI keeps a map for a bot it cannot inspect. | `worldSnapshot()` checked bot availability before the scan but never re-read it after the asynchronous, yielding terrain job completed. | Re-check `botAvailabilityError(bot)` after the terrain job and return the explicit `BOT_OFFLINE` / `BOT_NOT_READY` / `NO_POSITION` error instead of a successful snapshot. | `tests/world-view.test.js` — the adapter disconnects after 20 reads; the request returns `ok:false`, `BOT_OFFLINE`, and no columns. |
| 69.2 | P2 | Teamwork allocation / rescue | A bot holding a live task wins an otherwise equal rescue race. Rescue scoring receives raw `botStates`, where `currentTaskId` is null, so its "already working" penalty never applies. | `getState()` synthesised `currentTaskId` for the dashboard, but the coordinator's own `activeBots()` and tick state (the objects passed to allocation and `EmergencyManager.planRescue`) did not. | Added `_stateForScoring()` and used it for `activeBots()` and the tick's emergency state. It copies the real assignment id from `this.assignments` into the scoring state. | `tests/team.test.js` — an assigned bot at the same distance/health as its peers is not selected as the rescue responder. The same test fails on `da1bec2` with the assigned bot selected. |
| 69.3 | P3 | Teamwork variety history | Completed work never influences the allocator's "repeated task type" penalty. `recentTaskTypes` existed on the adapter and with `getState()` but was always an empty array. | Nothing populated the field; the allocation penalty at `src/team/allocation.js` was unreachable. | Added a bounded per-bot (8 entries) history in `TeamCoordinator`; record the type when an assignment is released, completed, disconnected or reconciled away; expose it through the scoring view and `getState()`. | `tests/team.test.js` — a completed `MINE_ORE` assignment appears in the active scoring state and scores lower for another `MINE_ORE` task than a peer with no history. |
| 69.4 | P3 | Inventory / furnace placement | `ensureFurnace()` runs with no configured `home` but a valid bot position. It finds no existing furnace and reports "no free site for a furnace near home" without trying the area around the bot. | It computed `near = this.home || this.bot.position`, but then passed `this.home` to `_freeChestSites()`, discarding the fallback. | Use the same `near` origin for placement-site selection that was used for the furnace search; the error now says "near the bot". | `tests/inventory-storage.test.js` — a bot with no home places a furnace on a free site around its position and verifies the block. |

## Additional audit work

### Closed PR #3

PR #3 (`fix/live-view-v6.1`, head `945c457`, based on `9bc9d02`) is closed and
its head is not an ancestor of this branch. Its diff is 6 files, +372/−266.
Review against current `worldView.js`, `server.js`, `world.js` and `viewer3d.js`
showed that the relevant protections already exist in newer form: async bounded
scans, yielding, scan coalescing, concurrent-scan limits, `no-store` on
`/api/world`, generation-guarded browser responses and viewer disposal. The old
branch was **not** merged or cherry-picked over newer dashboard work. The one
still-missing lifecycle check it demonstrated — a bot going offline *during* a
yielding scan — is fixed as 69.1.

### `prismarine-nbt` local `Cannot find module`

The checkout resolves `prismarine-nbt@2.8.0` from `node_modules`; `npm ls
prismarine-nbt` shows a deduped tree under the Mineflayer packages, and
`require('prismarine-nbt')` plus `require('./src/building/schematicIO')` both
load. The repository declares `^2.5.0`. This is a local installation problem in
the user's other directory, not a repository defect, so no dependency or source
change was made. A clean `npm ci` in the checkout is the appropriate remedy if
the module is missing locally.

## Gates

| Gate | Result |
|------|--------|
| Targeted world/team/inventory tests | **78/78** |
| Pre-fix control (`git archive da1bec2`, updated tests) | **74/78**, failing exactly 69.1–69.4 |
| `npm run lint` | PASSED (228 files) |
| `npm test` | **718/718** (two clean runs; see stability note) |
| `npm run validate` | PASSED; consistency 11/11; tests 718/718; secrets/lint/schematics PASS |
| `npm run deploy:check` | 13/13 |
| `node scripts/command-audit.js` | 48/49 command/help audit; 0 failures (1 deliberate `stop` skip) |
| `npm run perf:status` | p50 **3 ms**, p95 **5 ms**, max **5 ms** vs 50 ms target; pass |
| `npm run check:secrets` | PASSED (299 tracked files) |
| `git diff --check` | clean |
| NBT / schematic load | `prismarine-nbt 2.8.0` + `schematicIO.exportSchematic` load |
| Deterministic dashboard smoke | `node src/index.js --simulate --port 3199`; `/healthz` ok; `/api/world` ok with `Cache-Control: no-store, max-age=0`; `/api/state` ok; `/api/commands` 49 commands + manifest; 5/5 simulated bots |

### Test stability note

The first `npm test` run after the code changes reported **717/718** with one
failure in the truncated middle of the output. The failing test name was not
captured. Two subsequent full runs both passed **718/718**, and
`npm run validate` also passed **718/718**. This is recorded as an uncaptured
transient failure, not as a verified pass of that first run.

## Website / control centre checks

The simulated dashboard was started on loopback and checked with real HTTP:

- `/healthz` returned `ok:true`, simulation mode, 5/5 bots, build identity
  `6.1.0+da1bec2...` (the running process was from `da1bec2`, before the docs
  commit).
- `/api/world?bot=________&radius=4&height=8` returned `ok:true`, mode
  `surface`, `freshness.state: SIMULATION`, and headers
  `Cache-Control: no-store, max-age=0` and `Pragma: no-cache`.
- `/api/state` returned `{ok:true,state:...}`.
- `/api/commands` returned 49 commands with a manifest.

No browser rendering, WebGL path or live server connection was exercised.

## Remaining open work

- **BUG-27-10:** live event-loop blocking remains open; this round did not
  reproduce or instrument the reported 1.16 s / 1.43 s blocks.
- Fleet combat-target leasing, container serialisation and per-bot command
  concurrency remain open.
- Browser end-to-end acceptance and real-server (Paper/Aternos) acceptance
  remain unperformed.
- Six moderate `minecraft-protocol` advisories remain untriaged.
- The first full-suite transient failure described above remains unidentified.

## Repository state

- Branch: `arena/de11bd2d-chickenbots`
- Fix commit: `aa1cbe5`
- Documentation commit: separate, following this report
- Tag: `v6.1.0` at `9bc9d02` (unchanged)
- Version: `6.1.0` (unchanged)
