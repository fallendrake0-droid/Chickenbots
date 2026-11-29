# V6 Round 60 / Part 23 — stopped excavations release ownership, and the documentation tells the truth

**Request:** continue the permanent V6 engineering directive: inspect the current
repository, find and fix grounded defects, test the tests, verify the connected
systems and report exactly what was executed.

**Branch:** `arena/de11bd2d-chickenbots`
- **Round baseline:** `34ac827`
- **Implementation commit:** `3d4be34`
- **Live-simulator build:** `6.0.0+3d4be34.fd5d0bcf4738.25bac42a758c`
- **Live Paper server:** **UNVERIFIED** — `EmpiSMP.aternos.me:32990` is not
  reachable from this sandbox. Nothing below claims live-server acceptance.

## Verdict

| Area | Result |
|---|---|
| Repository state | Clean after `3d4be34` |
| Unit/integration | **640/640 passed, 0 failed** (102.4 s) |
| Round-specific excavation tests | **16/16 passed** |
| Documentation regression tests | **2/2 passed** |
| Full validation | **PASSED** — secrets, lint, tests, schematics, consistency 10/10 |
| Command manifest | **13/13** |
| Command audit | **48/49**, 0 failures (`stop` deliberately skipped) |
| Deployment checks | **19/19 including live local HTTP** |
| Live local excavation workflow | **preview → start → stop: 4 ACTIVE / 4 locks → 4 CANCELLED / 0 locks** |
| Browser UI execution | **NOT EXECUTED** — no browser engine in this sandbox |
| Live Paper server | **NOT VERIFIED** — unreachable |

**Round classification: ACCEPTED WITH DOCUMENTED LIMITS.** Seven grounded
defects were fixed. The stop test changed a six-property failure into zero
locks, zero regions, zero claims and idle owners. The remaining limits are
listed in §8.

## 1. Repository

```
branch   arena/de11bd2d-chickenbots
baseline 34ac827
commit   3d4be34
remote   origin/arena/de11bd2d-chickenbots
```

The running simulator reports the same commit through its startup log,
`X-Chickenbots-Build` and the command manifest. No dependency, package script or
browser asset changed this round.

## 2. Bugs found and fixed

| ID | Severity | Area | Evidence and root cause | Fix |
|---|---|---|---|---|
| 60.1 | P1 | Excavation stop | Start a four-region excavation, then stop it before workers begin: board stayed `ACTIVE ×4`, `locks 4`, `regions 4`, `claims 4`, assignments still present. `stop()` only touched executors that existed and used `release()` instead of cancelling. | Cancel every non-terminal region, release its task lock/region, clear matching assignments and the `activeExcavation` fact. |
| 60.2 | P2 | Control scope | `pause`, `resume` and `stop` iterated the manager-wide executor map, so one site's control also paused/stopped another site's workers. | Filter executors by the requested excavation's task ids. |
| 60.3 | P1 | Execution ownership | `executeTask()` accepted a stale task object after its claim expired, was preempted or was cancelled; it could dig for a bot that no longer owned the task. | Refuse terminal, unclaimed and foreign-owned board tasks before creating an executor. |
| 60.4 | P1 | False success | If ownership changed during a long run, `board.complete()` returned `completed by non-owner` but `executeTask()` still returned `ok: true` and broadcast phase completion. | Re-check live ownership, reject the result, keep the new owner's task, clear only the stale assignment. |
| 60.5 | P2 | Paused excavation | A paused site still navigated the bot and carved its access staircase before the first pause check because setup ran before `_waitIfPaused()`. | Wait before carving, again before the layer walk; resume completes normally. |
| 60.6 | P2 | Verifier exception | A block read that threw during verification rejected `executeTask()` and left the task `ACTIVE`/`CLAIMED` forever. | Turn the throw into the normal retry failure, clear the stale assignment, record `verification_error`; final verification ends `INCOMPLETE`, not `VERIFYING`. |
| 60.7 | P2 | Documentation truth | README opened with “Ten autonomous Minecraft bots”, listed five retired usernames as the fixed roster, rotated “ten accounts”, and `.mc-auth.example.json` contained all ten old names while `config.BOT_NAMES` is five. | Publish exactly the five configured names; mark ten-bot chunk measurements as historical. |

### 60.1 — the stop leak, before and after

