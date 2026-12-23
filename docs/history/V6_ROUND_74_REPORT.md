# V6 Round 74 — verified storage, persistent farms and scan diagnostics

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `31ad36d`
**Version:** `6.1.0` unchanged (post-release hardening, not a release)
**Evidence boundary:** unit tests, deterministic MockWorld simulation, static
dashboard checks, the local HTTP/status harness and command audit. No live
Paper/Aternos server, real chest, browser engine, real parkour jump or live
disconnect/reconnect was available in this sandbox.

## 1. Repository inspection (PART 1)

The live checkout was inspected before editing. At the start of this round the
branch was `arena/de11bd2d-chickenbots` at `31ad36d`, version `6.1.0` with tag
`v6.1.0` on `9bc9d02`, no open pull requests, and the previous round's gates at
748/748 tests. This round's changes are on top of that head; no branch was
switched or renamed.

## 2. Deterministic system / AI boundary (PART 2)

No AI provider, key or network dependency was added. The default continues to
be the deterministic planner, rule-based actions and the team ledger. The
validation consistency check still reports “AI disabled and keyless —
deterministic mode”.

## 3. Storage deposits are now verified on both sides (PART 3)

`_depositSurplusAt()` used to accept a container's `deposit()` acknowledgement
and then verify with `contents >= before - after`, which is `0 >= 0` when the
local inventory never changed. An acknowledged but inert transfer was reported
as success, storage was registered and the bot resumed.

The deposit path now:

- captures `contentsBefore` from the open container, and `before` from the bot;
- records each accepted item in `movedItems`;
- verifies each item independently: the local inventory must lose at least the
  accepted count (`INVENTORY_NOT_REDUCED`) and the container must gain at least
  that count (`CHEST_NOT_INCREASED`);
- returns `verified`, `verifiedMoved`, `partial`, `verification[]` and
  `code: DEPOSIT_UNVERIFIED | DEPOSIT_REJECTED`;
- never registers a warehouse, resumes a task or increments `stats.deposited`
  from an unverified nearby transfer; the task stays pending;
- applies the same gate to the home double chest;
- distinguishes an unreachable container (`CONTAINER_UNREACHABLE`), an open
  failure (`CONTAINER_UNAVAILABLE`) and a rejected deposit from an unverified
  one. This distinction was found in the independent pass (BUG 74.2).

Protected tools, food and the exclusion set are still filtered before any
deposit. The existing per-position container lease, candidate ordering and full
container skipping are unchanged.

## 4. Farming identity, state and return (PART 4)

A farm is now a persistent record, not “the area around where the farmer last
stood”:

- `farmRegistry` holds up to 16 records with ids `farm:x,y,z`, origin,
  dimension, crop, cells, boundary, watered flag, state, safety, assigned
  workers and `preparedAt` / `lastSeenAt` / `lastHarvestAt`;
- the registry is persisted as the `farm_registry` team fact and restored in a
  new controller; `farm_plot` remains the active pointer;
- preparing, planting, harvesting and planting into existing farmland all
  register or update the farm;
- planting into already-tilled farmland used to return `lastPlot:null` even
  when four crops were really planted. The farm is now derived from verified
  planting results if the prepared-plot path was not used;
- state transitions cover `SCANNING`, `PLANTING`, `MAINTENANCE`,
  `WAITING_FOR_GROWTH`, `IDLE`, `FAILED` and now `PAUSED`,
  `TRAVELLING_TO_FARM` and `SELECTING_FARM`;
- an operator stop is not overwritten by a later `IDLE`/`FAILED` result;
- `status().farmRegistry` exposes at most eight sane rows for the dashboard and
  team consumers.

A farmer away from its prepared plot still returns to the remembered plot
before opening a new farm. The stay-at-farm path from rounds 72–73 is retained.

## 5. Scan architecture and diagnostics (PART 5)

`findBlocks()` keeps its indexed-first strategy, bounded fallback, vertical
window and time budget. It now accepts an optional diagnostics object and
reports:

- `method: indexed | fallback`, or a reason for no scan
  (`not-ready`, `invalid-centre`, `no-names`);
- `found`, `visited`, `truncated`, `reason: budget | limit`,
  `durationMs`, `indexedError`.

The inventory nearby-storage scan publishes the last result as
`overflow.scan.last`, without retaining block objects or item maps. The
Inventory page shows the method, found count, truncation reason and duration.
This is observational only; it does not change any scanner's decision.

## 6. Beds, sleeping and spawn (PART 6)

- `sleep()` now tries every real bed in range instead of only the nearest one.
  A bed reserved by a teammate is skipped; the next free bed is used.
- A reservation is revalidated against the loaded world before walking to it;
  a broken bed releases its stale lock and the search continues.
- If every visible bed is reserved or busy and the bot carries a bed, it calls
  `ensureBed({ placeNew: true })` and places another bed rather than declaring
  the bedroom unusable.
