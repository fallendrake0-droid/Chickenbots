# V6 Round 67 — spawn memory, stale storage discovery and owner-release retention

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `041d9a4` (`docs: record round 66 fleet and ledger fixes`)
**Version:** `6.1.0` (unchanged; unreleased post-6.1 hardening)
**Tag state:** `v6.1.0` remains on `9bc9d02`; HEAD is intentionally untagged
**Evidence boundary:** unit tests and deterministic simulation only. No live
Paper server and no browser engine were available. Nothing here is a live
Minecraft or browser acceptance claim.

## Bugs fixed

### 67.1 — verified spawn anchors were rejected by team memory

**Identification.** `SleepController.claimSpawn()` successfully set a spawn
point and then published a `SPAWN` observation. `TeamMemory.observe()` returned
`unknown observation type: SPAWN`, because `OBSERVATION_TYPES` did not contain
that string. The sleep path ignored the rejected result, so the adapter had a
spawn point while the team memory did not.

**Impact.** Spawn state was invisible to every memory consumer and to the
dashboard history. A later teammate or planner could not use stored spawn
evidence, and the apparent success of `claimSpawn()` overstated what was
recorded. The spawn anchor itself still worked through the adapter; this is a
persistence/telemetry defect, not a failed bed claim.

**Root cause.** The producer and the memory schema disagreed. The type list was
the only validation gate, and no test exercised the sleep claim through a real
`TeamMemory`.

**Fix.** Add `SPAWN` to `OBSERVATION_TYPES`. Existing position, reporter,
confidence, expiry and deduplication rules apply without a special case.

**Regression test.** `tests/bed-spawn-crops.test.js` — a verified
`ensureSpawnPoint()` records exactly one `SPAWN` observation at the bed foot
with the returned spawn position.

### 67.2 — a stale nearest storage row hid a live chest

**Identification.** A ledger contained a broken chest at `(1,65,0)` and a real
chest at `(3,65,0)`. `findStorage()` returned the nearer air block because it
only compared distances; with a registered row present, the world-discovery
branch never ran. `deposit()` then failed against the air block and never tried
the live chest.

**Impact.** Losing or moving the nearest home chest could block every surplus
deposit and bed withdrawal that used automatic storage selection, even while
another registered chest remained usable. On a full inventory this is an item
loss and task-stall risk, not only a discovery inefficiency.

**Root cause.** Registration was treated as proof that the block still exists.
The old comment explicitly called this a nearest-row rule; the open itself
verified the transfer but there was no fallback.

**Fix.** Walk up to 16 registered rows nearest-first and prefer the first whose
block is a real container. Keep the nearest unreadable row as a fallback for an
unloaded chunk so a live world does not lose its known destination merely
because a chunk is not loaded. If every registered row is known not to be a
container, use the existing world-container discovery and register the result.

**Regression test.** `tests/inventory-storage.test.js` — a stale near row and a
live farther chest select the live chest; a real deposit lands in that chest and
leaves the bot's inventory.

### 67.3 — owner release did not apply the reservation cap

**Identification.** With `maxInactiveReservations: 100`, 101 active
reservations owned by `miner` were released at once. `releaseOwner()` returned
101 and left all 101 rows inactive; the retention cap was not applied. The
table stayed over its limit until some unrelated reserve/commit/release call
happened to trim it.

**Impact.** A disconnect or role release that owned many reservations could
retain the whole set for the rest of the process. The table is scanned by
`available()`, `reserved()` and `summary()`, so this is the owner-release
counterpart of the round-66 retention defect.

**Root cause.** `_trimReservations()` was called from `reserve()`, `commit()`
and `release()`, but not from `releaseOwner()`, which mutates the rows directly.

**Fix.** Release active rows owned by the target and trim when at least one row
was released. The single-pass loop replaces the redundant duplicate branch that
could never execute.

**Regression test.** `tests/team.test.js` — 101 owner reservations release to
100 retained inactive rows, with zero active and a release count of 101.

## Audit items examined, not filed

- `TaskBoard.cancel()` clears `claimedBy` but leaves `claimedAt` and
  `claimExpiresAt` as historical timestamps. The row is terminal and all
  consumers gate on status; no misleading live assignment was reproduced.
- `TeamCoordinator.setDisconnected()` sends a disconnect event on every call
  even if the row is already offline. The runtime currently calls it once per
  disconnect transition; no duplicate transition was reproduced in a real
  runtime path, unlike the reconnect defect fixed in round 66.
- `InventoryManager.findStorage()` still keeps an unreadable registered row as
  its fallback when every candidate is in an unloaded chunk. That is deliberate:
  a null block read is not evidence that a chest was removed.
- `CommandRegistry.execute()` still strips literal `confirm` tokens before
  handlers. The existing terminal grammar relies on non-trailing placement
  (`build ... confirm run`), and no registered command consumes a real
  argument value of `confirm`; changing the contract needs a grammar decision,
  not a bug fix in this round.

## Verification

| Stage | Command | Result |
|---|---|---|
| Root-cause inspection | read `OBSERVATION_TYPES`, `claimSpawn`, `findStorage`, `releaseOwner` | all three behaviours reproduced |
| Pre-fix control | `git archive 041d9a4`, copy the three changed test files, symlink `node_modules`, run | **58/61**, three failing tests (67.1–67.3) |
| Targeted post-fix tests | `node --test tests/bed-spawn-crops.test.js tests/inventory-storage.test.js tests/team.test.js` | **61/61 pass** |
| Full suite | `npm test` | **711/711**, 0 fail |
| System-wide regression | `npm run validate` | PASSED — 711/711, consistency 11/11 |
| Deployment contract | `npm run deploy:check` | 13/13 |
| Command coverage | `node scripts/command-audit.js` | 48/49 executed or help-audited, 0 failures |
| Performance check | `npm run perf:status` | p50 2 ms, p95 3 ms, max 3 ms vs 50 ms target |
| Whitespace | `git diff --check` | clean |

## Remaining limitations and open items

- `BUG-27-10` — live event-loop blocking under real server load remains OPEN.
- Fleet-wide combat-target leasing and container serialisation remain V7.0
  backlog items.
- No browser-engine E2E and no live Paper server run. Dashboard evidence is
  still local HTTP plus DOM-free module harnesses.
- `npm audit --omit=dev` still reports six moderate advisories in the
  `minecraft-protocol` chain; the advertised fix is a semver-major protocol
  change and has not been forced without a live compatibility test.
- `V6_2_RELEASE_PLAN.md` records the version/tag decision. This round does not
  bump `6.1.0`, create `v6.2.0`, or move `v6.1.0`.
