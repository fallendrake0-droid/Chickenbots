# Chickenbots V6.1 — Round 61 report

**Verdict:** V6.1 is implemented and passes the local release gates. It is a
bug-fix release, not a feature release. Live Minecraft acceptance and browser E2E
were not possible in this environment and are not claimed.

## Repository

- Branch: `arena/de11bd2d-chickenbots`
- Base for this round: `8f8b6df` (remote head at start)
- Product version: `6.1.0`
- Release tag: `v6.1.0` (created on the Round 61 commit)
- No dependency was added, removed or upgraded.
- No force-push, reset or history rewrite was used.

## What changed

### Excavation

1. **61.1 — a second active excavation is refused.** The team coordinator has one
   assignment slot per bot. A second `start()` overwrote that slot while the
   first site's tasks remained `ACTIVE`, so the first site silently lost its
   workers. The manager now returns `EXCAVATION_ACTIVE` with the live site and
   does not mutate the preview or the first assignment.
2. **61.3 — verification uses the right world.** Plans record their dimension
   and source bot. Work is refused if the worker's known dimension differs.
   Completion verification and the manual verify action prefer the source,
   worker or supervisor in that dimension; if only a wrong-dimension bot is
   attached, verification fails honestly instead of reading another world.
3. **61.4 — disconnect reassignment is scoped.** The repair path passes the
   excavation id instead of re-resolving "the newest active site".
4. **61.5 — an INCOMPLETE site cannot wedge the fleet.** Only live
   `ACTIVE`/`PAUSED`/`VERIFYING` sites refuse a new start. A finished
   `INCOMPLETE` verification report no longer requires a separate stop command.
5. Round 60's stop/ownership/verifier fixes remain covered by the same suite.

### Navigation

6. **61.2 — equal-priority task stealing is blocked.** `MotionArbiter` rejected
   only strictly lower priority, so a second independent `task` request silently
   replaced an active task path. A different owner at `routine`/`task` priority
   is now refused; the same owner may refresh follow/escort; operator and
   emergency claims keep equal-priority pre-emption.

### Release identity

7. `package.json`, root entries of `package-lock.json`, terminal usage, branding
   tagline, README title/current-release line, `CHANGELOG.md`,
   `V6_1_RELEASE_NOTES.md` and the runtime build identity all report `6.1.0`.
8. Added `tests/version-consistency.test.js` and a release-version consistency
   step to `npm run validate`; `deploy:check` now asserts the README and package
   versions agree.
9. Fixed the outdated test title that still said "ten bots" for a five-bot
   excavation.

## Regression tests added

| Test | Proves |
|---|---|
| second active excavation refused | First site's task ids and four `ACTIVE` tasks are unchanged |
| INCOMPLETE site followed by a start | A finished failed-verification report does not block new work |
| plan dimension recorded | Preview/start expose the measured world and source bot |
| wrong-dimension worker refused | No executor is created and the board task stays `ACTIVE` |
| whole-site verification skips wrong dimension | A first-attached Nether adapter is not used for an Overworld site |
| manual verification refuses wrong dimension | `verify` reports `no attached bot in overworld` |
| equal-priority movement collision | Different task blocked; same owner refresh and operator pre-emption allowed |
| RealBot task collision | The second task never reaches pathfinder and the first completes |
| version agreement | Package, lockfile, banner, README, changelog, notes and build identity |

The excavation file now has **21 tests** (was 16); connection lifecycle has 40;
the suite total is **649**.

## Gate results

| Gate | Result |
|---|---|
| `npm test` | **649/649 pass**, 0 fail |
| `npm run validate` | **PASSED** — secrets, lint, tests, schematics, consistency 11/11 |
| `npm run lint` | **PASSED**, 220 files |
| `npm run check:secrets` | **PASSED**, 282 tracked files |
| `npm run test:manifest` | **13/13** |
| `npm run commands:audit` | **48/49**, 0 failures, 1 skipped (`stop`) |
| `npm run deploy:check -- --url http://127.0.0.1:4180` | **19/19** |
| `npm run perf:status` | p50 **2 ms**, p95 **4 ms**, max **4 ms**, `pass: true`, target 50 ms |
| `git diff --check` | clean |