- A redundant duplicate `ensureBed()` call in `ensureSpawnPoint()` was removed.
- Spawn claiming still requires the adapter's acknowledgement, records the
  resulting position and reports `SPAWN_REJECTED`/`UNREACHABLE` honestly.
- The Sleep page now shows how many visible beds are actually free, alongside
  reservations, spawn state and the existing bed list.

## 7. Pathfinding, parkour and movement (PARTS 7–8)

No new movement algorithm was introduced in this pass. The existing
deterministic planner (destination stances, route costs, bounded jumps, water,
doors, hazards, stuck sampling and the recovery ladder) and the round-73
bounded parkour edge are covered by the full suite. `tests/parkour.test.js`
remains green for one- and two-block gaps, ceilings, unsafe landings and
disabled jumps. Live jump and live stuck recovery remain unverified.

## 8. Teamwork, mining, woodcutting, players and survival (PARTS 9–13)

These subsystems were regression-tested as part of the full suite. No new
behaviour was claimed for them this round:

- five-bot roster, roles, task claims, storage logistics and conflict handling;
- excavation pressure callback and bounded mining stages;
- woodcutting allocation and relocation;
- player awareness and explicit-target combat;
- survival, eating, threat response and respawn.

Their tests pass, but this is MockWorld/unit evidence, not live acceptance.

## 9. Website (PART 14)

- Farming now renders every registered farm with id, origin, dimension, crop,
  boundary, assigned workers and state.
- Inventory renders the last storage scan's method, result count, truncation
  reason and duration.
- Sleep renders the number of free beds.
- Existing controls remain `data-command` / `data-fleet-command` entries routed
  through the registered command registry; the deploy check verifies that
  browser assets use relative URLs and do not call localhost.

## 10. Performance and connection lifecycle (PARTS 15–16)

`node scripts/bench-status.js` measured p50 **2 ms**, p95 **7 ms**, max **7 ms**
against the 50 ms target. No new long-lived timer or unbounded scan was added;
diagnostics are per-call and bounded. Connection/reconnect/lease tests remain
green; no live disconnect was available.

## 11. Code quality and regression coverage (PARTS 17–18)

- `npm run lint`: **PASSED**, 231 files.
- New tests cover accepted-but-unverified transfers, farm persistence and
  boundaries, a reserved-bed skip, third-bot bed placement, operator pause and
  scan diagnostics.
- Failure injection includes a fake container that acknowledges deposits while
  changing neither side; it must not register storage or lose items.
- The pre-existing regression suites for connection, dashboard, storage,
  farming, parkour, excavation, combat and schematics were run unchanged.

## 12. Validation (PART 19)

| Command | Result |
|---|---|
| `npm test` | **754/754**, 0 failed |
| `npm run lint` | **PASSED**, 231 files |
| `npm run validate` | **PASSED** (secret scan, lint, tests, schematics, consistency 11/11) |
| `npm run deploy:check` | **13/13** |
| `npm run commands:audit` | **48/49 executed or help-audited, 0 failures** |
| `node scripts/bench-status.js` | **PASS**, p50 2 ms / p95 7 ms / max 7 ms |

## 13. Bug ledger (PART 20)

Round-74 entries `74.1`–`74.8` are in `BUG_LEDGER.md`, with reproduction, root
cause, fix, regression test and status.

## 14. Version and documentation (PART 21)

The version remains `6.1.0`; this is post-release hardening on the branch after
`v6.1.0`, not a release. `CHANGELOG.md`, `BUG_LEDGER.md` and this report are
updated together. The consistency check still agrees on the version across
package, README, changelog and notes.

## 15. Independent final pass (PART 22)

The independent review found and fixed two additional problems:

1. A home-storage failure with no transfer was labelled `DEPOSIT_UNVERIFIED`
   even when the container was unreachable or could not be opened. Failure
   codes now match the real stage.
2. `status().activeFarm` had no `id`, and a restored registry record could be
   written with no state because the state field was initialised after the
   restore. Both are corrected and covered by the farm registry test.

The duplicate `ensureBed()` call and the overwritten `PAUSED` state were also
found in this pass. No live-only bug was “fixed” by guesswork.

## 16. Evidence tiers (PART 23)

| Tier | Meaning | This round |
|---|---|---|
| E1 | Unit tests on pure logic / MockWorld / fake adapters | Deposit verification, farm registry, beds, scan diagnostics, dashboard source assertions |
| E2 | Deterministic multi-bot simulation | Storage pressure, farming, sleep, five-bot regressions, status benchmark |
| E3 | Local process / HTTP / static dashboard harness | deploy check, command audit, dashboard module checks |
| E4 | Live Paper/Aternos server, real inventories, browser engine | **Not available — not claimed** |

Remaining limitations: `BUG-27-10` (live event-loop blocking) is still
unreproduced; live container transfers, live disconnects and leases, live
parkour, browser-engine E2E and six moderate `minecraft-protocol` advisories
remain open. The farm registry is bounded to 16 records and the dashboard shows
eight; cells are capped at 512 per record. The last-scan diagnostic is a single
bounded snapshot, not a time series.
