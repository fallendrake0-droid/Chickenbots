# V6 Round 59 / Part 23 — retry ownership, worn armour, a real queue reset, and verified excavation

**Request:** continue the V6 defect hunt, find and fix grounded defects, verify the
result at every reachable level, and report what is fixed, what is not, and what
was actually executed.

**Branch:** `arena/de11bd2d-chickenbots`  
**Round baseline:** `4fa0809`  
**Implementation commit:** `f166f0f`  
**Live-simulator build:** `6.0.0+f166f0f.fd5d0bcf4738.2bca53ab9e96`  
**Live Paper server:** **UNVERIFIED** — the operator's Aternos server is not
reachable from this sandbox. Nothing below claims live Paper acceptance.

## Verdict

| Area | Result |
|---|---|
| Repository state | Clean after `f166f0f` |
| Unit/integration | **632/632 passed, 0 failed** (100.4 s) |
| Targeted regressions for this round | **97/97 passed** |
| Full validation | **PASSED** — secrets, lint, tests, schematics, consistency 10/10 |
| Command manifest | **13/13** |
| Command audit | **48/49 executed/help-audited, 0 failures** (`stop` skipped) |
| Deployment checks | **19/19 including a live local HTTP probe** |
| Simulator API | **PASSED** on build `f166f0f` |
| Browser UI execution | **NOT EXECUTED** — no headless browser in this sandbox; shell delivery and assets were checked over HTTP |
| Live Paper server | **NOT VERIFIED** — unreachable |

**Round classification: ACCEPTED WITH DOCUMENTED LIMITS.** Six grounded defects
were reproduced, fixed and regressed. Three lower-priority candidates remain
unfixed and are listed at the end with their evidence.

## 1. Repository and deployment identity

```
branch   arena/de11bd2d-chickenbots
baseline 4fa0809ba367bf1cb4e9bc8be3ad448f80f6b483
commit   f166f0f8794c9773ace314ecfb0025ff9b606e46
```

The running simulator advertises the same commit in three independent places:

- startup log: `dashboard build 6.0.0+f166f0f.fd5d0bcf4738.2bca53ab9e96`
- HTTP response header: `X-Chickenbots-Build: 6.0.0+f166f0f.fd5d0bcf4738.2bca53ab9e96`
- manifest body: `manifest.build.gitShort = "f166f0f"`

The frontend hash (`fd5d0bcf4738`) and backend hash (`2bca53ab9e96`) are
unchanged by this round, as expected: no browser asset changed.

## 2. Defects found and fixed

| ID | Priority | Area | One-line result |
|---|---|---|---|
| 59.1 | P1 | Task board retry | Reopening an objective now releases the old owner's task lock, resource locks and region before clearing ownership. |
| 59.2 | P1 | Survival armour | Armour score means **worn slots**, never carried spares; survival equips through the slot-aware adapter and stops re-equipping on every tick. |
| 59.3 | P1 | Join queue reset | `queue cooldown reset` and the dashboard reset now clear the authoritative `JoinScheduler`; the old pause and strike level cannot be copied back. |
| 59.4 | P2 | State-sync failure | A bot whose `summary()` throws releases its tree/ore/bed leases at the same transition that marks it disconnected. |
| 59.5 | P2 | Excavation completion | An executor that says `completed` while the independent verifier still finds target blocks is a retry, not a success. |
| 59.6 | P3 | Crafting-table placement | An unreachable table site aborts before `placeBlock`; the crafted table is retained. |

### 59.1 — A reopened objective handed out a lock it still held

**Reproduction before the fix:** create an objective with a task, claim the task
as `________`, fail it, then call `reopenObjective()`. The task returned to
`PENDING` with `claimedBy: null`, but the probe still reported
`locks: 1, regions: 1`. A second bot's `claim()` was rejected with:

```
region conflict with 10101000
```

**Root cause:** `reopenObjective()` reset status and ownership but did not call
the resource-release path used by `fail()`, `cancel()` and `release()`. The
`task:<id>` lock and the spatial region outlived the claim.

**Fix:** release the task lock, resource locks and region first; then clear the
old owner and attempts. After the fix the same probe reports `locks: 0,
regions: 0`, and `10101000` claims immediately.

