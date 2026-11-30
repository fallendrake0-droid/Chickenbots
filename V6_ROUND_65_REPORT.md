# V6 Round 65 — movement cleanup, container windows, disconnect roles and fishing bounds

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `8d5881e` (`docs: record round 64 emergency and movement fixes`)
**Version:** `6.1.0` (unchanged; unreleased post-6.1 hardening)
**Tag state:** `v6.1.0` remains on `9bc9d02`; HEAD is intentionally untagged
**Evidence boundary:** unit tests and deterministic simulation only. No live
Paper server and no browser engine were available. Nothing here is a live
Minecraft or browser acceptance claim.

## Bugs fixed

### 65.1 — a superseded move deleted the replacement move's fleet claim

**Identification.** A task-priority move owned by `mining` was held open at
`(10,65,0)`. An operator-priority move to `(20,65,0)` then legitimately
superseded it and claimed the fleet destination. When the first executor
settled, its `finally` block released the fleet claim by bot name and removed
the operator move's claim. The fleet table was empty while the replacement was
still running.

**Impact.** The replacement move continued without its fleet congestion claim,
so another bot could be sent to the same stance. This is the cleanup-side
counterpart of 64.2 and can occur whenever a lower-priority route loses
ownership to an operator or emergency move.

**Root cause.** `NavigationManager` called `fleet.release(bot.name)`
unconditionally. Fleet claims are keyed by bot name, so the old request could
not distinguish its own claim from a newer claim by the same bot.

**Fix.** `FleetCongestion.release(name, claim)` accepts the claim object and
releases only when that object is still current. The manager stores its claim in
`fleetResult` and passes it from `finally`; a mismatched (superseded) request
leaves the replacement claim and corridor intact.

**Regression tests.** `tests/navigation-path.test.js` — a held operator move
supersedes a held task move; after the task move settles, the operator claim is
still owned and positioned at its target, and the operator move completes.

### 65.2 — a thrown container transfer leaked the open window

**Identification.** A container window whose `deposit()` threw left `close()`
uncalled. The same happened for `withdraw()`. The failure-injection tests
observed `closed: 0` while the error propagated.

**Impact.** A live Mineflayer window holds inventory listeners and a
server-side open-container state. Leaving it open after a protocol or adapter
failure makes later storage work unreliable and retains listeners until the
connection changes. The bed path already closed in `finally`; the general
deposit/withdraw path did not.

**Root cause.** Both methods performed transfer, read and close as an unguarded
sequence, unlike `ensureBedFromStorage()`.

**Fix.** `_runContainerTransfer()` runs the transfer, records the remaining
contents, and always closes the window. The original transfer error wins if
close also throws; ledger state is updated only after a successful read.

**Regression tests.** `tests/inventory-storage.test.js` — thrown deposit and
thrown withdraw both reject with the original adapter error and close the
window exactly once.

### 65.3 — a disconnected bot kept publishing its old work role

**Identification.** A bot assigned `MINE_ORE` published role `MINER`.
`setDisconnected()` deleted its assignment and rescue, but the role stayed
`MINER`. A later coordinator tick only fills a missing role, so the stale role
survived a reconnect until new work happened to replace it.

**Impact.** `/api/state` and the Operations page could show a disconnected or
idle bot still holding work. This is a dashboard-truth and state-cleanup defect,
not an allocation failure.

**Root cause.** The disconnect path cleared `assignments` and `rescues` but
never reset `roles`.

**Fix.** Set the published role to `IDLE` when the bot is disconnected,
alongside the assignment/rescue cleanup.

**Regression test.** `tests/team.test.js` — an assigned miner is marked
disconnected; the role becomes `IDLE` and no assignment remains.

### 65.4 — a FISH task could run an unbounded number of casts

**Identification.** The terminal `fish` command validates `casts` in the range
1–3, but a task parameter such as `FISH --params casts=10` bypassed that
validator. `FishingController.tick()` looped over the raw value; a crafted task
could keep one bot fishing for an arbitrary number of casts.

**Impact.** A single task could occupy a bot and its movement/action slot far
beyond the intended bounded run. The dashboard has no way to cancel the loop
once it is inside `tick()`.

**Root cause.** Input bounds existed only at the command/metadata layer. The
controller trusted its caller.

**Fix.** `FishingController.tick()` clamps casts to its own `MAX_CASTS` (3),
with a minimum of one. The controller now enforces the bound even when a task
bypasses the terminal grammar.

**Regression test.** `tests/v4-features.test.js` — a stubbed successful cast
returning 10 requested casts executes exactly 3 and reports 3 fish.

## Audit items examined, not filed

- `SleepController.ensureBed()` returns the placed bed's block position while
  `claimSpawn()` records the resolved foot; both refer to the same placed block
  and the bed entry is re-read from the world, so no defect was reproduced.
- `FleetCongestion` claims remain advisory and TTL-bounded. The fix guarantees
  only claim identity on release; a later accepted claim may still relocate a
  bot by design.
- `InventoryManager.findStorage()` chooses the nearest registered storage even
  when its ledger entry is old. `deposit()` and `withdraw()` still verify the
  real open, so this remains a discovery-order trade-off rather than a new
  failure with evidence.

## Verification

| Stage | Command | Result |
|---|---|---|
| Root-cause inspection | read `_navigateOnce` finally, `FleetCongestion.release`, `deposit`/`withdraw`, `setDisconnected` | all three failures reproduced |
| Pre-fix control | `git archive 8d5881e`, add the new tests, symlink `node_modules`, run | **59/64**, five failing tests (65.1–65.4; both 65.2 cases) |
| Independent behavioural tests | `node --test tests/navigation-path.test.js tests/inventory-storage.test.js tests/team.test.js` | **56/56 pass** |
| Boundary test | `node --test tests/v4-features.test.js` | **8/8 pass** |
| Navigation regression | `node --test tests/navigation-overhaul.test.js` | **22/22 pass** |
| Full suite | `npm test` | **704/704**, 0 fail |
| System-wide regression | `npm run validate` | PASSED — **704/704**, consistency 11/11 |
| Deployment contract | `npm run deploy:check` | 13/13 |
| Command coverage | `node scripts/command-audit.js` | 48/49 executed or help-audited, 0 failures |
| Performance check | `npm run perf:status` | p50 2 ms, p95 8 ms, max 8 ms vs 50 ms target |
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