Before the fix, a probe on a fresh 16 × 4 × 16 excavation reported:

```
started true tasks 4 assignments 10101000,01010100,11001100,00110000
task states ACTIVE ×4
locks 4 regions 4 claims 4
stop true
task states ACTIVE ×4          ← unchanged
locks 4 regions 4 claims 4    ← unchanged
```

After the fix, the same probe reports:

```
stop true
task states CANCELLED ×4
locks 0 regions 0 claims 0
assignments []
activeExcavation null
roles ________=COORDINATOR, other four = IDLE
activeObjectives 0
```

The regression test asserts every one of those properties, not only the
`STOPPED` label.

### 60.4 — completion is not permission

The adversarial test forces a second bot to `claim(..., { force: true })` while
a fake executor is running and makes the region verifier report `complete`.
The old code would return `ok: true`. The fixed code returns:

```
task completion rejected: not owner
```

and leaves the task owned by the preempting bot, not `COMPLETED`. This is the
difference between “the blocks disappeared” and “this bot was allowed to
complete this task”.

## 3. Features and fixes tested

| Feature | Method | Result | Evidence level |
|---|---|---|---|
| Stop with no executor | Unit probe + regression | 4 tasks → CANCELLED; 0 locks/regions/claims; assignments cleared | Simulation |
| Scoped pause/resume/stop | Fake executor isolation | Own executor receives all three; foreign executor untouched | Unit |
| Stale/foreign/unclaimed task | Adversarial execution | Refused before any world change | Simulation |
| Lost-claim completion | Forced preemption + fake verified region | `ok:false`; other owner keeps task; stale assignment cleared | Simulation |
| Paused work | 120 ms paused executor probe | 0 moves, 0 attempts, position unchanged; resume digs and verifies | Simulation |
| Verifier exception | Thrown `verifyRegion` | Task PENDING, claim released, one fewer lock/region, reason recorded | Fault injection |
| README roster | Exact parse of roster block | Equals `BOT_NAMES` (five) | Static |
| Credential example | JSON key comparison | Exactly the five configured accounts | Static |
| Live excavation workflow | Dashboard API preview/start/stop | 4 ACTIVE/4 locks → 4 CANCELLED/0 locks | Local HTTP |
| Dashboard build and command surface | `/api/state`, manifest, deploy check | 49 commands, 5/5 bots, 19/19 checks | Local HTTP |

## 4. Website

No browser asset, route or command contract changed. The changes are backend
semantics and documentation, so the website already exposes the corrected
behaviour.

Verified against the fresh process:

```
GET /                              200 · V6 shell · CSP · build 3d4be34
GET /api/state                     200 · five bots · construction projects 2
GET /api/commands/manifest         200 · 49 commands · revision 1c2dff7b6b7f
GET /js/app.js                     200 · no localhost/127.0.0.1 references
POST /api/command excavate preview at 20 58 20 8 8 2
                                   200 · preview-1 · 128 blocks
POST /api/command excavate start preview-1, confirm
                                   200 · 4 region tasks
GET /api/state                     tasks: 4 ACTIVE, 4 locks, 4 regions, 4 claims
POST /api/command excavate stop   200 · STOPPED
GET /api/state                     tasks: 4 CANCELLED, 0 locks, 0 regions, 0 claims
```

`npm run deploy:check -- --url http://127.0.0.1:4180` passed **19/19**,
including five bots, 49 command families, manifest build identity, generated
command interfaces and the absence of localhost calls in browser assets.

**Limit:** no Chromium/Playwright is available, so this is not a clicked-button
browser test. DOM behaviour remains covered by the existing dashboard tests;
browser E2E is not claimed.

## 5. External research

Inspected:

- <https://github.com/PrismarineJS/mineflayer> — API surface for
  `bot.blockAt`, digging, stopping, containers and inventory.
- <https://github.com/PrismarineJS/mineflayer-pathfinder> — current lifecycle
  design: one in-flight plan, reject a superseded walk, stop planning once the
  walk is gone, and do not treat a planned route as a completed walk.
- The upstream licence endpoints: both projects are **MIT** (verified through
  the GitHub API).

**Adopted:** the lifecycle invariant that a cancelled/preempted operation must
not be allowed to complete or broadcast success; no upstream source was copied.
The implementation lives in Chickenbots' own `TaskBoard`/`ExcavationManager`
contracts, so there is no new licence obligation.