**Regression:** `tests/team.test.js` — “reopening an objective releases the old
owner locks and region”.

### 59.2 — Carried armour was scored as worn, and worn armour was re-equipped every tick

This was two linked faults.

1. `RealBot.armorPoints()` summed the merged inventory. Mineflayer's `count()`
   includes equipped items, so a diamond chestplate carried as a spare looked
   identical to one worn on the torso. `MockBot.equipment.armor` had the same
   carried-versus-worn ambiguity.
2. `SurvivalController.equipArmour()` called `equipItem(name, slot)` per piece.
   That bypassed `equipArmor(pieces)`; on MockBot it hit the `hand` branch, and
   on a real server it asked the bot to equip already-worn gear repeatedly.

**Fix:**

- RealBot scores only slots 5–8 (head, torso, legs, feet), the Minecraft armour
  slot range; slot 45 stays offhand and is not armour.
- MockBot records `equipment.armorPieces` from `equipArmor()`, and
  `armorPoints()` scores those pieces only.
- Survival selects the best available piece per slot, calls `equipArmor()`
  once, reports only newly equipped pieces, and treats a piece already worn on
  the correct slot as `already` rather than an action.

**Evidence:** a MockBot with four iron pieces performs four `equip-armour`
actions and reports armour 15 on the first survival tick, then **zero** on the
second. A RealBot fixture with diamond helmet and chestplate both carried but
nothing worn scores 0; wearing only the helmet scores 3, not 11.

**Regression:** `tests/survival.test.js` and
`tests/realbot-verification.test.js`.

### 59.3 — The queue reset cleared mirrors, not the scheduler

`POST /api/queue/reset-cooldown` and `queue cooldown reset` set
`cooldownUntil`, `throttleStrikes` and `nextJoinAt` to null/zero. The next join
failure read the unchanged `JoinScheduler` and restored the old wait:

```
pause before reset   90 113 ms
pause after reset    still ~90 s
```

**Fix:** `JoinScheduler.reset({ at })` is now the single reset primitive. It
clears the cooldown, strike level, open episode and last wait, preserves
historical counters, and increments `resets`. `TeamRuntime.resetJoinCooldown()`
exposes it, and both the command and the HTTP route delegate to that method.
The updated HTTP route returns the scheduler snapshot instead of a partial
mirror.

**Evidence:** the probe observes `90 113 ms → 0 ms`; the first failure after
the reset waits the fresh base delay (~90 s), not the escalated delay. The
online command returns `{ok: true, cleared: {cooldownUntil, strikes, nextJoinAt,
scheduler}, scheduler}`.

**Regression:** `tests/runtime-safety.test.js` (scheduler and command) and
`tests/dashboard-status.test.js` (HTTP route).

### 59.4 — A failed state sync leaked leases

`_syncBots()` catches a thrown `bot.summary()`, marks the bot disconnected and
releases its tasks, but the catch path did not call `_releaseBotLeases()`.
A tree reservation owned by `________` survived the disconnect until its
180-second TTL.

**Fix:** the disconnect transition releases the bot's leases. Probe:
`reservations.holder('tree:4,4')` was `________`, then `null` after the failing
sync.

**Regression:** `tests/runtime-safety.test.js`.

### 59.5 — `completed` from the executor is not proof that the region is clear

`ExcavationExecutor.run()` deliberately returns `status: 'completed'` in
several non-empty cases (consecutive failures, inventory full, threat break).
`ExcavationManager.executeTask()` used to trust that status and return
`ok: true`. The task stayed `ACTIVE` and `CLAIMED` forever, so the retry path
never ran.

**Fix:** completion now requires both:

- executor status is not `stopped`/`error`, **and**
- `ExcavationVerifier.verifyRegion().complete` is true.

Incomplete verification — and `inventory-full` — returns `{ok: false,
executor, verification}`, fails the task with retry, and clears the bot's
assignment. A verified region still reports completion and emits
`EXCAVATION_PHASE_COMPLETE`. `_maybeFinish()` still requires every task to be
`COMPLETED` and the exhaustive verifier to pass.

**Evidence:** the regression executor ends with `status: completed` while one
target block remains; the task becomes `PENDING`, `claimedBy: null`, and
`lastError` matches `/verification found/i`.

**Regression:** `tests/excavation-exec.test.js`.

