# V6 Round 68 — expired claims, terminal progress and lock waiter cleanup

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `7f5eb9b` (`docs: record round 67 memory and storage fixes`)
**Version:** `6.1.0` (unchanged; unreleased post-6.1 hardening)
**Tag state:** `v6.1.0` remains on `9bc9d02`; HEAD is intentionally untagged
**Evidence boundary:** unit tests and deterministic simulation only. No live
Paper server and no browser engine were available. Nothing here is a live
Minecraft or browser acceptance claim.

## Bugs fixed

### 68.1 — re-claiming an expired lease returned dead ownership

**Identification.** A task was claimed with a 1000 ms TTL. After 1500 ms the
same bot called `claim()` again. It returned `{ok: true, already: true}` but
left `claimExpiresAt` in the past; the next `expire()` released the task and
returned it to `PENDING`. The caller had just been told it still owned the work.

**Impact.** A repeated operator/coordinator claim after a slow action could pass
ownership validation and then lose the task at the next sweep. Another bot could
claim it while the first was still acting, producing duplicate work. Resource
locks and regions were also not renewed by the idempotent branch.

**Root cause.** The same-owner idempotent path returned before calling
`heartbeat()`. `heartbeat()` was the only path that renewed the claim, locks and
region TTLs.

**Fix.** Call `heartbeat()` in the idempotent branch and report
`renewed: true`. A successful repeated claim now always leaves a live lease.

**Regression test.** `tests/team.test.js` — an expired re-claim renews the
expiry, survives `expire()` with zero releases, and keeps the owner.

### 68.2 — late progress rewrote terminal task units

**Identification.** A completed three-unit task at `3/3` accepted
`updateProgress({current: 0})` and displayed `0/3` while remaining `COMPLETED`.
A cancelled task likewise accepted new current and target values.

**Impact.** Completion evidence and audit history could be contradicted by a
late action result. The dashboard and objective progress no longer agreed with
the verified completion. This is an audit/state-integrity defect; the task was
not resurrected, but its recorded work was corrupted.

**Root cause.** `updateProgress()` lacked the terminal-state guard that
`complete`, `fail`, `cancel`, `start` and `heartbeat` already use. Excavation
checked terminal state before calling it, but `BotActions` and the builder did
not.

**Fix.** Return a terminal task unchanged and skip objective refresh. The guard
covers `COMPLETED`, `FAILED` and `CANCELLED`.

**Regression test.** `tests/team.test.js` — late calls on completed and
cancelled tasks leave units and target untouched.

### 68.3 — expired locks retained their waiter entries

**Identification.** Bot A held `chest:stale`; bot B's acquire was rejected and
B was recorded as a waiter. After A's lock expired, `expire()` removed the lock
but kept `waiters.get('chest:stale')` containing B. The entry had no remaining
holder relationship and no path removed it unless B later acquired the same key.

**Impact.** Every contended lock name whose holder timed out could retain a
wait-table key and owner set for the rest of the process. Long-running fleets
with changing task/crop/bed keys accumulate this state, and `detectDeadlocks()`
still iterates it.

**Root cause.** The lock-expiry loop deleted from `this.locks` only. Waiters were
cleared by successful acquisition or task release, neither of which occurs if
the holder disappears.

**Fix.** Delete the matching wait-table entry when its holder's lock expires.

**Regression test.** `tests/team.test.js` — an expired contended lock removes
both the lock and its waiter set.

## Audit items examined, not filed

- `TaskBoard.cancel()` leaves `claimedAt`/`claimExpiresAt` on the terminal row.
  Status gates every live-ownership path and the terminal progress guard now
  prevents unit changes; no stale assignment was reproduced.
- `TaskBoard.updateProgress()` still accepts an explicitly supplied target from
  a non-owner while the task is live. The board's stated contract does not
  identify an owner for progress reports, and callers use it for planner-owned
  unit changes; not changed without a failing owner-sensitive path.
- `TeamCoordinator.setDisconnected()` can emit a second disconnect event when
  called twice. The runtime calls it on one disconnect transition; no duplicate
  real transition was reproduced, unlike the reconnect duplicate fixed in 66.3.
- `CommandRegistry.execute()` still strips `confirm` tokens globally. The
  terminal grammar relies on non-trailing placement and no registered handler
  consumes a literal `confirm` value; this remains a grammar decision rather
  than a demonstrated defect.

## Verification

| Stage | Command | Result |
|---|---|---|
| Root-cause inspection | read `TaskBoard.claim`, `updateProgress`, `expire`, `heartbeat`, `detectDeadlocks` | all three behaviours reproduced |
| Pre-fix control | `git archive 7f5eb9b`, copy the changed test file, symlink `node_modules`, run | **43/46**, three failing tests (68.1–68.3) |
| Targeted post-fix tests | `node --test tests/team.test.js` | **46/46 pass** |
| Full suite | `npm test` | **714/714**, 0 fail |
| System-wide regression | `npm run validate` | PASSED — 714/714, consistency 11/11 |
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