**Rejected:** importing an external queue or task framework for this fix. The
defect was missing ownership cleanup in the existing coordinator, not a missing
scheduler. Adding a dependency would enlarge the runtime without addressing the
fault.

## 6. Quality assurance

### Pass 1 — functional implementation

```
npm test
# tests 640
# pass 640
# fail 0
# duration_ms 102363

node --test tests/excavation-exec.test.js
# tests 16
# pass 16
# fail 0

node --test tests/readme-consistency.test.js
# tests 2
# pass 2
# fail 0
```

### Pass 2 — adversarial and fault-injection review

- Forced claim preemption during a completion.
- Foreign-owned, cancelled and unclaimed task execution.
- Thrown region verifier.
- Pause before any movement or dig.
- Stop before any executor exists.
- Stop with a foreign executor present.
- README roster and credential key equality.
- All adversarial tests assert world state, board state or exact ownership; none
  is a “function exists” assertion.

### Pass 3 — cross-system integration

- Full `TaskBoard`/`TeamCoordinator`/`ExcavationManager` path.
- Live dashboard command path through preview → start → stop.
- `/api/state` before/after stop.
- Deploy check with live URL.
- Performance state snapshot: p50 2 ms, p95 3 ms, max 3 ms; `pass:true`,
  target 50 ms.

### Pass 4 — repository-wide final audit

```
npm run validate
PASS secret leak check
PASS lint (219 files)
PASS tests
PASS schematics validation
PASS consistency (10/10)
VALIDATION PASSED

npm run test:manifest      13/13
npm run commands:audit     48/49 executed/help-audited, 0 failures
npm run check:secrets      276 tracked files, no leaked values
npm run deploy:check       19/19 with live URL
```

Additional audit:

- `git diff --check` clean.
- No `TODO`/`FIXME`/`HACK`/`PLACEHOLDER` added.
- No old roster usernames remain outside historical reports and one
  deliberately flexible MockBot test fixture.
- README, `.mc-auth.example.json` and `config.BOT_NAMES` now agree on five.
- No browser asset changed; frontend hash stayed `fd5d0bcf4738`.
- Backend hash changed to `25bac42a758c` because the excavation manager and
  executor changed.

## 7. Files changed

```
.mc-auth.example.json               remove five retired accounts
README.md                           five-bot opening/roster/credential note
BUG_LEDGER.md                       Round 60 rows 60.1–60.7
src/excavate/executor.js            pause before setup
src/excavate/manager.js             scoped stop/pause, ownership, completion, verifier error
tests/excavation-exec.test.js       +6 adversarial regressions
tests/readme-consistency.test.js    new roster/credential consistency tests
```

## 8. Remaining defects and unverified limits

| Item | Status / reason |
|---|---|
| Multi-excavation per-bot assignment | `TeamCoordinator.assignments` has one slot per bot. Pause/stop are now scoped, but two simultaneously active excavations still compete for that one assignment slot. Not fixed; needs a multi-assignment coordinator design and is outside this round's stop leak. |
| `BUG-27-10` live event-loop blocks | OPEN. No live server is available; simulator snapshot is 2/3/3 ms. |
| Fleet-wide combat target lease | OPEN candidate from Round 59; token + range check prevents stale targets but not duplicate damage. |
| Container opens are not fleet-serialised | OPEN candidate; server-authoritative state, transient contention remains. |
| Farm plot-lease TTL growth | Bounded 600 s ownership retention, reentrant for the same owner; documented, not classified as a correctness defect. |
| Browser E2E | NOT EXECUTED; no browser engine. |
| Live Paper acceptance | NOT VERIFIED; Aternos host unreachable. |

## 9. Honest close

- The stop defect was reproduced before the fix and the same probe now reports
  cancelled ownership rather than a stopped label over live locks.
- Six adversarial excavation tests exercise failure states, not happy paths.
- Documentation is enforced by a test that compares README and credential keys
  to the configured roster.
- The full suite and all repository gates pass on the committed tree.
- The simulator serves the committed build and the live API path changed board
  state from 4 ACTIVE/4 locks to 4 CANCELLED/0 locks.
- The website was not clicked in a browser, and the live Minecraft server was
  not reached. Those evidence levels remain unclaimed.
