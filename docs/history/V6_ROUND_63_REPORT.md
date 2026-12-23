# V6 Round 63 — objective, farming and rescue lifecycle hardening

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `fb1f1f3` (`fix(reliability): harden concurrent world scans, polling and teamwork`)
**Version:** `6.1.0` (unchanged; unreleased post-6.1 hardening)
**Tag state:** `v6.1.0` remains on `9bc9d02`; HEAD is intentionally untagged
**Evidence boundary:** unit tests and static inspection only. No live Paper
server and no browser engine were available. Nothing in this report is a live
Minecraft or browser acceptance claim.

## Bugs fixed

### 63.1 — an ACTIVE objective could have no work left

**Identification.** A task-board probe created an objective whose only task was
`optional: true`. Claiming and failing that task with `{retry: false}` produced a
`FAILED` task, a degraded entry on the objective, and an objective still
`ACTIVE`. `refreshObjectiveProgress()` had no branch for "every task is
terminal but no required deliverable completed", and `cancel()` never refreshed
the objective. The same stuck state was reachable for any objective when an
operator cancelled its last open task.

**Impact.** The objective board and planner saw ACTIVE work forever. Allocation
had no claimable task; the coordinator could not complete the objective, report
a terminal failure, or move to its retry/backoff path. Risk was highest for
future or plugin-created plans that contain only optional work.

**Root cause.** Objective completion was the only terminal transition in
`refreshObjectiveProgress()`. `TaskBoard.fail()` deliberately returns early for
optional tasks (so one failed quota cannot destroy a base plan), and
`TaskBoard.cancel()` only changed the task row. No code owned the invariant
"an ACTIVE objective must have at least one non-terminal task".

**Affected files.**

- `src/team/taskBoard.js`
- `src/team/teamCoordinator.js` (expose `blockedReason`/`failure` on the
  objective board so the dashboard can explain a terminal objective)
- `tests/optional-tasks.test.js`
- `tests/task-objective-invariant.test.js` (new deterministic property test)

**Fix.**

- `refreshObjectiveProgress()` now closes an ACTIVE objective when every task
  is terminal and no required deliverable completed. It records `FAILED` if any
  task failed (with `failure`), or `CANCELLED` when the work was only cancelled.
  Both record `blockedReason`, `completedAt` and one terminal event.
- `cancel()` refreshes its owning objective, so cancelling the last open task
  reaches the same invariant.
- In the completion path, the objective is marked `COMPLETED` before leftover
  optional work is cancelled. The nested refresh from `cancel()` therefore sees
  a terminal objective and cannot publish a duplicate completion event.
- Required work that is still `PENDING`, `CLAIMED` or `ACTIVE` keeps the
  objective ACTIVE, preserving the existing "optional failure degrades, does not
  destroy" contract.

**Regression tests.**

- `tests/optional-tasks.test.js`
  - optional-only objective fails after its last task fails;
  - cancelling the last open required task cancels (does not fail) the objective;
  - cancelling optional work while required work is pending keeps it ACTIVE.
- `tests/task-objective-invariant.test.js`
  - 200 deterministic scenarios with 1–4 required/optional tasks, shuffled
    completion/failure/cancellation, asserting every objective ends terminal
    when all its tasks are terminal and never emits two completion events.

### 63.2 — farm plot leases outlived the planting window

**Identification.** Two bots planting six crops each left **18** `farm:` leases
in the shared `ResourceReservations` table after both runs reported success.
Each lease had a ten-minute TTL. Repeated `farm all plant` runs on an established
farm kept adding leases, and a teammate could be told a free soil cell was
reserved long after the crops were in the ground.

**Root cause.** `_claimFarmSite()` correctly claims every plot cell before
tilling, but `plantCrops()` released only failed/aborted sites. A successful
plot kept its leases until TTL; `_discardFarmSite()` released only newly acquired
keys and skipped reentrant keys.

**Fix.** `_releaseFarmLease()` releases the union of `leaseKeys`/`leaseNewKeys`
and clears the arrays in place (so `lastPlot` and team memory do not advertise
stale keys). The successful plot is released in a `try/finally` after the
planting loop; abandoned sites release their full owned set.

**Regression test.** `tests/farming.test.js` — two planting runs leave the
reservation count at 0, the published plot has no keys, and the second run still
gets a distinct real plot.

### 63.3 — animal cooldown map grew for the process lifetime

**Identification.** `_animalCooldowns` retained an entry for every animal ever
fed. Entity ids are never reused, so a busy server accumulates entries forever
even though each cooldown is only five minutes.

**Root cause.** The map was written when feeding succeeded but never pruned.