### 59.6 — Crafting-table placement ignored a failed route

`_ensureCraftingTable()` called `goTo(site)` without inspecting the result, then
called `placeBlock()` from an unknown position. This is the same class of bug
previously fixed in `ensureFurnace()`.

**Fix:** an unreachable site returns
`{ok: false, error: 'cannot reach the crafting-table site: no route'}` before
any placement. Probe: zero `placeBlock` calls, and the crafted table remains in
the inventory.

**Regression:** `tests/inventory-storage.test.js`.

## 3. Features exercised

| Feature | What was executed |
|---|---|
| Command registry | `commands.list()` → 49 commands, no name/alias collisions; manifest → 49 commands, 13 categories, revision `1c2dff7b6b7f` |
| Generated command UI | Manifest schema, subcommands, argument/option schema, availability, capabilities and confirm metadata read from the running server |
| Queue control | `/api/queue`, `POST /api/queue/reset-cooldown`, `queue cooldown reset`, fresh-first-strike unit probe |
| Fleet state | `/api/state` → 5 online / 5 ready / 5 total, leader `________`, event-loop p95 ≈ 20.3 ms, home `0,65,2` |
| Team and task board | Claim, fail, reopen, heartbeat, cancel, release; lock/region cleanup; second-bot claim |
| Survival | Food/health maintenance, armour selection, worn-only score, second-tick no-op |
| Inventory | Furnace/table/chest storage paths, unreachable crafting table, no placement after failure |
| Excavation | Executor summary, independent verifier, incomplete-region retry, verified-region completion |
| Runtime safety | State-sync exception cleanup, join scheduler escalation/reset/success |
| Deployment | Static 13/13, live HTTP 19/19, CSP, relative browser URLs, simulation mode |

## 4. Website result

The dashboard was restarted from `f166f0f` and probed over local HTTP:

```
GET /                              200 · 7 120 bytes · title “Chickenbots · Operations”
                                       CSP present; X-Chickenbots-Build f166f0f
GET /api/state                     200 · 5/5/5 bots · home 0,65,2 · library 10 000
GET /api/commands/manifest         200 · 49 commands · build f166f0f
                                       queue usage:
                                       queue <status|retry <bot|all>|cooldown reset>
GET /api/queue                     200 · cooldown null · strikes 0 · 5 bots
POST /api/queue/reset-cooldown     200 · ok true
                                       cleared cooldownUntil, strikes, nextJoinAt, scheduler
                                       scheduler remainingMs 0, strikes 0
POST /api/command {name: status}   200 · ok true · 5 bots · 2 ms
GET /js/app.js                     200 · no localhost/127.0.0.1 references
```

The queue reset is a real generated page control, not a test-only route:

- `src/dashboard/public/js/pages/system.js` renders
  `data-queue-action="reset-cooldown"`.
- `src/dashboard/public/js/app.js` handles the action and calls
  `runQueueAction('reset-cooldown')`.
- `src/dashboard/public/js/store.js` sends it through `api.queueAction()`.
- `src/dashboard/server.js` handles `POST /api/queue/reset-cooldown`.

**Limit:** no browser engine is installed, so this is shell/asset/API evidence,
not a clicked-button E2E run. DOM behaviour is covered by the existing
dashboard tests; the browser interaction itself is not claimed.

## 5. External research

Only `minecraft.wiki` was reachable and used:

- <https://minecraft.wiki/w/Armor> — armour points; a full diamond set is 20
  points and each point is 4% damage reduction. This matches the simulator's
  observed 20 for four diamond pieces.
- <https://minecraft.wiki/w/Player_Inventory> — the player inventory layout:
  slots 5–8 are head/torso/legs/feet and slot 45 is offhand. This is why
  `RealBot.armorPoints()` reads exactly 5–8 and excludes 45.

The adapter contract was then verified against the repository's RealBot and
MockBot fixtures, not assumed from the wiki alone.

## 6. Verification passes

### Pass 1 — unit and integration

```
npm test
# tests 632
# pass 632
# fail 0
# duration_ms 100395
```

Round-specific selection:

```
node --test tests/team.test.js tests/survival.test.js \
  tests/inventory-storage.test.js tests/runtime-safety.test.js \
  tests/excavation-exec.test.js tests/dashboard-status.test.js
# tests 97
# pass 97
# fail 0
```

