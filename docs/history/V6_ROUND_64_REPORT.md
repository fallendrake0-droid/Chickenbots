# V6 Round 64 — emergency expiry and movement-claim ownership

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `2c8cd7a` (`docs: record round 63 farming and rescue fixes`)
**Version:** `6.1.0` (unchanged; unreleased post-6.1 hardening)
**Tag state:** `v6.1.0` remains on `9bc9d02`; HEAD is intentionally untagged
**Evidence boundary:** unit tests and deterministic simulation only. No live
Paper server and no browser engine were available. Nothing here is a live
Minecraft or browser acceptance claim.

## Bugs fixed

### 64.1 — a disconnected victim kept an emergency ACTIVE

**Identification.** An emergency was reported for a victim at health 3, then
the victim's state was replaced with `connected: false` / `spawned: false`.
`EmergencyManager.refresh()` returned no resolved id even after the 90-second
TTL. The emergency stayed `ACTIVE`; the coordinator therefore kept its rescuer
record, and the rescuer stayed out of ordinary allocation. The state row only
disappears from coordinator state after the separate ten-minute cleanup.

**Impact.** A victim who disconnects while in danger leaves a ghost emergency
and can tie up a healthy rescuer for up to ten minutes. The emergency planner
also continues to see active work for a bot that cannot report new telemetry.

**Root cause.** `refresh()` only took the missing-telemetry branch when the
victim was absent from the state array. A disconnected state row remains
present, but `classifyEmergency()` returns an empty list for it; the recovery
calculation then saw `health: 0`, decided the victim was not calm, and never
resolved the emergency.

**Fix.** Treat a state with `connected === false` or `spawned === false` the
same as absent telemetry for expiry purposes. After `ttlMs` the emergency is
resolved as `UNCONFIRMED` with `confirmedSafe: false` and a
`bot disconnected; outcome unknown` reason. The existing coordinator release
loop then clears the rescue record and emits `RESCUE_RELEASED`.

**Regression tests.**

- `tests/team.test.js` — the manager keeps the emergency ACTIVE before the TTL,
  then resolves it as `UNCONFIRMED` after the TTL.
- `tests/team.test.js` — a coordinator rescuer is released when the victim
  disconnects and the TTL expires; the rescuer is no longer `RESCUER`.

### 64.2 — a rejected movement request deleted the running fleet claim

**Identification.** A bot started a task-priority move to `(10,65,0)` and its
executor was held open. A second task-priority request for the same bot, owned
by a different task, arrived at `(20,65,0)`. The arbiter correctly rejected it
with `MOVEMENT_BUSY`, but the fleet congestion table ended with **zero** active
claims. The first move was still running and still had arbiter ownership.

**Impact.** The lost fleet destination is advisory collision protection across
the fleet. While the first route continued, another bot could choose the same
stance and stack on it, producing the crowded-pathfinder failures the fleet
claim was added to prevent. The per-bot arbiter still prevented two movement
owners, so this was not a second controller taking over the path.

**Root cause.** `_navigateOnce()` claimed the fleet destination *before*
claiming the motion arbiter and, on an arbiter rejection, called
`fleet.release(bot.name)`. That release deleted the claim of the request that
was still running, because fleet claims are keyed only by bot name.

**Fix.** Claim the motion arbiter first. If the request loses, return
`MOVEMENT_BUSY` without touching the fleet table. Only an accepted movement
claims or relocates its fleet destination. If relocation changes the goal, the
arbiter snapshot's goal is updated to the real executor destination.

**Regression tests.** `tests/navigation-path.test.js` — while the first move is
still executing, a second equal-priority move returns `MOVEMENT_BUSY`, the
original fleet claim remains owned and positioned at the first target, and the
first move completes normally.

## Audit items examined, not filed

- `setDisconnected()` leaves the role string untouched while deleting the
  assignment and rescue. This is dashboard observability polish rather than a
  demonstrated allocation or movement failure; no defect is filed in this
  round.
- `FleetCongestion` claims remain advisory and TTL-bounded. A bot that has
  accepted a fleet destination can still be relocated by the next accepted
  claim; the new ordering guarantees only that a rejected request cannot erase
  the running claim.
- `MotionArbiter` equal-priority ownership was already covered by Round 61;
  this round fixes the fleet side effect, not the arbiter rule itself.

## Verification

| Stage | Command | Result |
|---|---|---|
| Root-cause inspection | read `EmergencyManager.refresh`, coordinator rescue release, `_navigateOnce`, `FleetCongestion.claim` | reproduced both failures before editing |
| Pre-fix control (64.1) | `node` probe with a disconnected state after its TTL | `resolved: []`, status `ACTIVE` |
| Pre-fix control (64.2) | new navigation test against the old ordering | `0 !== 1` fleet claims while the first move was live |
| Independent behavioural tests | `node --test tests/team.test.js tests/navigation-path.test.js` | pass (48 tests) |
| Full suite | `npm test` | **699/699**, 0 fail |
| System-wide regression | `npm run validate` | PASSED — **699/699**, consistency 11/11 |
| Deployment contract | `npm run deploy:check` | 13/13 |
| Command coverage | `node scripts/command-audit.js` | 48/49 executed or help-audited, 0 failures |
| Performance check | `npm run perf:status` | p50 2 ms, p95 19 ms, max 19 ms vs 50 ms target |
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