One earlier `npm run validate` attempt exited with one failed step but the log was
not retained; the immediately repeated full validation and two standalone full
suite runs passed 649/649. No reproducible defect was found. This is recorded as
an unexplained transient, not as a proven fix.

## Live local evidence

Build served by the restarted simulator: appVersion **6.1.0**, frontend hash
`fd5d0bcf4738`, backend hash `a300e4173873`. The short git component reported
during the run was `eb21f85`; committing this report changes only the short git
component, not the frontend/backend hashes. The durable release identity is the
version `6.1.0` and the tag `v6.1.0`.

Scripted local HTTP run at `http://127.0.0.1:4180`:

- `excavate preview at 230 58 230 8 8 2` → `preview-1`;
- `excavate start preview-1` + confirmation → `excavation-2-e89e`, four
  `ACTIVE` tasks, 4 locks, 4 regions;
- `excavate preview at 250 58 250 4 4 2` → `preview-2`; starting it returned
  **false**, code `EXCAVATION_ACTIVE`, and the original site still had four
  `ACTIVE` tasks and four regions (5 locks at that instant: 4 excavation + 1
  unrelated autonomous task);
- `excavate stop` → **true**, all four board tasks `CANCELLED`, 0 regions and
  0 claims. One unrelated autonomous lock was still transient at the instant of
  the stop and had released when polled immediately afterwards.

`deploy:check` against the same process: **19/19**. Health, five bots, 49 command
families, manifest revision `1c2dff7b6b7f`, generated interfaces and the shell
all answered.

## Audit outcome

`V6_1_AUDIT.md` records the full checklist. The important boundaries:

- command/API/website parity: static wiring + local HTTP, **no browser clicks**;
- pathfinding: unit/real-bot fake-adapter evidence, **no live water/lava/door or
  entity-collision run**;
- sleep/farming/building/excavation: unit and deterministic simulation, **no
  real server acceptance**;
- reconnect: unit state-machine/scheduler evidence, **no live reconnect loop**;
- performance: simulator p50/p95, **no live event-loop evidence**;
- fleet-wide combat target lease and container serialisation remain **not
  implemented**, listed in `V7_FEATURE_BACKLOG.md`;
- `BUG-27-10` remains **OPEN**.

## Files changed

- `package.json`, `package-lock.json`
- `README.md`, `CHANGELOG.md`, `V6_1_RELEASE_NOTES.md`, `V6_1_AUDIT.md`,
  `V7_FEATURE_BACKLOG.md`, `BUG_LEDGER.md`, this report
- `src/branding.js`, `src/index.js`, `src/cli.js`
- `src/navigation/arbiter.js`
- `src/excavate/manager.js`
- `scripts/deploy-check.js`, `scripts/validate-all.js`
- `tests/excavation-exec.test.js`, `tests/navigation-path.test.js`,
  `tests/connection-lifecycle.test.js`, `tests/readme-consistency.test.js`,
  `tests/version-consistency.test.js`

## Remaining defects and limits

1. **No live Paper server**: `EmpiSMP.aternos.me:32990` was unreachable. No live
   Minecraft action, sleep, combat, reconnect or anti-cheat compatibility is
   claimed.
2. **No browser E2E**: no browser engine is installed. Website verification is
   static/HTTP only.
3. **Multi-site excavation is refused**, not supported. Per-bot multi-assignment
   is V7.0 work.
4. **Fleet-wide combat target leasing is not implemented.** The existing
   coordinator has focus roles and locks but no duplicate-damage lease.
5. **Container access is not fleet-serialised.**
6. **`BUG-27-10` remains OPEN** for live event-loop blocking.
7. **One transient validation failure was not reproduced**; evidence is recorded
   above rather than hidden.
8. The release date in the docs follows the user's local date (2026-11-22); the
   sandbox/git clock reports 2026-11-29. This is a clock discrepancy, not a code
   change.

## Honest close

V6.1 fixes the defects listed above and makes the release identity consistent.
It does not prove live Minecraft behaviour, does not add V7.0 features and does
not claim that every bug in the repository is closed.
