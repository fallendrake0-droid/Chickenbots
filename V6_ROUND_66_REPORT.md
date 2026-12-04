# V6 Round 66 — fleet relocation truth, reservation bounds and duplicate reconnect events

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `a2a7586` (`docs: correct round 65 performance evidence`)
**Version:** `6.1.0` (unchanged; unreleased post-6.1 hardening)
**Tag state:** `v6.1.0` remains on `9bc9d02`; HEAD is intentionally untagged
**Evidence boundary:** unit tests and deterministic simulation only. No live
Paper server and no browser engine were available. Nothing here is a live
Minecraft or browser acceptance claim.

## Bugs fixed

### 66.1 — reservation retention grew one row per cycle at the cap

**Identification.** With `maxInactiveReservations: 100`, 100 active
reservations and five reserve/release cycles, the reservation array grew from
100 to 101, 102, 103, 104, 105 and 106 rows. Each cycle had exactly one inactive
row and exactly one row of excess, so `_trimReservations()` returned without
removing anything.

**Impact.** A long-running fleet that keeps its reservation slots busy could
accumulate inactive reservation history without bound. The array is scanned by
`available()`, `reserved()` and `snapshot()`, so the defect also adds avoidable
work to every resource check.

**Root cause.** The guard was `if (inactive.length <= excess) return;`. Equality
is precisely the case where dropping `excess` rows returns the array to the cap;
returning there made the trim a no-op for the steady state.

**Fix.** Return only when `inactive.length < excess`. Otherwise drop exactly
`excess` inactive reservations.

**Regression test.** `tests/team.test.js` — 100 active reservations followed by
five reserve/release cycles keep `reservations.length` at 100 on every cycle and
leave all 100 original reservations active.

### 66.2 — fleet relocation sent the executor to a different cell than the claim

**Identification.** Bot `A` requested `(0,65,0)` while another bot held a nearby
claim. `FleetCongestion` relocated `A` to `(-1,65,-1)`. The manager then called
`nearestStandable()` on that cell, but that helper deliberately skips its centre,
so the executor received `(-2,65,-2)` while the fleet claim remained at
`(-1,65,-1)`. On a sparse reader where only `(0,65,0)` was supported, the
executor fell back to `(0,65,0)` while the claim still advertised
`(-1,65,-1)`.

**Impact.** A relocation is supposed to resolve one crowded stance. The old
path moved the destination a second time without telling the fleet table, so
another bot could select the stance the first bot was actually using. In the
sparse fallback case the bot kept its original destination but its fleet claim
was on a cell it never occupied, leaving `relocated: true` in the result and
dashboard telemetry. This is the destination-truth counterpart to the
claim-release fixes in rounds 64 and 65.

**Root cause.** `_navigateOnce()` only asked `nearestStandable()` whether the
chosen fleet cell was usable; because that helper excludes the centre, a valid
relocated stance was always shifted to a neighbour. The claim object was also
never updated after standability changed the goal.

**Fix.** Test the chosen relocated cell with `standableAt()` first. If it is not
standable, use `nearestStandable()` as before. After the goal settles, copy it
into the live fleet claim and recompute `relocated` against the claim's original
requested position. The arbiter's `motion.goal` already receives the settled
goal, so all three views now agree.

**Regression tests.** `tests/navigation-path.test.js` — flat ground keeps the
claim equal to the executor goal after relocation; a sparse offset falls back to
`(0,65,0)`, the claim is restored to that stance, and `relocated` is false.

### 66.3 — one reconnect emitted two `BOT_CONNECTED` events

**Identification.** A coordinator row was disconnected with both `connected` and
`spawned` false. The next `updateBot()` set both true and sent
`BOT_CONNECTED` twice: once for the connected transition and once because the
previous `spawned` flag was false.

**Impact.** Team comms and the event history reported two connections for one
session. Consumers that count reconnects or annotate session boundaries see
duplicate notifications. No gameplay action depends on the event today, so this
is a P3 truth/telemetry defect rather than a state-machine failure.

**Root cause.** `updateBot()` had two independent announcement branches with no
knowledge of whether the first had already fired.

**Fix.** Track whether the connected transition announced the session; the
spawn transition only announces when it did not. A first observation and a
spawn-only transition still produce one event.

**Regression test.** `tests/team.test.js` — disconnect then reconnect sends
exactly one `BOT_CONNECTED`.

## Audit items examined, not filed

- `ResourceLedger.releaseOwner()` contains a duplicated `if` whose second copy
  can never run because the first clears `active`. This is dead code, not a
  behavioural defect; it was left untouched to keep this round's diff focused.
- `InventoryManager.findStorage()` still chooses the nearest registered storage
  even when its ledger entry is old. `deposit()` and `withdraw()` verify the real
  open, and the bed path already iterates every candidate. No reproducible
  failure was available without a live container, so this remains a
  discovery-order trade-off.
- `CommandRegistry.execute()` strips every literal `confirm` argument before
  calling a handler. Terminal grammar uses `confirm` in non-trailing positions
  (`build ... confirm run`, `excavate start ... confirm`), and no registered
  command consumes an argument whose real value is `confirm`; the existing
  contract tests depend on that token placement. Not filed as a defect in this
  round.
- `src/commands/jobs.js` keeps live job records beyond the soft cap by design;
  evicting a running record would lose the only honest status for work still in
  flight.

## Verification

| Stage | Command | Result |
|---|---|---|
| Root-cause inspection | read `_trimReservations`, `_navigateOnce` fleet block, `standableAt`/`nearestStandable`, `TeamCoordinator.updateBot` | all four failing behaviours reproduced |
| Pre-fix control | `git archive a2a7586`, copy the new tests, symlink `node_modules`, run the two changed test files | **50/54**, four failing tests (66.1, both 66.2 cases, 66.3) |
| Targeted post-fix tests | `node --test tests/team.test.js tests/navigation-path.test.js` | **54/54 pass** |
| Full suite | `npm test` | **708/708**, 0 fail |
| System-wide regression | `npm run validate` | PASSED — **708/708**, consistency 11/11 |
| Deployment contract | `npm run deploy:check` | 13/13 |
| Command coverage | `node scripts/command-audit.js` | 48/49 executed or help-audited, 0 failures |
| Performance check | `npm run perf:status` | p50 2 ms, p95 5 ms, max 5 ms vs 50 ms target |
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