**Fix.** `feedAnimals()` removes entries older than
`ANIMAL_FEED_COOLDOWN_MS` before scanning; a live cooldown still prevents a
second feeding.

**Regression test.** `tests/farming.test.js` — a 400-second-old entry is
removed, while a fresh entry is retained.

### 63.4 — a resolved emergency permanently removed its rescuer from the team

**Identification.** A victim at health 4 caused a rescue dispatch. After the
victim was healed and the emergency resolved, `coordinator.rescues` still held
the responder. `activeBots()` excludes rescued bots, so the responder was never
allocated ordinary work again. If the responder also held an assignment, its
role could remain `RESCUER`.

**Root cause.** `EmergencyManager.refresh()` returned resolved ids that the
coordinator discarded. Nothing cleared `rescues`; `clearRescue()` had no caller
and did not restore an assignment's role.

**Fix.** Every tick releases rescue records whose emergency is no longer
`ACTIVE`, emits `RESCUE_RELEASED`, and `clearRescue()` restores the assignment's
role (or `IDLE`).

**Regression test.** `tests/team.test.js` — a healed victim clears the record;
the freed bot is the only available worker and receives new work; the release
message is present.

### 63.5 — a rescue was never re-planned when its responder became unavailable

**Identification.** If the only dispatched rescuer disconnected or died while
the victim was still critical, the emergency's plan retained `dispatchedAt`.
The coordinator skipped the emergency on every later tick, so no healthy
replacement was dispatched even though other bots were available.

**Root cause.** The dispatch marker was treated as permanent; responder
liveness and the rescue record were never re-checked.

**Fix.** Before skipping a dispatched plan, the tick verifies at least one
planned responder is connected, alive and still carries this emergency's rescue
record. If none are live, stale records are cleared, the plan is reset and a
replacement is dispatched. `rescuesReplanned` is exposed in the tick summary.

**Regression test.** `tests/team.test.js` — after all original responders are
marked unavailable, the next tick plans a different rescuer for the same victim.

## Audit items examined, not filed

- **Command registry concurrency.** `validate()` checks command existence and
  argument counts; alias/subcommand handling is owned by `serialize()` /
  `execute()`. Bot-scoped actions already run through
  `Runtime.runExclusive()`. A registry-wide per-scope lock would duplicate that
  ownership rather than fix a demonstrated failure. A registry-level concurrency
  guarantee remains a hardening idea, not a confirmed defect.
- **Job cancellation.** `POST /api/commands/jobs/:id/cancel` and the dashboard
  both state that cancellation detaches the client; the handler remains the only
  authority on stopping backend work. `cancel()` marking `cancel_requested`
  without interrupting a handler is the documented contract.
- **Job retention.** The table targets 120 rows but evicts only terminal jobs.
  A table of 120 live jobs can exceed the target. This is a deliberate trade-off
  (never drop the only status record for running work) with HTTP rate limiting
  in front; no new regression was demonstrated.
- **Optional-task dependency probe.** The earlier suspicion was confirmed as the
  objective-terminal defect above, not a `plans.js` self-dependency. Numbered
  reads show PERIMETER depends on WALLS.

## Verification

| Stage | Command | Result |
|---|---|---|
| Root-cause inspection | read `refreshObjectiveProgress`, `fail`, `cancel`, `complete`; reproduce before fix | ACTIVE objective, terminal task, degraded entry |
| Pre-fix control (63.1) | `git archive fb1f1f3` into a temporary tree, add the property test, run it | FAIL — `ACTIVE` objective with every task terminal |
| Pre-fix control (63.2) | archive `fb1f1f3`, plant two six-crop plots | **18** leases left after success |
| Pre-fix control (63.4/63.5) | archive `fb1f1f3`, resolve a rescue / disconnect its responder | rescue map retained; no replanned responder |
| Independent behavioural tests | `node --test tests/optional-tasks.test.js tests/task-objective-invariant.test.js tests/farming.test.js tests/team.test.js` | pass |
| System-wide regression | `npm run validate` | PASSED — **696/696** tests, consistency 11/11 |
| Lint | `npm run lint` | PASSED — 227 files |
| Deployment contract | `npm run deploy:check` | 13/13 |
| Command coverage | `node scripts/command-audit.js` | 48/49 executed or help-audited, 0 failures |
| Secret scan | inside `npm run validate` | PASS — 291 files |
| Whitespace | `git diff --check` | clean |
| Performance check | `npm run perf:status` | p50 2 ms, p95 4 ms, max 4 ms vs 50 ms target |

The property test is intentionally deterministic: its PRNG is seeded by the
scenario number, so any failure names a reproducible scenario.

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
