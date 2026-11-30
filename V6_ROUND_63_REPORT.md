# V6 Round 63 — objective terminal state and command/job audit

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `fb1f1f3` (`fix(reliability): harden concurrent world scans, polling and teamwork`)
**Version:** `6.1.0` (unchanged; unreleased post-6.1 hardening)
**Tag state:** `v6.1.0` remains on `9bc9d02`; HEAD is intentionally untagged
**Evidence boundary:** unit tests and static inspection only. No live Paper
server and no browser engine were available. Nothing in this report is a live
Minecraft or browser acceptance claim.

## Bug fixed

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
| Pre-fix control | `git archive fb1f1f3` into a temporary tree, add the new property test, run it | FAIL — `ACTIVE` objective with every task terminal (reproduces 63.1) |
| Independent behavioural tests | `node --test tests/optional-tasks.test.js tests/task-objective-invariant.test.js` | 9/9 pass |
| System-wide regression | `npm run validate` | PASSED — **692/692** tests, consistency 11/11 |
| Lint | `npm run lint` | PASSED — 227 files |
| Deployment contract | `npm run deploy:check` | 13/13 |
| Command coverage | `node scripts/command-audit.js` | 48/49 executed or help-audited, 0 failures |
| Secret scan | inside `npm run validate` | PASS — 291 files |
| Whitespace | `git diff --check` | clean |
| Performance check | `npm run perf:status` | p50 2 ms, p95 3 ms, max 3 ms vs 50 ms target |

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