### Pass 2 — static contracts and repository gates

```
npm run validate
PASS secret leak check
PASS lint
PASS tests
PASS schematics validation
PASS consistency (10/10)
VALIDATION PASSED
```

Supporting evidence:

- `check:secrets` — 274 tracked files, no leaked values.
- `lint` — 218 files, no errors.
- consistency — five fixed usernames, default server
  `EmpiSMP.aternos.me:32990`, AI disabled/keyless, PvE on, PvP explicit,
  10 000 unique designs, 25 required source files, 37/37 dashboard pages,
  149 source files free of success placeholders.
- `test:manifest` — 13/13.
- `commands:audit` — 48/49 executed or help-audited, 0 failures
  (`stop` is the deliberate skip).
- `deploy:check` without a URL — 13/13.

### Pass 3 — running process over HTTP

```
node scripts/deploy-check.js --url http://127.0.0.1:4180
19/19 checks passed
```

Included: live health, five bots, construction state, 49 command families,
manifest schema/revision/build identity, generated interfaces, V6 shell, and
the “browser assets do not call localhost” check.

The same process answered all six probes in §4 and showed five bots with
`armorPoints: 20` each — the expected full-diamond score, now derived from
worn pieces.

### Final audit

- `git diff --check` — clean.
- no `TODO`/`FIXME` markers in `src/` or `tests/` (only the lint scripts that
  search for them).
- no secrets in the diff; `check:secrets` passed.
- clean working tree after `f166f0f`.
- no command contract changed: `queue` already existed; only its implementation
  and dashboard route changed. Manifest remains 49 commands.
- no test was deleted or skipped to make the suite pass.

## 7. Remaining defects and limits

These are real observations from this round that were **not** fixed. They are
documented rather than closed silently.

| Candidate | Evidence | Why not fixed |
|---|---|---|
| Farm lease TTL accumulation | Five synthetic plant/harvest rounds grew leases `18 → 35 → 53 → 71 → 87`; harvest releases `crop:` but the 600-second `farm:` plot lease remains for the plot owner. | Bounded by TTL and reentrant for the same owner; changing it would alter intentional plot ownership. Not a correctness defect. |
| No fleet-wide combat target lease | Combat locks are per team/role with a target token and range re-validation; two independent work paths can still select the same entity. | Requires a new cross-controller lease protocol; the current token plus range check prevents the known stale-target bug but not duplicate damage. |
| Container opens are not fleet-serialised | `openContainer()` relies on the server's per-player container state; two bots can contend for the same chest and receive transient failures. | A fleet-wide container lock changes throughput semantics and needs its own contention policy. |
| Browser E2E not executed | No Chromium/Playwright in the sandbox. | Static shell, CSP, asset URLs, API responses and unit DOM tests pass; claiming a clicked-button browser test would be false. |
| Live Paper not verified | `EmpiSMP.aternos.me:32990` is unreachable from this sandbox. | Cannot be closed from here. Every “fixed” claim is unit/simulator/local-HTTP only. |

## 8. Files changed

```
BUG_LEDGER.md                    +22
V6_ROUND_59_REPORT.md            this report
src/actions/inventory.js          +6/-1
src/actions/survival.js          +27/-2
src/bot/joinScheduler.js         +21
src/bot/mockBot.js               +33/-5
src/bot/realBot.js               +23/-2
src/commands/index.js             +1
src/dashboard/server.js          +18/-5
src/excavate/manager.js          +19/-4
src/runtime.js                   +23
src/team/taskBoard.js             +5
tests/dashboard-status.test.js    +4
tests/excavation-exec.test.js    +32
tests/inventory-storage.test.js  +18
tests/realbot-verification.test.js +11
tests/runtime-safety.test.js     +50
tests/survival.test.js           +19
tests/team.test.js               +26
```

## 9. Honest close

- Six defects were reproduced with a failing probe before their fix, and each
  has a regression test.
- The full suite and all repository gates pass on the committed tree.
- The simulator serves the committed build and its queue reset, manifest,
  status and shell endpoints answer correctly.
- The website was not clicked in a real browser in this sandbox.
- The live Minecraft server was not reached, so no claim is made that these
  fixes behave identically on Paper.
