# Chickenbots V6 — bug ledger

**Branch:** `arena/de11bd2d-chickenbots`
**Baseline:** `00c3dc9`
**Scope:** platform-compatibility/auth/connection/command audit pass
**Evidence boundary:** no live server was reachable from this sandbox. A status
of `FIXED` means the code path and regression tests were executed here, not that
a live server accepted it.

| ID | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test | Status |
|---|---|---|---|---|---|---|---|
| BUG-27-01 | P0 | Auth sender | One `/login` could be re-sent every ~250–4000 ms until the timeout | `_sendAuthCommand` armed an open-ended retry interval | Attempts are capped by the profile (2 for AuthMe/SimpleAuth, 3 legacy generic, never above 5) | `auth attempts are bounded by the profile` | FIXED (unit) |
| BUG-27-02 | P0 | Auth architecture | Every profile was hard-locked to `disabled`; operators could not select offline/microsoft/AuthMe/SimpleAuth | One legacy boolean and a validation rule that rejected all auth | Added explicit `MC_AUTH_PROFILE` profiles with validation; default remains `none` | `auth profiles are explicit...`, config profile test | FIXED (unit) |
| BUG-27-03 | P0 | Auth challenge | A configured profile would have sent a password on spawn without proving the server asked | No challenge gate; prompt text only raised a manual flag when auth was off | `_waitForAuthChallenge` blocks until the server prompt; no prompt returns `AUTH_PROMPT_TIMEOUT` with no command sent | `authme waits for a real challenge...` | FIXED (unit) |
| BUG-27-04 | P1 | Credentials | Only one fleet-wide password existed; per-bot passwords could leak through chat/errors, including a server echo of `/login secret` | Single global `loginPassword`; redaction only knew global values; auth failure stored raw server text | Added ignored `.mc-auth.json` loader, per-bot credentials, and redaction of every stored auth reply | `per-bot credentials are redacted...`; echoed-command test | FIXED (unit) |
| BUG-27-05 | P1 | Kick classification | Bans, whitelist, duplicate login, movement, version, auth, full and network errors were collapsed into generic/operator/protocol | `classifyKick` had four broad branches | Explicit categories with retry/pause policy and labels | classifier assertions in `audit-regressions` | FIXED (unit) |
| BUG-27-06 | P1 | Movement diagnostics | A movement kick logged “set MC_VERSION”, although version 26.1/protocol 775 was already validated | Historical warning assumed a version mismatch | Logs generation, movement owner/priority and version; states it is not a version guess | source audit; movement tests | FIXED (code) |
| BUG-27-07 | P1 | Plugin compatibility | No capability report existed; a guessed plugin list could have been mistaken for detection | No adapter/capability layer | Added conservative detector: brand/protocol/prompt are evidence; Via/Geyser/Floodgate/anti-cheat stay UNKNOWN unless exposed | `capability detection never guesses...` | FIXED (unit) |
| BUG-27-08 | P1 | Manual auth | A `manual` profile would have failed the connect path or been reported ready | Auth had only “send” or “disabled” outcomes | Added a pending auth result; the spawned socket stays open, gameplay is gated, no reconnect loop | `manual auth stays pending...` | FIXED (unit) |
| BUG-27-15 | P1 | Movement retries | Repeated `invalid_player_movement` kicks could reopen the join queue forever | Movement was categorised as retryable with no strike limit | Three consecutive movement rejections across sessions pause retries until an explicit dashboard reconnect; a ready session clears the count | `three consecutive movement rejections...` | FIXED (unit) |
| BUG-27-16 | P1 | Registration | A `not registered` login reply could auto-send `/register` even when registration was disabled | The recovery branch ignored the registration flag | Auto-create now requires `MC_AUTH_REGISTRATION_ENABLED`; otherwise the result is `AUTH_NOT_REGISTERED` | `a not-registered reply does not auto-create...` | FIXED (unit) |
| BUG-27-17 | P1 | Auth retry loop | `AUTH_REJECTED`, `AUTH_NOT_REGISTERED`, `AUTH_MISSING_CREDENTIAL` and a missing challenge could be retried by the supervisor | Only `AUTH_FAILED` was recognised as permanent | Central `shouldPauseAuthRetry` pauses those codes; a transient confirmation timeout still retries | `permanent auth failures pause retries...` | FIXED (unit) |
| BUG-27-09 | P1 | Fleet chop | Repeated `bot all chop oak` runs returned 10/10, 9/10, 8/10 and 8/10; misses report `no trees nearby` | Tree allocation exhausts nearby trees for the last bots | Round 31: per-bot search widens to 48 blocks and relocates to a distinct forest bearing | round-31 chop/relocation tests | FIXED (unit) |
| BUG-27-10 | P2 | Long simulation | An 89-minute simulation logged one 1,155.5 ms event-loop block at `MINE_ORE`; the final-build simulation hit 1,433.4 ms (p99 62.7 ms). Later live logs also showed 4.8 s / 9.8 s / 11.9 s blocks at `MINE_BLOCK` / `launch-actions`. | Mining scans could run synchronously to completion; the synchronous `findOres` default and the `find` command used an unbounded scan, and the mining helpers never yielded inside a scan. | Round 75: cooperative `ExposedScanSession`, async `findOresAsync`/`caveScanAsync`, bounded slices/yields, saved progress, stale-target validation, and a bounded fallback for large indexed queries. Round 77: a hard 64-read slice cap, a resumable controller cursor used by both ore and generic-block scans, and cooperative hazard reads. See Rounds 75 and 77 below. | `tests/mining-scan.test.js` (22); full suite; live still unverified | PARTIALLY FIXED (unit/deterministic; live OPEN) |
| BUG-27-11 | P0 | Live movement | Real `invalid_player_movement` kicks were reported on the live server | Cannot reproduce without a reachable server | Packet-order fixes from round 26 remain; new category/diagnostics added | round-26 tests; live still untested | UNVERIFIED LIVE |
| BUG-27-12 | P0 | Live survival | Repeated zombie deaths and `NaNm` were reported live | Mock-world tests cannot prove live threat timing | Round-26 spawn/recovery fixes remain; no new live claim | round-26 tests | UNVERIFIED LIVE |
| BUG-27-13 | P0 | Native Bedrock | A Java Mineflayer client cannot join a Bedrock UDP endpoint | No Bedrock transport exists | Reported as `NOT_SUPPORTED` in capabilities; no fake adapter | capability test asserts NOT_SUPPORTED | NOT IMPLEMENTED |
| BUG-27-14 | P1 | AuthMe/SimpleAuth integration | No live AuthMe or SimpleAuth server was available | Sandbox/network limitation | Adapters are configuration profiles with unit tests only | `plugin-compat.test.js` | UNVERIFIED LIVE |

## Round 29 — large hardening pass

**Starting head:** `62f1650`
**Evidence:** unit tests only. No live server was reached.
**Gate:** 370/370 tests, lint 158 files, consistency 10/10, deploy 12/12,
secret check 190 files.

| ID | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test | Status |
|---|---|---|---|---|---|---|---|
| BUG-29-01 | P0 | Schematic import | A huge import could exhaust memory | No input/inflated/block caps | `src/schematics/limits.js`; 64 MB input and inflated, 2 M blocks, 4 M volume, 4096 dimension, 65 536 palette | `schematic-safety.test.js` | FIXED (unit) |
| BUG-29-02 | P0 | Gzip import | A gzip bomb inflated without a bound | `gunzipSync` had no output cap | `safeGunzip` with `maxOutputLength` | `schematic-safety.test.js` | FIXED (unit) |
| BUG-29-03 | P0 | Sponge import | `BlockData` length/stride was trusted | Out-of-bounds decoding | Validate length before decode | `schematic-safety.test.js` | FIXED (unit) |
| BUG-29-04 | P0 | Async decompression | The async path dropped the length check | Two decompressors diverged | Shared cap; oversized output rejected | `protocol-compression.test.js` | FIXED (unit) |
| BUG-29-05 | P1 | Task board locks | Expired reentrant locks leaked; heartbeat renewed only the task lock | Expiry skipped when `reentrant > 1` | Expiry authoritative; heartbeat renews owned locks/regions | `team.test.js` | FIXED (unit) |
| BUG-29-06 | P1 | World viewer | Malformed entity coordinates crashed the snapshot | `NaN`/`Infinity` trusted | Validate and skip malformed entities | `world-view.test.js` | FIXED (unit) |
| BUG-29-07 | P2 | Command history | `logStore.recent` with a bad `since` | Invalid timestamp comparison | Parse/validate; invalid falls back | `log-store.test.js` | FIXED (unit) |
| BUG-29-08 | P1 | Command params | `--params` could set prototype keys | No key filtering | Reject `__proto__`/prototype keys | `command-params.test.js` | FIXED (unit) |
| BUG-29-09 | P1 | Home command | `setHome` accepted `NaN`/out-of-world positions | No coordinate validation | Finite in-world coordinates required | `runtime-home.test.js` | FIXED (unit) |
| BUG-29-10 | P1 | Dashboard download | Crafted filename injected `Content-Disposition` | Unsanitised filename | Sanitise and quote filename | `dashboard-filenames.test.js` | FIXED (unit) |
| BUG-29-11 | P1 | Custom library | Custom schematic reads had no size bound | Missing cap | Same input cap as importer | `schematic-safety.test.js` | FIXED (unit) |
| BUG-29-12 | P1 | Resource ledger | `commit` could exceed a reservation and release it | No `remaining` clamp | Clamp to remaining, report excess | `team.test.js` | FIXED (unit) |
| BUG-29-13 | P1 | Plan quotas | `splitQuota` crashed on 0/NaN/negative parts | Unclamped array length | Parts 1…1000; quota non-negative integer | `team.test.js` | FIXED (unit) |
| BUG-29-14 | P1 | Site survey | Invalid footprint produced `Infinity`/`NaN` stats | No dimension validation | Finite positive dimensions required | `construction.test.js` | FIXED (unit) |
| BUG-29-15 | P1 | Woodcutting | Null block threw; failed digs counted as harvested | Unchecked block read/result | Clean error; only verified digs count | `woodcutting-safety.test.js` | FIXED (unit) |
| BUG-29-16 | P1 | Schematic validation | Malformed/missing `knownBlocks` threw | No defaults | Defensive defaults and dimension checks | `schematic-safety.test.js` | FIXED (unit) |
| BUG-29-17 | P1 | Imported geometry | Non-finite coordinates entered the schematic | No finite filter | Filter/validate coordinates | `schematic-safety.test.js` | FIXED (unit) |
| BUG-29-18 | P1 | Sponge import | Truncated `BlockData` gave a silent 0-block design | Truncation treated as empty | Explicit truncation error | `schematic-safety.test.js` | FIXED (unit) |
| BUG-29-19 | P1 | Excavation regions | A 1×1 region was split into two identical boxes, double-counting volume | `size < 2` branch pushed a duplicate | Stop splitting when the longer axis is 1 | `excavation.test.js` | FIXED (unit) |
| BUG-29-20 | P1 | Excavation regions | Empty roster produced `bot: undefined` | Pool indexed with `NaN` | Structured empty-pool error | `excavation.test.js` | FIXED (unit) |
| BUG-29-21 | P2 | Excavation executor | `progressEvery` 0/NaN disabled progress | `% NaN` comparison | Positive integer at construction | `excavation-exec.test.js` | FIXED (unit) |
| BUG-29-22 | P1 | Excavation executor | Stopped executor could be relabelled running | `resume()` ignored token state | Terminal token state respected | `excavation-exec.test.js` | FIXED (unit) |
| BUG-29-23 | P1 | Excavation manager | Terminal excavation accepted pause/resume/stop | No status preconditions | Terminal calls return `ok:false` + summary | `excavation-exec.test.js` | FIXED (unit) |
| BUG-29-24 | P1 | Builder/construction lifecycle | `pause()` left `state='RUNNING'`; resume impossible; cancel reversible; completed projects accepted pause/cancel | Boolean-only pause and no terminal guards | Real `PAUSED` state, start/resume guards, terminal project guards | `v4-features.test.js`, `construction.test.js` | FIXED (unit) |
| BUG-29-25 | P1 | Task board transitions | Late `fail`/`cancel` resurrected terminal tasks | No terminal check | Terminal transitions rejected; repeated complete idempotent | `team.test.js` | FIXED (unit) |
| BUG-29-26 | P1 | Task board claims | `claim/start/heartbeat` restarted terminal tasks | No terminal check | All three reject terminal status | `team.test.js` | FIXED (unit) |
| BUG-29-27 | P2 | Task progress | `NaN`/`Infinity` progress poisoned objective totals | No finite validation | Return `null`, leave task unchanged | `team.test.js` | FIXED (unit) |
| BUG-29-28 | P2 | Builder chunking | 0/NaN chunk size created one giant task and a spread RangeError | `Math.max(8, NaN)` is `NaN` | Finite default 96, minimum 8 | `v4-features.test.js` | FIXED (unit) |
| BUG-29-29 | P1 | Dashboard snapshot | One throwing subsystem blanked the snapshot | Unguarded `status()` calls | Per-subsystem error rows | `dashboard-status.test.js` | FIXED (unit) |
| BUG-29-30 | P2 | Library statistics | Empty manifest gave `Infinity`/`NaN` stats | `Math.min(...[])` and divide by zero | Zeroed empty statistics | `schematics.test.js` | FIXED (unit) |
| BUG-29-31 | P1 | Construction materials | Partial reservation stayed held after a shortage | No rollback | All-or-nothing reservation release | `construction.test.js` | FIXED (unit) |
| BUG-29-32 | P0 | Excavation verification | Sampled scans could claim complete; blocked access/missing ores ignored | Completion derived from an estimate and partial checks | `provisionalComplete`; access/ore/dimension gate | `excavation.test.js` | FIXED (unit) |
| BUG-29-33 | P0 | Excavation planner | Huge radius enumerated billions of cells before limit check | Geometry generated before validation | Validate finite/≤4096 and pre-check volume | `excavation.test.js` | FIXED (unit) |
| BUG-29-34 | P2 | Flatten planning | No finite heights produced a null target | Empty sample accepted | Explicit error | `excavation.test.js` | FIXED (unit) |
| BUG-29-35 | P1 | Weapon selection | `switchTo` recommended another low-durability weapon | Wrong variable semantics | Healthy replacement only when chosen weapon is at risk | `combat.test.js` | FIXED (unit) |
| BUG-29-36 | P1 | Combat status | Dashboard polling committed focus, reset hysteresis, inflated stats; positionless focus crashed planning | `status()` called mutating `assess()` | Read-only status path; positionless focus returns no offset | `combat.test.js` | FIXED (unit) |
| BUG-29-37 | P1 | Construction phases | `runPhase()` restarted COMPLETE/CANCELLED projects | No terminal guard | Terminal projects refuse phase execution | `construction.test.js` | FIXED (unit) |
| BUG-29-38 | P2 | Construction summary | Missing optional fields crashed `summary()`; zero phases divided by zero | Unguarded access | Safe defaults; 100% for zero phases | `construction.test.js` | FIXED (unit) |
| BUG-29-39 | P1 | Excavation lighting | Torches placed above the cleared cell with no support | Wrong torch cell | Place in cleared cell only with solid floor | `excavation-exec.test.js` | FIXED (unit) |
| BUG-29-40 | P2 | Woodcutting | Navigation failure silently truncated a tree | No error field | `partial` + concrete error | `woodcutting-safety.test.js` | FIXED (unit) |
| BUG-29-41 | P2 | Plan labels | Degraded parts produced `(1/0)` labels | Label used raw `parts` | Use real quota count | `team.test.js` | FIXED (unit) |
| BUG-29-42 | P1 | Block scanning | `findBlocks(null)` threw; unbounded radius hung a sync scan | Default evaluated `bot.position`; no clamp | Null/non-finite returns `[]`; radius ≤128, limit ≤2000 | `connection.test.js` | FIXED (unit) |
| BUG-29-43 | P2 | Exploration | `Infinity` steps created an unbounded navigation loop | No step clamp | Steps clamped to 1…64 | `v4-features.test.js` | FIXED (unit) |

Open from previous rounds: **BUG-27-09** (fleet chop exhausts nearby trees;
fixed in round 31), **BUG-27-10** (maximum event-loop block, previously 1,433.4 ms at `MINE_ORE`),
and all live-only items. Full detail: `V6_ROUND_29_REPORT.md`.


## Round 30 — dashboard event-loop starvation

**Starting head:** `48bab31`
**Evidence:** operator log 2026-11-25 16:32:53–16:41:22 UTC; unit tests and
deterministic simulation only. No live server was reached.
**Gate:** 376/376 tests, lint 159 files, consistency 10/10, deploy 12/12,
secret check 192 files.
**Symptom:** dashboard snapshots blocked the event loop for 1.7–38.3 s;
client ticks ran 3.5–38.9 s late, packet gaps reached 27–65 s, eight bots were
dropped at once and join stages hit 30 s/45 s timeouts.

| ID | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test | Status |
|---|---|---|---|---|---|---|---|
| BUG-30-01 | P0 | Dashboard snapshot | `dashboard state snapshot took` 8–38 s; watchdog reported a 38.8 s block and every client tick was late | Mining/farming/fishing/sleep `status()` synchronously scanned ~300 k world positions per fleet snapshot with no deadline | Roster/controller-staggered TTLs, long-displacement thresholds, 8 ms per-scan budget (`STATUS_SCAN_BUDGET_MS`) | `dashboard-performance.test.js` | FIXED (unit) |
| BUG-30-02 | P0 | Block scanning | Surface scans bypassed the indexed world search and built a block object per position; fallback could not be interrupted | `world.findBlocks` was skipped when `yFrom`/`yTo` was set; no `blockNameAt` on the real world view | Indexed `RealBot.findBlocks`, name-only `blockNameAt`, y-outward bounded fallback | `dashboard-performance.test.js` | FIXED (unit) |
| BUG-30-03 | P1 | Status caches | All ten bots rescanned in the same snapshot; farming re-counted animals on every poll | Jitter used `charCodeAt(0)` (only `0`/`1`); animals outside the cache | Whole-name hash, 11 slots, controller offsets; animals cached with crops | `dashboard-performance.test.js` | FIXED (unit) |
| BUG-30-04 | P1 | Dashboard transport | Every SSE tick/request rebuilt the full snapshot | `snapshot(true)` on all readers defeated the 500 ms cache | Coalesced snapshot for readers; explicit invalidation after commands | `dashboard-status.test.js` | FIXED (unit) |
| BUG-30-05 | P1 | Snapshot assembly | Team combat status built 2–3× per snapshot; excavation, board stats and deadlocks twice; each pass rescanned entities/equipment | No reuse between `combatTeam.status()`, `runtime.state()` and per-controller statuses | Reuse action combat objects and pass team status to `runtime.state`; single excavation/board computation | `dashboard-performance.test.js` | FIXED (unit) |
| BUG-30-06 | P2 | Diagnostics | Slow snapshots named no subsystem; watchdog blamed `state-sync` for a timer block | No section timings; `_lastPhase` only tracks the tick | Per-section timings in the snapshot; warning breakdown; `recordExternalWork('dashboard-snapshot')` | `dashboard-performance.test.js`, `dashboard-status.test.js` | FIXED (unit) |
| BUG-30-07 | P2 | Status scan ordering | A bounded scan could spend its budget on deep buried layers | `findBlocks` iterated y bottom-up | Walk y outward from the bot | `dashboard-performance.test.js` | FIXED (unit) |

Open from previous rounds remain unchanged: **BUG-27-10** (1,433.4 ms
long-simulation maximum at `MINE_ORE`) and all live-only items. Stall-aware
grace for join-stage timeouts is listed as a candidate in
`V6_ROUND_30_REPORT.md` but was not implemented.


## Round 31 — five-bot roster, reachable chopping and player controls

**Starting head:** `d16458d`
**Evidence:** unit tests, deterministic simulation and a local dashboard
served on `0.0.0.0:3000`. No live server was reached.
**Gate:** 387/387 tests, lint 163 files, consistency 10/10, deploy 13/13,
secret check 197 files.

| ID | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test | Status |
|---|---|---|---|---|---|---|---|
| BUG-31-01 | P0 | Fleet roster | Operator asked for five bots; the runtime, doctor, deploy check, dashboard copy and tests still required ten names | Fixed ten-name roster in `src/config.js` | Reduced to the first five names (`________`, `10101000`, `01010100`, `11001100`, `00110000`); all roster assertions now use the five-name list or `BOT_NAMES.length` | `team.test.js`, `controllers.test.js`, `dashboard-status.test.js`, `fleet-commands.test.js`, `deploy-check` | FIXED (unit) |
| BUG-31-02 | P0 | Woodcutting reach | `chop` could report `no tree was chopped` on a real trunk | `chopTree` started at the crown and aborted on the first unreachable top log | Chop lowest log upward, stand beside the trunk when needed, stop only at a genuinely unreachable upper log, verify each removal with `getBlock` | `woodcutting-safety.test.js` tall-trunk test | FIXED (unit) |
| BUG-31-03 | P1 | Chop search | Direct `chop`/`bot all chop` returned `no trees nearby` and never looked farther | `woodcutting.tick()` only scanned 24 blocks; the command had no relocation path | Widen to 48 blocks; `chop` passes `relocate: true`; each bot walks its own bearing and honestly reports an empty fresh site | `tick widens the search...`, `relocate walks...`, `bot all chop` simulation | FIXED (unit) |
| BUG-31-04 | P0 | Player interactions | No way to follow, guard, escort, give loot or message a real player from the dashboard | No player directory or per-bot player controller existed | Added `PlayerRegistry`, `PlayerController`, runtime wiring, `playerWatch` snapshot, `players` commands and the Players page | `players.test.js` (follow, guard, give, loot, message, command, snapshot) | FIXED (unit) |
| BUG-31-05 | P0 | Loot drops | A loot drop could strip the team's working reserves or silently drop only one stack | No reserve accounting; one `tossItem` call per item | Protect gear/food/reserves; stack-sized verified toss loop with `partial`/`remaining` | `loot drop keeps tools, totems, food and configured reserves` | FIXED (unit) |
| BUG-31-06 | P1 | Player directory | A server-list player with no entity showed `health: 0` and a fake distance | `Number(null)` passed the finite check; per-bot distances were historical | Ignore null health/ping; clear a bot's distance when it stops seeing the player | `players.test.js` directory test | FIXED (unit) |
| BUG-31-07 | P1 | Player chat | A `players message` could execute a server command or spam the player five times with `--bot all` | Leading `/` was accepted; `all` was rejected/ambiguous | Reject chat-command injection; `--bot all` sends one message from the leader | `message refuses chat-command injection ...` | FIXED (unit) |
| BUG-27-09 | P1 | Fleet chop | Repeated `bot all chop oak` runs returned partial fleets with `no trees nearby` | Tree allocation exhausted the nearby set | Direct command now widens to 48 blocks and relocates to a fresh bearing; per-bot results still report honest failures | round-31 chop/relocation tests | FIXED (unit) |

Live-only items remain **UNVERIFIED LIVE** because the sandbox cannot reach
`EmpiSMP.aternos.me:32990`.


## Round 32 — command audit, bounded follow and unfollow

**Starting head:** `7a69ba4`
**Evidence:** 395 tests, 165-file lint, `commands:audit` in deterministic
simulation, and a local dashboard. The supplied live log is analysed but was
not produced by this sandbox.

| ID | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test | Status |
|---|---|---|---|---|---|---|---|
| BUG-32-01 | P1 | Team command | `team leader` threw `services.leadership.status is not a function` | Command called a method the model does not have | Return actual leader, preferred name, succession and history | `command-audit.test.js` | FIXED (unit) |
| BUG-32-02 | P1 | Fish command | `fish all stop` parsed `stop` as a cast count | Only `fish stop all` was recognised | Accept either word order | command audit | FIXED (unit) |
| BUG-32-03 | P1 | Explore command | `explore all stop` parsed `stop` as a step count | Only `explore stop all` was recognised | Accept either word order | command audit | FIXED (unit) |
| BUG-32-04 | P1 | Inventory command | `inventory all` returned `unknown bot all` | Fleet target was never accepted | Fleet inventory fan-out with per-bot rows | command audit | FIXED (unit) |
| BUG-32-05 | P1 | Diagnostics | Reported `10,000/10,001 unique` after one custom design existed | Compared manifest hashes with the combined manifest+custom count | Compare manifest to manifest, report custom count separately | command audit | FIXED (unit) |
| BUG-32-06 | P2 | Builder status | `site status` and `materials status` failed with no active project | Treated an empty project as an execution error | Return an honest inactive status | command audit | FIXED (unit) |
| BUG-32-07 | P1 | Players arguments | `players follow Alex nope` silently used the leader; `players stop nope` stopped all; `*` was not a fleet word | Loose target parser | Strict target validation; full fleet word set | `players.test.js`, command audit | FIXED (unit) |
| BUG-32-08 | P1 | Safety follow | Live log showed `follow` safety stages of 20 s repeatedly | `goTo` defaulted to a 20 s path and retried every tick | 4 s bound + exponential backoff; no movement claim after failure | `combat.test.js` | FIXED (unit) |
| BUG-32-09 | P1 | Command exclusivity | A command could start while a safety/watch path held the bot; two commands could race | `runExclusive` cancelled only autonomous steps and did not queue | Cancel safety too, FIFO queue per bot, bounded 3 s drain | `runtime-safety.test.js` | FIXED (unit) |
| BUG-32-10 | P2 | Player controls | No way to clear a follow without also stopping guard/escort; no follow list | Only `players stop` existed | `unfollow` + `players following` + Following players dashboard section | `players.test.js`, `controllers.test.js` | FIXED (unit) |
| BUG-27-10 | P1 | Runtime performance | Supplied live log shows 4.8 s, 9.8 s and 11.9 s event-loop blocks at `MINE_BLOCK` / `launch-actions` | Synchronous action/chunk work still exceeds the budget | Follow no longer contributes 20 s; core block remains | live log; open | OPEN |

The supplied live log shows no disconnect/kick. The five bots stayed online for
over 20 minutes. “Bots leaving” was not reproduced in the log; the observed
failure is event-loop starvation and slow safety follow.


## Preserved fixes

The round-26 movement arbiter, tick scheduler, spawn safety, bed-quota fix,
bounded dig/place, per-stage safety timings and 10,001-design library audit are
unchanged. No feature was disabled to make this pass green.


## Round 33 — fleet claims, 100x100 work zone and tool self-service

**Starting head:** `8fc01cb`
**Evidence:** 406 unit tests, deterministic two-bot and zone simulations, a
runtime `mine diamonds` command probe, lint, command audit, validation and
deploy checks. No live server was reached.

| ID | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test | Status |
|---|---|---|---|---|---|---|---|
| BUG-33-01 | P0 | Logging teamwork | `bot all chop` sent several bots at the same nearby trunk; repeated runs exhausted the same tree | No shared claim registry; each controller filtered only its own state | `ResourceReservations` shared by the runtime; atomic `treeKey` leases, reserved trunks skipped, `releaseOwner` on disconnect | two-controller no-shared-trunk simulation; `tests/mining-teamwork.test.js` | FIXED (unit) |
| BUG-33-02 | P0 | Mining teamwork | Two bots could path to and dig the same vein | Ores had no lease at all | `oreKey` lease before pathing; `ORE_RESERVED` with holder; `mineNearby` reports reserved count | reservation semantics and second-bot `ORE_RESERVED` tests | FIXED (unit) |
| BUG-33-03 | P0 | Work boundary | A bot could chase a tree or ore out of the intended area and get lost | No geographic boundary; relocation was unbounded | 100x100 home-centred `workZone`; `OUTSIDE_WORK_ZONE` on chop/mine, tunnelling, relocation and shaft entry; `doctor` work-zone check | zone geometry, chop refusal, ore refusal, relocation-in-zone tests | FIXED (unit) |
| BUG-33-04 | P0 | Tool prerequisite | `mine diamonds` stopped at `need pickaxe tier 3`; the operator had to hand-feed an iron pick | Only the block-level tool check existed | `ensurePickaxeFor()` ladder for every ore/block: wood/sticks -> stone -> iron (mine iron + coal, smelt 3) -> diamond; honest step chain on failure | diamond bootstrap test; runtime `mine diamonds` probe; stone/dirt block tests | FIXED (unit) |
| BUG-33-05 | P1 | Tool bootstrap | A bot with no wood could not make sticks for a wooden pick | The chain assumed logs/planks existed | `_ensureSticks` bootstraps one tree through the same zone + lease rules | diamond bootstrap test from logs; runtime probe with depleted pickaxes | FIXED (unit) |
| BUG-33-06 | P1 | Catalog aliases | `requiredPickaxeTier('diamond')` returned 0 and skipped the gate | Alias lookup compared the wrong table | Normalise aliases first; tier 3 returned for `diamond` | catalog test | FIXED (unit) |
| BUG-33-07 | P1 | Coal/fuel | Iron smelting could fail after mining because no coal was gathered | The chain assumed coal/fuel existed | Mine coal when neither coal nor charcoal is held; planks/charcoal remain a fallback; explicit fuel error otherwise | diamond bootstrap test with `coal:1`; runtime probe | FIXED (unit) |
| BUG-33-08 | P2 | Lease lifecycle | A disconnected bot could leave a lease until TTL expiry | Disconnect did not release reservations | `runtime.disconnectBot()` calls `reservations.releaseOwner(name)` | disconnect safety test / reservation release | FIXED (unit) |
| BUG-33-09 | P2 | Mining speed | Repeated goTo/collect calls dominated each ore | Pathing and collection ran per ore | In-reach ores skip pathing; collection batched after a run; breakdown logs | mining-teamwork tests | FIXED (unit) |
| BUG-27-10 | P1 | Runtime performance | Supplied live log shows multi-second event-loop blocks at `MINE_BLOCK` | Synchronous action/chunk work still exceeds budget | Reduced redundant scans/paths this round; core block remains | live log; open | OPEN |

The supplied live log shows no disconnect/kick, and this sandbox still cannot
reach the server. The new tests prove teamwork and boundaries in simulation,
not live Mineflayer behaviour.

## Round 34 — startup blocking, safety budgets and planner loops

**Evidence:** 414/414 tests, lint 169 files, `commands:audit` 45/46
(0 failures), `validate` 10/10, `deploy:check` 13/13, `check:secrets` 210
files, and `npm run perf:status` in simulation. **No live result.**

| ID | Priority | Area | Symptom | Root cause | Fix | Evidence | Status |
|---|---|---|---|---|---|---|---|
| BUG-34-01 | P0 | Death attribution | A `chicken (5.8m)` was blamed for a death; a nearby zombie was treated as proof | `_recordDeath` inferred the killer from the nearest hostile when no damage evidence existed | Only `lastDeath.attacker`/death-message evidence may name a killer; otherwise `cause: UNKNOWN_CAUSE`, `confidence: unknown`. Threat context is retained but not promoted to a cause | `tests/recovery.test.js` nearest-entity and explicit-skeleton tests | FIXED (unit) |
| BUG-34-02 | P0 | Dashboard cold start | First snapshot 622 ms; actions 580 ms | First `homeBase.status()` parsed the 20 MB manifest; `library.count` constructed/scanned `CustomSchematicStore`; builder status could run its first analysis | `loadedInMemory`/`knownCount`; status never lazily loads; `_warmStatusCaches()` parses manifest/custom store, every controller status and builder status before `dashboard.start()`, yielding every four calls | `dashboard-status.test.js`, `dashboard-performance.test.js`, `perf:status` p95 5 ms warm | FIXED (simulation) |
| BUG-34-03 | P0 | `launch-actions` block | Supplied live log showed 9–18 s blocks labelled `launch-actions` | Controller synchronous prefixes ran inside `_launchBotWork`; team rescue/healing were awaited by `_tick` for up to 20 s | Start per-bot work on the next event-loop turn; dispatch team rescue/healing as tracked background work with 8 s/5 s budgets; include dispatches in drain/shutdown | `runtime-safety.test.js` | FIXED (unit); live timing UNVERIFIED |
| BUG-34-04 | P0 | Safety duration | Safety stages 23.8–61.1 s; `action cancelled: exceeded 60000ms` | No safety deadline; combat engagement looped without a time bound; path calls could use 20 s defaults | `EMERGENCY_BUDGET_MS` (6000) becomes an absolute deadline through safety, retreat, recovery and combat; moves capped by remaining budget; watchdog cancels at budget+750 ms | `combat.test.js`, `recovery.test.js` | FIXED (unit) |
| BUG-34-05 | P0 | Cancellation | A command could still wait behind combat or a player watch | `cancelCurrent()` stopped only mining/woodcutting/farming/players; `runExclusive` cancelled motion but not controller stop flags | `cancelCurrent()` stops combat too; `runExclusive` calls `_cancelBotWork` (controller stop + motion cancel) before the bounded drain | `recovery.test.js`, `runtime-safety.test.js` | FIXED (unit) |
| BUG-34-06 | P0 | Zombie deaths at 0.8 m | Failed close-range escape started a 1.2 s cooldown and tried 9–13 m paths while already in melee | Rate limit applied to failures; first escape target too far to path under attack | Short first hops (4/7/10 m, 900/1400/1800 ms) and retry on the next 750 ms safety pass when the previous response failed | `recovery.test.js` failed-escape retry test | FIXED (unit); live timing UNVERIFIED |
| BUG-34-07 | P1 | Auto-planner | Planner recreated the same doomed objective on a 60 s loop; planning state always said `stopped:false` | Failure evidence was not retained; no terminal stop condition | Objective stores `blockedReason`/`failure`; three consecutive failures enter a 30-minute paused state with the exact reason, exposed as `team.planning.{stopped,blockedUntil,blockedReason,lastFailure}` | `audit-regressions.test.js` three-failure test | FIXED (unit) |
| BUG-34-08 | P0 | Process resilience | A missed rejection killed the process and all five sessions | `unhandledRejection` was wired to the fatal shutdown path | Rejections are logged with stack and the runtime continues; uncaught synchronous exceptions remain fatal | `src/index.js` | FIXED (code) |
| BUG-34-09 | P1 | Team rescue | Rescue/healing held the autonomy tick | Awaited by `_tick`; goNear used defaults | Independent dispatch with one-per-kind guard and 8 s/5 s deadlines; bounded move in `protectTeammate`/`assistHealing` | `runtime-safety.test.js` | FIXED (unit) |
| BUG-34-10 | P1 | Reports | Required performance/plugin/auth reports were absent | No artifact | Added `PERFORMANCE_REPORT.md`, `PLUGIN_COMPATIBILITY.md`, `AUTHENTICATION_REPORT.md`; updated live acceptance counts and conditions | files in repo | DONE |
| BUG-34-11 | P0 | Event-loop p99 | Simulation p99 367–446 ms (max 648 ms); phase reported `launch-actions` | Mine/chop action scans were unbudgeted, checked the deadline only every 32 lookups, scanned bottom-up, and fast adapters ran whole quotas as microtasks | `ACTION_SCAN_BUDGET_MS=6`, `STATUS_SCAN_BUDGET_MS=2`, near-first axis scan, deadline before every lookup, `setImmediate` yield per target; routine event-loop counters reset after startup with `startupEventLoop` retained | `dashboard-performance.test.js`; 8 s simulation window p99 41.5 ms, max 52.6 ms | FIXED (simulation) |

**Still open:** live event-loop p99, live `launch-actions` timing, live zombie
death loop, real AuthMe/SimpleAuth challenge, Geyser/ViaVersion/GrimAC, and all
browser criteria. `BUG-27-10` remains OPEN for live evidence;
`BUG-27-12` remains UNVERIFIED LIVE. The simulation numbers above are not a
substitute for the supplied live log.

## Round 35 — live snapshot cache, safety ceiling and in-place planner retry

**Evidence:** 420/420 tests, lint 171 files, `commands:audit` 45/46
(0 failures), `validate` 10/10, `deploy:check` 13/13, `check:secrets` 213
files, `perf:status` and a local dashboard run. **No live result.**

| ID | Priority | Area | Symptom (live log) | Root cause | Fix | Evidence | Status |
|---|---|---|---|---|---|---|---|
| BUG-35-01 | P0 | Dashboard `actions` | Snapshot 5208 ms with `actions=4237`; two more >1 s | Every snapshot called all twelve `controller.status()` methods for five bots, including live scans | `BotActions` cache; runtime refreshes one controller per bot per tick on `setImmediate`; snapshot is cache-only and exposes `freshness` | `/api/state` `sections.actions` 0–1 ms; cache test forbids controller calls | FIXED (simulation) |
| BUG-35-02 | P0 | `launch-actions` 5691.7 ms | Role assignment/construction prefixes attributed to the action launch phase | `assignRoles()` called full combat status for every bot synchronously; helpers ran as microtasks/inline | Lightweight `CombatController.summary()`; role assignment, team work and construction auto-advance start on `setImmediate` with overlap guards | `combat.test.js`, `runtime-safety.test.js` | FIXED (unit); live timing UNVERIFIED |
| BUG-35-03 | P0 | Safety 60.3 s | `threat` 18.1 s and 60.3 s, `action cancelled: exceeded 60000ms` | A single adapter await could ignore controller deadlines and keep the slot | `safetyTick()` races the pass at `EMERGENCY_BUDGET_MS + 250` and cancels controller/motion; slot is released | hanging-safety regression test; 1 s budget test | FIXED (unit) |
| BUG-35-04 | P0 | Planner duplication | Same `BUILD A PERMANENT SURVIVAL BASE` recreated at 19:26, 19:35, 19:39 | Failed objective was forgotten and `createSurvivalBasePlan()` minted a new id | `planReopen` state plus `TaskBoard.reopenObjective()`; retries and the 30-minute backoff reuse the same objective id | `audit-regressions.test.js` repeated-failure and in-place retry tests | FIXED (unit) |
| BUG-35-05 | P0 | Death attribution | `cause: item (1.3m)` | Health-drop handler named any nearest entity; object causes were accepted | Only player/hostile within 4.5 m, `proximity` evidence, `likely`; message wins; `item`/`object` → `UNKNOWN_CAUSE` | `recovery.test.js` item and nearest-entity cases | FIXED (unit) |
| BUG-35-06 | P1 | `FARM_CROP` 11–26 s | 4441.8 ms event-loop block during FARM_CROP | 49×49×17 soil scans and unbounded harvest scans inside one action | Harvest uses `ACTION_SCAN_BUDGET_MS`; farm scans 25 ms, near-first, yield and stop per cell | `farming.test.js`; no multi-second scan remains | FIXED (simulation); live timing UNVERIFIED |
| BUG-35-07 | P0 | Startup 7236 ms | Schematic library ready in 7236 ms | 20 MB manifest `JSON.parse` before the dashboard binds | Generated 3.3 KB `summary.json`; startup/status/diagnostics/counts use it; manifest stays lazy | startup log 38 ms; `dashboard-status.test.js` asserts no manifest load | FIXED (simulation) |
| BUG-35-08 | P1 | `state-sync` 1041.8 ms | One state-sync block per second under load | `summary()` rescanned all entities for threat count every tick | Safety pass records its assessment; adapter reuses it for 5 s | `controllers.test.js` no-rescan test | FIXED (unit) |
| BUG-35-10 | P1 | Woodcutting | A budgeted tree scan stopped mid-trunk; `tick` cut 3 of 4 logs in a cold run | `findTrees()` uses the 6 ms scan budget, so `base.y` could be an upper log; `chopTree()` only scanned upward from the reported base | `chopTree()` now walks down up to 32 blocks to the true stump before cutting; regression test chops from a middle log | `woodcutting-safety.test.js` (7/7, 20 consecutive cold runs) | FIXED (unit) |
| BUG-35-09 | P1 | Startup warm-up | Warm-up paid a 370 ms manifest parse on every start | Eager cache warm-up walked every controller | Warm-up now fills controller caches only (5 ms) because summary supplies library facts | `perf:status` warm-up 5 ms | FIXED (simulation) |

**Still open:** every live criterion in `LIVE_ACCEPTANCE_REPORT.md`; live
`launch-actions`/`FARM_CROP`/safety timing, EPIPE/reconnect, AuthMe/SimpleAuth,
Geyser/ViaVersion/GrimAC, browser/canvas, and `BUG-27-10`/`BUG-27-12`.

## Round 36 — cold-cache contract, task pre-emption and distinct auth adapters

**Evidence:** 428/428 tests, lint 171 files, `commands:audit` 45/46
(0 failures), `validate` 10/10, `deploy:check` 13/13, `check:secrets` 214
files, `perf:status`. **No live result.** The supplied capture was produced by
a tree older than `863145b`; its log strings do not exist in this checkout.

| ID | Priority | Area | Symptom (live log) | Root cause | Fix | Evidence | Status |
|---|---|---|---|---|---|---|---|
| BUG-36-01 | P0 | Cold dashboard | First request after startup could run every live status scan | `BotActions.status()` had a cold fallback that called all twelve controllers synchronously | `status()` is cache-only; `warmStatus()` is the explicit fill path and returns `statusCache.empty` when cold | poisoned-controller cold test; warm snapshot test | FIXED (unit) |
| BUG-36-02 | P0 | Safety during long tasks | A 26 s `FARM_CROP` had no safety pass until it returned; zombie deaths followed | Safety ran only before a task; `_startBotStep` awaited the task with no periodic emergency check | `SAFETY_PREEMPT_MS=500` timer cancels non-combat tasks on damage/hazard/low health, marks the assignment for re-planning and returns the bot to safety; combat tasks ignore ordinary damage | pre-emption reason matrix + real 1.2 s task cancellation test | FIXED (unit); live UNVERIFIED |
| BUG-36-03 | P1 | Auth adapters | AuthMe and SimpleAuth both used the generic single-password registration form | `RealBot` always passed `MC_LOGIN_COMMAND`/`MC_REGISTER_COMMAND` defaults, erasing profile templates | AuthMe defaults to the confirmation form, SimpleAuth to one password; `MC_AUTH_LOGIN_TEMPLATE`/`MC_AUTH_REGISTER_TEMPLATE` override either and are validated before sockets open | `plugin-compat.test.js` three new cases | FIXED (unit) |
| BUG-36-04 | P0 | Movement ownership | A timed-out safety pass could overlap a newly started task | `_startBotStep` continued after `safetyTick()` returned `timedOut` | Return on `timedOut`, `dead`, `notReady` or `recovering`; the next tick re-assesses | timed-out-safety regression test | FIXED (unit) |
| BUG-36-05 | P1 | Farm scan evidence | No regression test guarded the 25 ms soil budget | The fix existed but could regress silently | 1 ms-per-lookup world asserts bounded lookups/elapsed for `_localSoil` | `farming.test.js` 33/33 with runtime-safety | FIXED (test) |

**Still open:** every live criterion in `LIVE_ACCEPTANCE_REPORT.md`; a fresh
five-bot run on `863145b` or later must prove the startup summary, snapshot
sections, task pre-emption, planner re-open and death-cause strings. EPIPE/
reconnect, AuthMe/SimpleAuth against the real server, Geyser/ViaVersion/GrimAC,
browser/canvas and `BUG-27-10`/`BUG-27-12` remain open.

## Round 37 — first-class goto and a working 3D projection

**Evidence:** 436/436 tests, lint 174 files, `commands:audit` 46/47
(0 failures; `stop` skipped). No browser or live server was available.

| ID | Priority | Area | Symptom | Root cause | Fix | Evidence | Status |
|---|---|---|---|---|---|---|---|
| BUG-37-01 | P0 | `goto` | `goto 20 65 20` returns `UNKNOWN_COMMAND` | Only the `bot <name> goto` subcommand existed | Added a first-class `goto` command with leader default, explicit bot, bot-last and `all` forms; shares the exclusive movement path | `tests/goto-command.test.js` 5 cases; CLI and audit | FIXED (unit/simulation) |
| BUG-37-02 | P0 | Live goto | A 30 s cap stopped long walks; a map block Y could be inside the ground | Fixed timeout and `GoalNear` on a non-standable Y | 0.9 s/block + 15 s bounded at 110 s; operator `adjustY` lifts up to six blocks to clear feet/head, leaves `unloaded` unchanged | `goto-command.test.js` standable-Y and movement tests | FIXED (unit); live UNVERIFIED |
| BUG-37-03 | P0 | 3D world view | Canvas blank; HUD showed triangles and WebGL mode | Column-major matrices multiplied in transposed order, collapsing every vertex to clip-space `w≈0` | Correct `multiply` in `math3d.js`; viewer imports it | `tests/dashboard-math.test.js` camera-target/terrain projection; fake-WebGL draw test | FIXED (unit); browser pixel test still absent |

**Still open:** a real browser screenshot of the Live World page and a live
`goto` on the target server; all live criteria remain UNVERIFIED.

## Round 47 — idle by default: no tasks until the operator asks

**Evidence:** 545/545 tests, lint 204 files (0 errors), `validate` 10/10,
`commands:audit` 48/49 (0 failures; `stop` skipped), and a real headless
Chromium pass against `node src/index.js --simulate --port 4179`. The browser
run confirmed `/api/state` reported `objectives: 0`, `tasks: 0`, four `IDLE`
roles and `planning.autoPlan: false`; clicking **Start planner** changed the
badge to `planning`, created one objective and 16 tasks, and the button became
**Stop planner**. **Live-server result UNVERIFIED** (simulation only).

| ID | Priority | Area | Symptom | Root cause | Fix | Evidence | Status |
|---|---|---|---|---|---|---|---|
| BUG-47-01 | P0 | Launch state | A fresh runtime immediately published `BUILD A PERMANENT SURVIVAL BASE` and scheduled work before the operator did anything | `TeamCoordinator` defaulted `autoPlan = true`; the runtime never passed the option and there was no config key or command to change it | Planning is opt-in (`AUTONOMY_AUTO_PLAN=false` by default). The runtime passes `config.autonomy.autoPlan`; `team plan on|off|status` and `TeamCoordinator.setAutoPlan()` toggle it at runtime; enabling clears retry/backoff and creates the first plan immediately. With planning off, `_idleWork` (background chop/farm/explore every 20 ticks) is skipped too, so the fleet is genuinely idle. Stopping the planner leaves existing objectives/tasks alone | `tests/autonomy.test.js` fresh-launch test; `tests/team.test.js` opt-in toggle test; live `/api/state` and browser click | FIXED (simulation) |
| BUG-47-02 | P1 | Dashboard honesty | Empty objectives read as if the coordinator would plan on its own; there was no visible way to start it | The Team and Task Manager pages did not render `team.planning.autoPlan` | Team page adds a **Task planner** card with on/off state and Start/Stop button; Task Manager adds a planner-off callout with the same action; objective empty state names the actual state | headless screenshots `#/team`, `#/tasks`; no page/console errors | FIXED (browser) |

**Enabling planning:** `team plan on` in the CLI/dashboard, the **Start
planner** button, or `AUTONOMY_AUTO_PLAN=true` from process start. With the
planner off, manually created objectives and tasks still work. Safety
(eat/flee/defend) remains active; only objective generation is paused.

**Still open:** a live five-bot launch must confirm the empty board and the
`team plan on` transition against the real server. All pre-existing live
criteria remain UNVERIFIED.

## Round 48 — honest pathfinding for every task

**Evidence:** 553/553 tests, lint 207 files (0 errors), `validate` 10/10
(36/36 pages), `commands:audit` 48/49 (0 failures; `stop` help-audited), and a
headless Chromium pass against the simulator. **Live-server result UNVERIFIED.**

| ID | Priority | Area | Symptom | Root cause | Fix | Evidence | Status |
|---|---|---|---|---|---|---|---|
| BUG-48-01 | P0 | Live search budget | Long walks gave up; short blocked walks burned the budget | `config.autonomy.pathfinderSearchRadius` was never assigned to the pathfinder; a fixed detour budget cannot fit both cases | `navigationPolicy()` + per-request `searchRadius = clamp(64, 512, 1.5 × distance + 16)` | policy unit test (100 blocks → 166, 1000 → 512) | FIXED (unit); live UNVERIFIED |
| BUG-48-02 | P0 | Stuck detection | A bot that stopped after one small step stayed "not stuck" for ~4.8 s; long A* thinking was flagged stuck | Displacement measured from the oldest of 32 samples; sampling started before any path existed | Sliding time window (`NAV_STUCK_WINDOW_MS`), samples armed only by a non-empty `path_update`, reset on path start | frozen-bot test flags at ~2.5 s; window stays <40 samples | FIXED (unit) |
| BUG-48-03 | P0 | Arrival evidence | `goal_reached` was accepted while the bot stood several blocks short; a one-attempt task abandoned the move | No settle, no distance evidence, and strict verification was opt-in | 300 ms settle, `shortBy`, gross-short retry (`range + 3`), `ARRIVAL_UNVERIFIED` on the final result | manager test: 12 blocks short retries twice and fails honestly | FIXED (unit) |
| BUG-48-04 | P1 | Recovery | Recovery searched a hard-coded southeast point instead of the target | `target + (2,2)` offset | `nearestStandable(target, maxNearbyRadius 4)`; then start; then abort | recovery test keeps the offset within 5 of the target | FIXED (unit) |
| BUG-48-05 | P0 | Mock task movement | Tree/air targets teleported the bot into place; tall-trunk work counted layers it never reached | `range >= 2` shortcuts assigned `position` directly | Resolve a real stance with `standableCandidates()` and walk it; exact targets reject alternate/current stances | tall-trunk test now reports 5/10 and leaves the unreachable layers; air-target test proves no snap | FIXED (unit/simulation) |
| BUG-48-06 | P0 | Planner budget | Three-block blocked moves returned `time-budget` and blocked the event loop | `maxDetour` floor was 24 blocks regardless of distance | `max(16, straight × 2 + 8)` | simulator: fast `no-path` replaced repeated `time-budget`; p95 1111–1462 ms → 678–843 ms | FIXED (simulation) |
| BUG-48-07 | P1 | Movement weights | `allowWater:false` was ignored and `maxDrop:0` became 3 | Global config read in the hazard function; `Number(x) || 3` | Per-call values reach `exclusionAreasStep`; zero is preserved | movement override test | FIXED (unit) |
| BUG-48-08 | P1 | Task retries | Tasks had exactly one attempt and never entered recovery | Default `NAV_TASK_ATTEMPTS=1` | Default 2; policy exposes it; operator remains 3 | policy test asserts ≥2 | FIXED (unit) |
| BUG-48-09 | P1 | Dashboard | No navigation page; simulator rows said "No navigation state reported"; no Stop action | No `navigation` route or `/api/state` aggregate; `runtime.botState()` omitted navigation | Navigation page + `navigation.policy/fleet/totals`; per-bot `navigationStatus()` fallback; `bot <name> stop`; bot card target line | headless Chromium: page, route preview, walk and tables; 0 console errors | FIXED (browser) |
| BUG-48-10 | P2 | Wood relocation | Relocation stopped inside the stripped radius | Target distance 32 with `range: 3` arrival tolerance | Aim 40 blocks out | task-pipeline relocation test | FIXED (unit) |

**Still open:** live five-bot pathfinding against the real server; scaffold-based
access for genuinely unreachable high work targets; the mock-only unsupported
builder stance fallback; and traversable deep-mine return access. Mining still
sinks a straight 1x1 shaft, which cannot be climbed. The movement layer now
reports `no-path` for the home trip instead of teleporting; changing the mining
shaft to stairs/ladders is a task change. All pre-existing live criteria remain
UNVERIFIED.


## Round 49 — beds, spawn points, crops and the live-log defects

**Evidence:** 559/559 tests, lint 208 files (0 errors), `validate` PASSED
(10/10, 36/36), `commands:audit` 48/49 (0 failures; `stop` skipped), a
five-bot simulator run and a headless Chromium pass. **Live-server result
UNVERIFIED.**

| ID | Priority | Area | Symptom | Root cause | Fix | Evidence | Status |
|---|---|---|---|---|---|---|---|
| BUG-49-01 | P0 | Bed detection | `nearbyBeds` empty in a bedroom | Status scans forced the 2 ms bounded fallback and never used the world index | Indexed search whenever `world.indexedSearch` is true; 16-block radius; verified team-memory beds; bed halves collapsed | 2 ms scan unit test; simulator sees the bed 12–16 m away | FIXED (unit/sim); live UNVERIFIED |
| BUG-49-02 | P0 | Spawn point | Bots never set a respawn anchor | No adapter method; daytime tick returned early; `PLACE_BED` never clicked the bed | `setSpawnPoint()` on both adapters with server acknowledgement; idle maintenance; `PLACE_BED` claim; `sleep spawn [bot|all]` + dashboard buttons | claim unit test; command test; 5/5 simulator verified; Chromium “5 bot(s) with a spawn point” | FIXED (unit/sim/browser); live UNVERIFIED |
| BUG-49-03 | P0 | Crop detection | Adjacent crops invisible | `findBlocks` refused the index under a budget | Indexed crops within the status/action budget; radius 10; cache invalidated at 8 blocks | 17 crops found at 1–13 blocks with a 2 ms budget | FIXED (unit) |
| BUG-49-04 | P0 | Harvest selection | Ripe crops reported as “no mature crops” | `limit` applied before maturity filter | Filter maturity first; apply `limit` to ripe crops only | 16 seedlings + 1 ripe → the ripe crop is harvested | FIXED (unit) |
| BUG-49-05 | P0 | Auto replant | Harvest succeeded but no replant followed | Immediate post-dig block check saw the old crop and returned an error | Wait for block removal; harvest maintenance runs while idle even with the planner off | simulator 10 harvested / 10 replanted; Chromium counters | FIXED (sim/browser); live UNVERIFIED |
| BUG-49-06 | P1 | Spawn safety | `unsafe spawn: suffocation risk` on join | `unloaded` treated as a solid head/ground block | Unknown blocks are not hazards | all-unloaded unit test | FIXED (unit) |
| BUG-49-07 | P0 | Operator movement | `come`/`follow` superseded forever | Stall recovery cancelled the nav claim | Keep the claim, retry after the resync pause, coalesce stalls, no duplicate combat follow | unit suites; live UNVERIFIED | FIXED (unit); live UNVERIFIED |
| BUG-49-08 | P1 | Log flood | Packet-gap warning every few seconds | 1 s threshold, 5 s rate limit | 5 s threshold, 60 s rate limit, 15 s immediate | code | FIXED (code); live UNVERIFIED |
| BUG-49-09 | P1 | Safety budget | 15.7 s safety pass | Recovery ignored the deadline between stages | Deadline propagated to survival/home; follow bounded | recovery tests | FIXED (unit); live UNVERIFIED |
| BUG-49-10 | P0 | Drowning | Bot drowned while escaping | Retreat vector ignored water/lava/ground | Land-only candidate check | recovery tests | FIXED (unit); live UNVERIFIED |
| BUG-49-11 | P1 | BUILD_PHASE | “produced no verified result” | Free-text failure only | Typed `code`/`reason`/`missingCount` | action tests | FIXED (unit); live UNVERIFIED |
| BUG-49-12 | P2 | Auth log | “password authentication: configured” with profile none | Startup line ignored the profile | Explicit “no /login is sent” warning | code | FIXED (code) |
| BUG-49-14 | P0 | Unclimbable shafts | `no path from 2,33,2 to -1,64,4` after mining | Vertical 1×1 shaft removed the only return route | 1×2 staircase access shaft, floor kept, regression mines then climbs out | 14 mining tests | FIXED (unit); live UNVERIFIED |
| BUG-49-13 | P0 | Long mining actions | `action cancelled: exceeded 60000ms` | Every move/dig used the 12 s/20 s default, so one quota outlived the watchdog | One action deadline; move/dig timeouts and branch/mineOre loops clamp to the remaining budget | 35 mining/audit tests | FIXED (unit); live UNVERIFIED |

## Round 50 — detailed command terminal and responsive goto

**Evidence:** simulator + CLI command reports, unit tests for budgets/no-path/
formatting, `npm test` 568/568. **Live-server result UNVERIFIED.**

| ID | Priority | Area | Symptom | Root cause | Fix | Evidence | Status |
|---|---|---|---|---|---|---|---|
| BUG-50-01 | P0 | goto reliability | goto reported “took too long to decide path” | Long operator walks shared the 2.5 s / 10 ms autonomy A* budget | Operator budget 8 s / 25 ms, scaled on retry; task budget unchanged | policy + RealBot budget tests | FIXED (unit); live UNVERIFIED |
| BUG-50-02 | P0 | goto failure latency | same goto re-planned three times | `NoPath` was retried like a transient stuck path | Stop immediately on `noPath`/`PATH_NOT_FOUND`; empty unreached paths are not success | navigation + RealBot tests | FIXED (unit); live UNVERIFIED |
| BUG-50-03 | P0 | Command terminal | successful commands produced no terminal detail | Registry logged only failures; CLI printed a bare checkmark | Shared report formatter; success logging with rows/timings; CLI summary before JSON | command-format tests; simulator log | FIXED (unit/sim) |
| BUG-50-04 | P1 | goto diagnostics | no way to tell queue time from planning time | Navigation returned no timing split | `setupMs`, `planMs`, `followMs`, budgets; `from`/`requested`/`distance`; `commandMs`/`scheduling` | RealBot timing test; CLI/simulator output | FIXED (unit/sim); live UNVERIFIED |
| BUG-50-05 | P2 | Operator queue | commands could wait invisibly behind another command | `runExclusive` measured nothing | Per-bot queued/cancel/exec metrics exposed read-only | runtime-safety tests still pass | FIXED (unit) |


**Still open:** live confirmation of every item above; event-loop profiling on
the real host (construction site surveys/chunk parsing); climbable deep-mine
shafts (staircase fix is simulator-proven); live night-time death-loop and
`MINE_BLOCK` duration. All pre-existing live criteria remain UNVERIFIED.

## Round 51 — navigation model, fleet corridors and honest recovery

Each item was reproduced before the fix and is covered by a regression in
`tests/navigation-overhaul.test.js`, the navigation group or `tests/excavation-exec.test.js`.

| # | Symptom | Root cause | Fix |
|---|---------|------------|-----|
| 51.1 | A closed wooden door was treated as walkable | block reader only compared names; door state was ignored | `classifyBlock()` reads `open`/`half`, an unreadable door is closed, and `openDoors` only marks a closed door as openable |
| 51.2 | A fall could pass through a water/lava/leaf column | only the landing cell was validated | `fallTrajectorySafe()` validates every body cell from take-off to landing |
| 51.3 | An unloaded chunk could be planned as air | missing block fell through to a passable default | unknown is a hard stop (`DESTINATION_UNLOADED`); the mock and live readers share the rule |
| 51.4 | A bot that made one small step was reported stuck | detector compared displacement, not progress over time | sliding `NAV_STUCK_WINDOW_MS` window starts only after a real path update |
| 51.5 | A failed move could report success | exact moves accepted a nearby alternate stance | range 0 plans no alternate stance, and `ARRIVAL_UNVERIFIED` compares against the resolved `result.goal` |
| 51.6 | A hung long plan froze the other four bots | one 12k-node A* per candidate/segment with no shared deadline | one `NAV_PLAN_BUDGET_MS` deadline per move, segmented candidates, exit scans removed from the inner loop |
| 51.7 | Five-bot build failed at 26% verification | 350 ms plan budget starved the shared event loop under concurrent builds | default raised to 700 ms after repeated shared-window starvation under full-suite load; congestion defaults kept at 1.5/5000 |
| 51.8 | Quarry region R3 stayed `ACTIVE` with a stranded bot | a waiting bot fell into a neighbour's finished pit before its turn; the access staircase no longer connected, so the last top layer was unreachable | executor cuts a bounded one-block staircase (`_climbTo`) through authorised excavation cells, then repositions at the region top; mock navigation never teleports |
| 51.9 | A mock builder could report a navigation success without a plan | fixture path directly assigned the stance | fixture relocation is tagged `fixture: true`; normal `goTo` always plans |
| 51.10 | `path` printed a route without explaining it | no mode/terrain/dimension evidence in the result | `mode`, `terrainSummary`, `dimension`, `closestDistance` and the full planner diagnostics are returned; the dashboard draws the real route |
| 51.11 | A failed final exact step was reported as success | the long-route shrink fallback also ran on the final segment and kept the original `goal` while walking to a different stance | shrink is only allowed for an intermediate segment; an exact final destination fails honestly with its planner reason |
| 51.12 | A bot could not descend its own staircase | the new fall-trajectory gate rejected a one-block step-down because the take-off column's head cell was solid | a one-block step-down is entered from the side and only the landing body is required; deeper drops still validate the take-off column |
| 51.13 | Branch mining stopped under a one-block surface overhang | it always navigated to the next branch cell before digging, and the only standable stance was under the unbroken head block | dig from the current tunnel when the cell is already within the real 4.4-block reach; travel only when it is not |
| 51.14 | Builder could not clear an elevated natural obstacle on a mock site | clearing used the five-block dig reach while the fixture builder advertises a scaffold `buildReach` | the builder passes its declared build reach to the mock dig fixture; normal mining/excavation keep the five-block limit and no position is assigned |
| 51.15 | A destination in an unloaded chunk was rejected after a short wait | navigation treated unknown chunks as a final validation failure instead of travelling to where the server would load them | the manager now stages toward the target through real loaded stances (bounded stages/timeout), revalidates after each stage, and only reports `DESTINATION_UNLOADED` when no loaded frontier stance exists |

## Round 54 — movement repair from the live 14-second stall logs

The supplied live log (Paper 26.3 / protocol 777, five bots) showed a `path`
preview taking 14.4 s while every bot's client tick loop arrived 14.5 s late,
then a `goto` failing with "movement request was superseded" after 19 s of real
walking. Both were reproduced and are covered by
`tests/navigation-overhaul.test.js` (sliced planning, loop heartbeat, server
correction retry, honest supersession).

| # | Symptom | Root cause | Fix |
|---|---------|------------|-----|
| 54.1 | A `path` preview froze all five client tick loops for 14 s and forced a stall recovery on every bot | the command called the synchronous `planRoute()`, whose only boundary is a wall-clock deadline checked between expansions; nothing yields to the event loop | `PlanSession` keeps the full A* state across slices; `planRouteAsync()` runs a slice, yields with `setImmediate()` and resumes. The `path` command uses it with `NAV_PLAN_SLICE_MS`, reports `slices`/`max-slice`/`yields`/`loop-latency`, and the simulator's executor uses the same sliced planner |
| 54.2 | Live expansions cost ~2.2 ms each (6 303 nodes ≈ 14 s) | every read re-classified the same block (name regexes, collision shapes) and parsed `getProperties()` state for stone, dirt, air | per-plan classification cache keyed by position + door policy, and block state is parsed only for doors, trapdoors and fence gates (2.4× faster in the deterministic benchmark) |
| 54.3 | A successful-looking long `goto` failed as "movement request was superseded" after 19 s | Paper's `moved wrongly` correction fires `forcedMove`, which cancels *our own* claim; `isCurrent()` cannot tell that from a competing controller | `MotionArbiter` records the cancel reason per token; the manager classifies a teleport/stall re-anchor as `SERVER_CORRECTION`, re-claims the free arbiter and retries from the corrected stance, and only reports `MOVEMENT_SUPERSEDED` with `supersededBy` for a genuine takeover |
| 54.4 | A command result proved a route but not movement | results had no travelled-distance evidence | every navigation result now reports `started`, `progressed`, `distanceBefore`, `distanceAfter`, `finalPosition` and `arrivalTolerance` alongside `arrived`/`verified`; the terminal formatter prints them |
| 54.5 | One bot's plan could starve the rest of the simulated fleet | the mock executor still called the synchronous planner | the mock executor awaits the sliced planner, so the simulator shares the live concurrency model |
| 54.6 | `goto` reported a verified arrival while the bot stood ~2 blocks off the requested coordinate (`goto 1 65 2` stopped at `1,65,3`); a click inside a hillside resolved to the crest and then failed as "no path" | the command asked for `range 2` (2.75-block tolerance) and handed Y resolution to `adjustY`, whose column scan prefers the first standable cell upward | the command resolves the destination itself: a standable coordinate is an exact request (`range 0`, tolerance 0.75, `verifyArrival`); an air coordinate resolves to the nearest same-level stance within 2 blocks and is walked exactly; a solid coordinate is a "stand beside it" request bounded to 2 blocks. The result reports `exact`, `requested` and `goal` |
| 54.7 | `goto all` stacked the whole roster on one block | every bot received the identical coordinate and operator claims are never relocated by congestion policy | the command assigns each bot its own nearby standable stance before fan-out; each per-bot goal is reported, and the mock stance search honours the caller's radius cap instead of roaming four blocks |
| 54.8 | A budget-exhausted plan was reported as "no path" | `MockBot` mapped every planner failure to `PATH_NOT_FOUND` | an exhausted `time-budget` returns `PATH_PLAN_TIMEOUT` with an explicit "planning budget" message; the dashboards' move toast now says "Arrived" with the real distance instead of "Navigation started", and preview panels show slice/max-slice/loop-latency |

## Round 56 — website generated from the command registry

The website used to carry hand-written controls and command strings for a subset of the registry.
That made every backend rename a frontend edit and allowed a button to advertise grammar the
backend no longer accepted. The surface is now generated from one manifest; the tests in
`tests/command-manifest.test.js` cover the ten operator rules (coverage, schema consistency,
revision tracking, availability, internal marking, reachability, defaults/validation, preview
parity, stale refusal/jobs, dangerous confirmation).

| # | Symptom | Root cause | Fix |
|---|---------|------------|-----|
| 56.1 | A backend command change could leave a stale dashboard button | the frontend had its own knowledge of commands and no revision handshake | `GET /api/commands/manifest` publishes a revision hash + build identity; `/api/command` refuses `manifestVersion` mismatches with `409 OUTDATED_INTERFACE` and the client rebuilds from the new manifest |
| 56.2 | Availability was conflated with existence, so an offline bot made a control disappear or fail without explanation | no runtime requirement model | manifest entries keep their schema and report live availability (`NO_BOT_ONLINE`, `NO_READY_BOT`, `WORLD_NOT_LOADED`) separately; controls disable with the reason, while read-only inspections only require a connected bot |
| 56.3 | Every page needed bespoke markup for each command, and many commands had no website path at all | per-command forms and hand-built lines | `commandSchema.js` derives fields/defaults/validation/argv from the authored schema and `commandForm.js` renders bots, fleets, players, ores, items, enums, coordinates, numbers, checkboxes, subcommands, variants and options generically; a dock on every page lists its manifest-owned commands, and the Command Centre exposes all of them |
| 56.4 | The browser preview could disagree with the executed line | the client re-quoted arguments independently | `POST /api/commands/preview` serialises through the registry's canonical `serializeArg`, and the form displays the server line; a parity test covers goto/path/mine/team/players/storage/status |
| 56.5 | A long `goto` held the HTTP request open | one synchronous request per command | `{async: true}` returns `202` with a bounded job record; the UI polls `GET /api/commands/jobs/:id` and reports accepted → running → completed/failed, with a standard envelope and honest cancellation wording |
| 56.6 | Route preview and movement were easy to confuse, and the Navigation page offered no mode/tolerance | `goto`/`path` had one fixed policy and the page mixed raw actions | `goto`/`path` accept validated `--mode=<route mode>` and `--tolerance=<0-8>` options; Navigation renders separate generated preview (`path`) and execute (`goto`) interfaces, plus generated dialogs for inspect/come/follow/stop/return/regroup/formation, and keeps its result map from real planner payloads |
| 56.7 | The palette could only append a command name to a free-text field | command rows carried no schema | selecting a palette command opens its generated interface; typing a full line still runs the raw terminal path |
| 56.8 | Operators had no way to see which build/manifest the page was using | build ids existed only in Settings | the Command Centre shows schema version, registry revision, backend build and loaded frontend hash, and polls the manifest with an ETag so a deploy is detected without a reload loop |

## Round 57 — live reliability: beds, farming, slicing, construction and status

**Starting head:** `8bfd429`
**Evidence boundary:** no live Paper server was reachable from this sandbox. The
reported timings (farm 305 s / 292 s, 6 ms slices measuring 94–168 ms,
auto-advance 1.9–4.2 s, status refresh up to 2.6 s, `sleep spawn all` with
1 `UNREACHABLE`, 3 `NO_BED`) were reproduced as code paths and fixtures, not as
a live-server acceptance claim.

| # | Symptom | Root cause | Fix | Regression |
|---|---------|------------|-----|------------|
| 57.1 | `sleep spawn all` returned `NO_BED` for three bots even though a bed item was carried | `ensureSpawnPoint()` only scanned and claimed; `ensureBed()` existed but only `sleep()` called it | the claim path now places a carried bed when the scan is empty, re-scans, claims and reports `placed`; a failed placement is part of the `NO_BED` reason | `tests/bed-spawn-crops.test.js` — carried bed is placed |
| 57.2 | The one remaining `sleep spawn` failure was `UNREACHABLE` while the client was stalled | the command skipped the gameplay-ready gate used by `sleep <bot>` | each target is checked first and returns `BOT_NOT_READY` with its real status, skipped rather than failed navigation | `tests/bed-spawn-crops.test.js` — `BOT_NOT_READY` |
| 57.3 | `farm all` reported successes while harvesting zero crops; an empty field looked healthy | `harvestAll()` returned `ok: true, idle: true` when no crop was found | no-crop/no-mature/zero-harvest now returns `ok: false`, `idle: true`, a typed `code` and a reason; only a real harvest is `ok` | `tests/farming.test.js` — nothing-to-harvest is not success |
| 57.4 | Four `farm all maintain` bots were called failed without distinguishing "no work" from broken navigation | fleet `failed`/`skipped` counted the per-row `skipped` array of immature crops as a boolean, and idle rows as failures | fleet summaries require `skipped === true`, count `idle`, and keep navigation/dig failures in `failed`; terminal and web rows print **idle** vs **FAILED** | `tests/command-format.test.js` — idle fleet row/header |
| 57.5 | A farm run took 292–305 s; each harvest attempted movement even when standing beside the crop | `harvest()`, `_plantAt()` and `collectDrops()` always asked the pathfinder, including for adjacent work and drops at the bot's feet | work inside a four-block reach and drops within 0.75 blocks skip navigation; the real adapter still waits for the real pickup packet before reporting collection | `tests/farming.test.js` — no path request inside reach; `tests/realbot-verification.test.js` still proves no fake pickup |
| 57.6 | 6 ms route slices measured 94–168 ms and starved all five client tick loops | the first slice had no measured cost and allowed 64 expansions; the absolute deadline was only checked every 64 expansions | the first slice is capped at eight expansions, the cap is recomputed from the first measured expansion, and the deadline is checked on every expansion; `sliceOverruns` is reported | `tests/navigation-overhaul.test.js` — first-slice cap |
| 57.7 | Construction auto-advance took 1.9–4.2 s per invocation and ignored its action budget in the build phase | `autoAdvance()` used the default 400 actions and `_runConstruction()` always ran 80 builder iterations | autonomous ticks pass 48 actions, the construction phase maps that budget to iterations, and the result reports `actionBudget`/`durationMs` | `tests/construction.test.js` — bounded auto-advance options |
| 57.8 | Status refresh could block the loop for up to 2.6 s | `_scheduleStatusRefreshes()` refreshed every bot inside one `setImmediate` | one bot is refreshed per event-loop turn; the total duration and any slow single controller are still logged | `tests/runtime-safety.test.js` — one refresh per turn |
| 57.9 | The dashboard showed chunk view 2 without saying whether the client ignored the configured distance | the effective cap and the requested value were not both in the snapshot | `/api/state` diagnostics now report `viewDistance`, `requestedViewDistance` and `viewDistanceMax`; the cap is deliberate for a five-bot process | `tests/dashboard-status.test.js` — view-distance fields |
| 57.10 | The daytime auto-sleep tick returned `ok: true` when no spawn point could be set | the tick reported the nested `spawn` failure but its own verdict stayed green | the tick now returns `ok: false` with the `NO_BED`/placement reason when spawn maintenance fails | `tests/bed-spawn-crops.test.js` — daytime tick without a bed |
| 57.11 | A team rescue or healing pass could take movement away from a bot running an operator command | `autoRescue`/`assistHealing` chose the nearest healthy bot without knowing about command locks | both accept an `exclude` predicate; the runtime excludes bots holding `commandLocks`, so the operator command keeps ownership and another teammate is chosen | `tests/combat.test.js` — rescue/healing skip locked bots |

All Round 57 rows are `FIXED (unit)` unless a live server is later used to verify them.


## Round 58 — crop ownership, lease cleanup and advertised failure codes

**Starting head:** `4439d13`
**Evidence boundary:** no live Paper server was reachable. These rows were reproduced
in the simulator/fixtures and are `FIXED (unit/sim)`, not live-server acceptance.

| # | Symptom | Root cause | Fix | Regression |
|---|---------|------------|-----|------------|
| 58.1 | Five bots on one ripe field reported four failed harvests | harvesting had no shared crop lease; every bot chose the same crop and the late dig found the block already removed | `FarmingController` takes `crop:<x,y,z>` from the fleet `ResourceReservations` for each harvest, re-checks the lease inside `harvest()`, and releases it in `finally`; a teammate-held crop returns `RESERVED` without digging | `tests/farming.test.js` — a leased crop is not dug and the lease is released |
| 58.2 | A healthy fleet waiting on teammate crop leases was counted as `failed` and painted red | fleet summaries had no deferral class; `maintain()` also lost the harvest's `reserved` count and labelled the run idle | fleet rows expose `deferred`, exclude it from `failed`, and render **deferred** in the terminal and web result; `maintain()` propagates `reserved` and keeps it out of `idle` | `tests/command-format.test.js`, `tests/command-manifest.test.js`, `tests/farming.test.js` |
| 58.3 | A thrown bed sleep left the only bed locked for ten minutes | `sleep()` released the reservation only on its explicit failure branches; an adapter throw skipped release | the post-reservation body is wrapped in `try/finally`, and a thrown/negative adapter result returns `SLEEP_FAILED` after releasing | `tests/bed-spawn-crops.test.js` — thrown sleep releases the bed lease |
| 58.4 | A disconnected bot kept its bed lock until TTL expiry | disconnect released resource leases only; the sleep controller's task-board reservation was separate | `_releaseBotLeases()` releases resource leases and calls `sleep.release()` on both dashboard disconnect and unexpected offline detection | `tests/runtime-safety.test.js` — disconnect releases both leases |
| 58.5 | The command catalogue did not advertise farm/sleep failure codes, including the new `RESERVED` and `SLEEP_FAILED` | `errorCodes` was populated for `mine`/`chop` only | farm advertises crop/harvest/maintenance/lease codes; sleep advertises bed/spawn/sleep codes; the generated Commands page displays them | `tests/command-manifest.test.js` manifest build |
| 58.6 | `farm all plant wheat 6` reported 5 x 6 planted, but the world held one six-crop plot | all five bots selected the same nearest flat site in the same tick; nothing reserved the plot before tilling | `_flatPlot()` claims every plot cell through the fleet `ResourceReservations` (`farm:<x,y,z>`) before returning a site; a conflicting site is skipped and the next anchor is tried, and a failed preparation releases its new cells | `tests/farming.test.js` — concurrent planters get disjoint plots and 12 real crops |
| 58.7 | `farm all` printed `FAILED` when four bots harvested and one found nothing ripe | the terminal/web header only knew success, idle-only and deferred-only; any other `ok:false` became a failure | a fleet with completed rows, no failed rows and `partial: true` is labelled **partial** (warning tone in the web result); any real failed row still prints `FAILED` | `tests/command-format.test.js` — partial vs real failure; `tests/command-manifest.test.js` — web heading |
| 58.8 | `farm all` reported `HARVEST_FAILED` for a bot whose scanned crop a teammate harvested first | the scan-to-dig gap was treated as a broken harvest; a vanished/replanted target became a failure or was silently skipped | a target that changed after the scan is `TARGET_GONE`/`contended`; it is counted separately from `failed` and rolls into `deferred`, with code `CONTENDED` when no crop was harvested | `tests/farming.test.js` — crop removed between scan and dig is contention |

## Round 59 — reopened objectives, worn armour, real queue reset, failure cleanup and excavation verification

**Starting head:** `4fa0809`
**Evidence boundary:** no live Paper server was reachable from this sandbox.
These rows are `FIXED (unit/sim)`, not live-server acceptance. Reproduced with
fixture probes, targeted tests and the running simulator's local HTTP API.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 59.1 | P1 | Task board retry | After `reopenObjective()`, a PENDING task was still blocked by the old owner's `task:`/resource lock and region; a second bot got `region conflict with <old owner>` until the TTL expired. | The retry primitive cleared `claimedBy` but never called `_releaseTaskResources()`. | Release the task lock, resource locks and spatial region before clearing the old owner. | `tests/team.test.js` — reopening releases locks/region and another bot can claim. |
| 59.2 | P1 | Survival / armour truth | `SurvivalController` equipped armour through `equipItem(name, slot)`, bypassing the slot-aware adapter; MockBot recorded no worn pieces, status counted carried armour as worn, and a real bot was asked to re-equip the same gear every tick. | `armorPoints()` summed the merged inventory (main + equipped), and survival never used `equipArmor()`. | RealBot scores only inventory slots 5-8; MockBot tracks `armorPieces` and scores only those; survival prefers `equipArmor()`, reports newly equipped pieces once, and only counts real worn gear. | `tests/survival.test.js` — four pieces are worn, score > 0, second tick equips nothing; RealBot/MockBot armour contract tests. |
| 59.3 | P1 | Join queue reset | `queue cooldown reset` and `POST /api/queue/reset-cooldown` cleared runtime mirrors but not the authoritative `JoinScheduler`; the next failure copied the old pause and strike level straight back. | Two sources of truth; the reset path didn't call the scheduler. | `JoinScheduler.reset()` plus `runtime.resetJoinCooldown()`; both the command and HTTP route use it and return the scheduler snapshot. | `tests/runtime-safety.test.js` — fresh first-strike pause after reset; `tests/dashboard-status.test.js` — HTTP route clears the scheduler. |
| 59.4 | P2 | Disconnect cleanup | A thrown `bot.summary()` marked the bot disconnected and released its tasks but left its tree/ore and bed leases held until TTL. | The state-sync catch path omitted `_releaseBotLeases()`. | Release the bot's leases at the same transition that marks it disconnected. | `tests/runtime-safety.test.js` — a failed state sync frees `tree:4,4`. |
| 59.5 | P2 | Excavation verification | An executor whose loop ended `completed` while the independent region verifier still found target blocks returned `ok: true`; the task stayed CLAIMED/ACTIVE and was never retried. | Completion trusted the executor status and ignored verifier failure; only `stopped`/`error` failed the task. | Completion requires both executor status and verifier evidence. Incomplete verification (and `inventory-full`) fails the task with retry and clears the assignment. | `tests/excavation-exec.test.js` — unverified “completed” run becomes PENDING with a verification reason. |
| 59.6 | P3 | Crafting-table placement | `_ensureCraftingTable()` ignored a failed `goTo` and still called `placeBlock` from an unknown position, producing a misleading placement error. | Return value discarded, unlike `ensureFurnace()`. | Return `cannot reach the crafting-table site: …` before any placement attempt. | `tests/inventory-storage.test.js` — zero placements after an unreachable route; crafted table stays held. |

Remaining observations from this round: the repeated-`plantCrops()` plot-lease
retention recorded here was fixed in Round 63 (63.2); there is still no
fleet-wide combat-target lease; container opens are server-authoritative but not
serialised by a fleet lock.

## Round 60 — excavation stop/ownership boundaries and the five-bot documentation truth

**Starting head:** `34ac827`
**Evidence boundary:** no live Paper server was reachable from this sandbox.
These rows are `FIXED (unit/sim)` unless stated otherwise.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 60.1 | P1 | Excavation stop | Start an excavation, then stop it before any worker begins. All four board tasks stayed `ACTIVE`, with 4 task locks, 4 spatial regions, 4 claims and the old bot assignments; the fleet stayed blocked until TTL/restart. | `stop()` only released executors present in the executor map and used `release()` (PENDING) rather than cancelling the objective's work. | Cancel every non-terminal region task, release its locks/region, clear matching bot assignments and the `activeExcavation` fact. | `tests/excavation-exec.test.js` — stop leaves 0 locks/regions/claims and all owners `IDLE`. |
| 60.2 | P2 | Excavation control scope | `pause()`, `resume()` and `stop()` iterated the manager-wide executor map, so controlling one excavation also paused/stopped workers belonging to another site. | The map is keyed by task id without filtering by excavation. | Scope every control to the task ids owned by the requested excavation. | `tests/excavation-exec.test.js` — only the own executor receives pause/resume/stop. |
| 60.3 | P1 | Excavation ownership | `executeTask()` accepted a stale task object after its claim had expired, been preempted or been cancelled; it could dig a region for a bot that no longer owned it. | Ownership was checked in the scheduler, not at the execution boundary. | Refuse terminal, unclaimed or foreign-owned board tasks before creating an executor. | `tests/excavation-exec.test.js` — foreign, cancelled and unclaimed tasks are refused without touching the world. |
| 60.4 | P1 | False excavation success | If ownership changed while a long executor ran, `board.complete()` rejected the completion but `executeTask()` still returned `ok: true` and broadcast phase completion. | The return value of `complete()` was ignored. | Re-check live ownership before updating units; reject the result, keep the new owner's task and clear only the stale assignment. | `tests/excavation-exec.test.js` — a preempted completion returns `completion rejected`, task stays owned by the other bot. |
| 60.5 | P2 | Paused excavation | A paused excavation with a claimed task still moved the bot to the region and carved the access staircase before waiting, because setup ran before the first pause check. | `ExcavationExecutor.run()` checked pause state only in the layer/dispatch loops. | Wait before access carving, again before the layer walk, and continue through the existing pause checks. | `tests/excavation-exec.test.js` — no movement/dig while paused; resume completes and the world changes. |
| 60.6 | P2 | Verifier exception | A block read that threw during `verifyRegion()` rejected `executeTask()` and left the board task `ACTIVE`/`CLAIMED` forever. | The verifier call was outside the error path. | Convert the throw into the normal retry failure, clear the stale assignment and record `verification_error`; the whole-site verifier also ends `INCOMPLETE` instead of `VERIFYING`. | `tests/excavation-exec.test.js` — thrown verifier leaves `PENDING`, no claim, reason recorded, one fewer lock/region. |
| 60.7 | P2 | Documentation truth | README opened with “Ten autonomous Minecraft bots”, listed five retired usernames in the fixed roster, rotated “ten accounts”, and `.mc-auth.example.json` contained all ten old names while `config.BOT_NAMES` is five. | Documentation/example credentials outlived the roster reduction. | Publish exactly the five configured names in README and the credential example; mark the ten-bot chunk measurements as historical. | `tests/readme-consistency.test.js` — README roster equals `BOT_NAMES`; example credential keys equal `BOT_NAMES`. |

Remaining observations: multi-excavation operation still shares one coordinator
assignment slot per bot (only one active task per bot is normal), and the live
Paper server remains unverified from this environment.

## Round 61 — V6.1 release gate: multiple excavations and equal-priority movement

**Starting head:** `8f8b6df`
**Version:** `6.1.0`
**Evidence boundary:** no live Paper server and no browser engine were reachable
from this sandbox. These rows are `FIXED (unit/sim)`; the release notes label
local HTTP separately and do not claim live acceptance.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 61.1 | P1 | Excavation manager | Calling `start()` for a second site while the first was active created a second objective and overwrote the coordinator's one assignment per bot; the first site's tasks stayed `ACTIVE` but had no working owner. | The manager had no single-active-site guard, and the team coordinator supports one assignment per bot. | Refuse a second active start with `EXCAVATION_ACTIVE`, return the active summary and do not mutate the preview or the first assignment. Multi-site execution is deferred to V7.0 after per-bot multi-assignment exists. | `tests/excavation-exec.test.js` — second start refused; first assignment task ids and all four `ACTIVE` tasks unchanged. |
| 61.2 | P1 | Navigation movement owner | A second independent task at `task` priority could silently replace an active task path; the first task then received `MOVEMENT_SUPERSEDED` although it had done nothing wrong. | `MotionArbiter.claim()` only rejected strictly lower priority and allowed every equal-priority claim, including a different owner. | Reject an equal-priority claim at `routine`/`task` level when the owner differs. The same owner may refresh (follow/escort), and `recovery`/`operator`/`emergency` keep equal-priority pre-emption. | `tests/navigation-path.test.js` — different task blocked, same-owner refresh allowed, operator pre-empts; `tests/connection-lifecycle.test.js` — the second task never reaches pathfinder. |
| 61.3 | P1 | Excavation verification dimension | Whole-site verification and the manual `verify` action read every block through the first attached adapter, even if that bot was in the Nether while the plan was measured in the Overworld. A wrong-dimension read could pass or throw, and the report never named the world. | `_maybeFinish()` and `verify()` used `this.adapters.values().next().value`; work execution had no dimension guard. | Record `plan.dimension`/`sourceBot` from the measuring adapter; prefer source, worker or supervisor in that dimension; refuse work when a bot's known dimension differs; refuse verification when no matching bot is attached. Expose `dimension`/`sourceBot` in status. | `tests/excavation-exec.test.js` — wrong-dimension worker refused before digging; verification skips a first Nether adapter; manual verify reports `no attached bot in overworld`. |
| 61.4 | P2 | Disconnect reassignment scope | `handleBotDisconnected()` moved each reassigned region through `assign()` without an excavation id, so `assign()` re-resolved “the active excavation” rather than the one being repaired. One active site hides the defect; it becomes wrong as soon as multi-site execution exists. | `assign()` had no excavation parameter and its internal `this.get()` chose by creation time. | Accept an optional excavation id and pass `exc.id` from disconnect reassignment; the CLI path keeps the existing default. | `tests/excavation-exec.test.js` multi-site guard plus the reassignment path; full suite regression. |
| 61.5 | P2 | Excavation restart after incomplete verification | A completed site whose whole-site verification returned `INCOMPLETE` (for example no bot in the right dimension) still counted as the active site. The new single-site guard would then refuse every later start and the operator had to know to stop a finished site first. | The guard used `get()`, which deliberately includes `INCOMPLETE` for reporting. | Refuse only live statuses (`ACTIVE`, `PAUSED`, `VERIFYING`); a finished `INCOMPLETE` report no longer owns live work. | `tests/excavation-exec.test.js` — an INCOMPLETE site can be followed by a new start; live statuses are still refused. |

Release metadata: `package.json`, `package-lock.json`, terminal banner, README,
`CHANGELOG.md`, `V6_1_RELEASE_NOTES.md` and the runtime build identity now agree
on `6.1.0`. `tests/version-consistency.test.js` and the consistency step of
`npm run validate` pin that agreement.

Remaining observations: one assignment per bot remains the coordinator limit;
multi-excavation is refused by design. Fleet-wide combat-target leasing,
container serialisation and live/browser evidence remain V7.0 backlog items, not
V6.1 fixes.

## Round 62 — post-6.1 concurrency, layout and teamwork hardening

**Starting head:** `bfd46b1`
**Version:** `6.1.0` unchanged; these are post-release hardening fixes, not a new
release claim.
**Evidence boundary:** unit and DOM-free harness only. No browser engine and no
live Paper server were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 62.1 | P1 | World snapshot concurrency | Two operators request the same world snapshot. The first closes the tab; the shared scan aborts and the second operator receives `ABORTED` despite still waiting. | The coalesced scan used the first request's `AbortSignal`, so one waiter's cancellation cancelled the shared work. | Each waiter detaches independently and the scan is aborted only when the last waiter leaves. The scan owns a private `AbortController`. | `tests/world-view.test.js` — cancelling one coalesced request leaves the peer with complete columns; cancelling all waiters releases the slot. |
| 62.2 | P2 | Live World renderer | Every animation frame called `getBoundingClientRect()`, forcing synchronous layout at 30 fps even when the canvas had not changed size. | The frame loop measured layout instead of relying on its `ResizeObserver` and the page's post-morph resize call. | Measure on mount, observer callback and explicit `resize()` only; the frame loop no longer measures layout. | `tests/world-page.test.js` — a rendered frame must not increase layout measurements. |
| 62.3 | P2 | Dashboard fallback polling | A backend slower than the poll interval received one new `/api/state` and one new `/api/logs` request every interval, stacking sockets and memory. | Timer callbacks had no in-flight guard. | Skip a tick while the previous tick is still running; the next tick resumes after it settles. | `tests/dashboard-store.test.js` — a slow state/log request is not duplicated by the next tick. |
| 62.4 | P1 | Teamwork assignment reconciliation | A connected bot's action stops heartbeating; its claim expires and the task becomes `PENDING`, but the coordinator keeps the assignment. The bot is excluded from `idle` and owns no work indefinitely. | Reconciliation removed an assignment only for terminal tasks or a different non-null owner, not for `claimedBy = null`. | Require the task to be currently `CLAIMED`/`ACTIVE` and owned by the assigned bot; otherwise release the assignment so allocation can re-claim or replace it. | `tests/team.test.js` — an expired claim produces a release record and every surviving assignment matches current ownership. |
| 62.5 | P2 | Teamwork disconnect cleanup | Reconnecting a bot emitted `TASK_RELEASED` for its completed tasks and cleared their `claimedBy` audit identity. | Disconnect iterated every task with `claimedBy === name`, including `COMPLETED` rows. | Release only `CLAIMED`/`ACTIVE` work; completed attribution is immutable through a reconnect. | `tests/team.test.js` — completed task keeps its owner and no release event is emitted on disconnect. |
| 62.6 | P1 | Action/status scan order | A nearest oak log at `(-1,64,-1)` was missed when a 2 ms status budget expired during the first reads; the full suite intermittently failed the near-first contract. | The walk iterated `dz` outer and every `dx` along a line before the adjacent `z` cells, so the first lookups were a straight line, not the near ring. | Precompute a radius-cached order that visits the 3×3 near ring before the original axis walk (the large-task variant keeps the close x row to avoid cold z-column cost). Guarantee those near lookups before the budget can end the scan. | `tests/dashboard-performance.test.js` — deterministic clock expires instantly but the near log is still found; woodcutting radius-64 tests still find a tree at x=49. |
| 62.7 | P2 | Action scan budget timing | The first version of the new scan order built and sorted 16 641 offsets inside the timed window. A cold 6 ms tree scan expired before its fourth lookup and found no tree at x=49. | `startedAt` was captured before the scan-order setup. | Build/reuse the scan order first, then start the lookup budget. | `tests/mining-teamwork.test.js` and `tests/woodcutting-safety.test.js` — radius-64 scans still find the charged tree; the full scan test remains bounded. |

**Dependency audit:** `npm audit --omit=dev` reports 6 moderate advisories in the
`minecraft-protocol`/`prismarine-auth`/`yggdrasil`/`uuid` chain. The suggested
fix is a major `minecraft-protocol` change; it was not applied without a
protocol-compatibility test and live-server validation. Recorded here rather
than silently forcing a downgrade.

Remaining observations: `BUG-27-10` (live event-loop blocking), fleet combat
target leasing, container serialisation and browser/live acceptance remain open.

## Round 63 — objective terminal-state invariant and command/job audit

**Starting head:** `fb1f1f3`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests only. No live Paper server and no browser
engine were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 63.1 | P2 | Task board objective lifecycle | Create an objective whose tasks are all `optional: true`, claim its only task and fail it with `retry: false`. The task becomes `FAILED`, but the objective remains `ACTIVE` forever with a degraded entry and no claimable work. The same stuck state occurred when an operator cancelled the last open task of any objective. | `refreshObjectiveProgress()` only completed objectives. Optional failures intentionally skipped the objective-failure branch in `fail()`, and `cancel()` did not refresh the objective at all. An objective with zero non-terminal tasks therefore had no transition to a terminal state. | Refresh now closes an `ACTIVE` objective when every task is terminal and no required deliverable completed: `FAILED` if any task failed, otherwise `CANCELLED` for an operator cancellation. Both carry `blockedReason` and `completedAt`; only the failure path records `failure`. `cancel()` refreshes the owning objective. The completion path marks the objective `COMPLETED` before cancelling leftover optional work so the recursive refresh cannot publish a duplicate event. | `tests/optional-tasks.test.js` — optional-only failure ends `FAILED`, last-task cancellation ends `CANCELLED`; cancelling optional work while required work is open stays `ACTIVE`. |
| 63.2 | P2 | Farming plot leases | After two bots plant six crops each, `ResourceReservations` holds 18 `farm:` leases for the full ten-minute TTL even though both plots are planted. Every run of `farm all plant` on an established farm adds more; a teammate can be told the soil is reserved long after it is free. | `_preparePlot()` claims every plot cell before tilling, but `plantCrops()` never released the successful plot; only an aborted site released its newly acquired keys, and reentrant keys were skipped even on abort. | `_releaseFarmLease()` releases the union of `leaseKeys`/`leaseNewKeys` and clears them in place; the successful plot is released in a `try/finally` after the planting loop, and an unusable/aborted site releases the full owned set. | `tests/farming.test.js` — after two planting runs the reservation count is 0, the published plot advertises no keys, and the second run still gets a distinct real plot. |
| 63.3 | P3 | Farming animal cooldowns | `_animalCooldowns` keeps an entry for every animal ever fed. Entity ids are never reused, so the map grows for the process lifetime on a busy server. | The map was only written, never pruned; the five-minute cooldown is a timestamp, not a retained entity. | Prune entries older than `ANIMAL_FEED_COOLDOWN_MS` at the start of `feedAnimals()`; live cooldowns still prevent double-feeding. | `tests/farming.test.js` — a stale cooldown is removed, a fresh one is retained. |
| 63.4 | P1 | Teamwork rescue lifecycle | After a rescuer is dispatched, the victim recovers and the emergency resolves, but `coordinator.rescues` still contains the responder. `activeBots()` excludes it forever, so the team permanently loses one worker after the first rescue; the role can stay `RESCUER` when the responder also had an assignment. | `EmergencyManager.refresh()` returned resolved ids that the coordinator discarded. Nothing cleared `rescues`; `clearRescue()` had no caller and did not restore a held task's role. | Every tick releases rescue records whose emergency is no longer `ACTIVE`, emits `RESCUE_RELEASED`, and `clearRescue()` restores the assignment's role or `IDLE`. | `tests/team.test.js` — a healed victim clears the rescue record and the freed bot receives new work; `RESCUE_RELEASED` is emitted. |
| 63.5 | P1 | Teamwork rescue reassignment | When the only dispatched rescuer disconnects or dies while the victim is still critical, the emergency's plan has `dispatchedAt` set forever. The coordinator never re-plans, so the victim receives no replacement even though other healthy bots are available. | The dispatch marker was treated as permanent; responder liveness and the rescue record were never checked. | Before skipping a dispatched plan, verify at least one planned responder is connected, alive and still carries this emergency's rescue record. If none are live, clear the stale records, reset the plan and dispatch a replacement; emit `rescuesReplanned` evidence. | `tests/team.test.js` — after all original responders are marked unavailable, the next tick plans a different rescuer for the same victim. |

Audit items examined and **not** filed as defects in this round:

- `src/commands/registry.js` — `validate()` intentionally checks command
  existence and argument counts; alias/subcommand normalisation happens through
  `serialize()`/`execute()`. Adding a second grammar validator would duplicate
  the registry's normalisation rather than fix a demonstrated failure.
- `src/commands/jobs.js` — `cancel()` is documented and exposed as a request
  that detaches the client, not a backend stop; the UI repeats that message and
  the handler remains the only cancellation authority. Retention evicts only
  terminal jobs, so a table of 120 live jobs can exceed the soft limit, but a
  live record is deliberately not dropped. This is a documented trade-off, not
  a new regression.
- The earlier optional-only probe was confirmed as the objective-terminal bug
  above; it was not a `plans.js` dependency bug. The PERIMETER task depends on
  WALLS, verified with line-numbered reads.

Remaining observations: `BUG-27-10`, fleet combat-target leasing, container
serialisation, per-bot command concurrency at the registry boundary, browser
E2E and live Paper acceptance remain open.

## Round 64 — emergency expiry and movement-claim ownership

**Starting head:** `2c8cd7a`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests and deterministic simulation only. No live
Paper server and no browser engine were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 64.1 | P2 | Teamwork emergency expiry | A victim at health 3 reports an emergency, then disconnects. Its state row stays in the coordinator until the ten-minute cleanup. After the 90-second emergency TTL, `refresh()` still returns no resolved id and the emergency stays ACTIVE; the rescuer remains excluded from allocation. | `refresh()` only treated an absent state row as lost telemetry. A disconnected row remains present, so the stale `health: 0` snapshot made `calm` false and blocked expiry. | Treat `connected === false` or `spawned === false` as missing telemetry. After `ttlMs`, resolve as `UNCONFIRMED` with `confirmedSafe: false` and a disconnected outcome reason; the coordinator release loop then frees the rescuer. | `tests/team.test.js` — TTL boundary leaves it ACTIVE, then resolves UNCONFIRMED; the coordinator clears the rescuer's record and role. |
| 64.2 | P2 | Navigation fleet claims | A bot starts a task move and its executor is held. A second equal-priority task request is rejected with `MOVEMENT_BUSY`, but the fleet table ends with zero active claims while the first move still runs. | `_navigateOnce()` claimed/relocated the fleet destination before the motion arbiter, then released the bot's fleet claim on rejection. Fleet claims are keyed by bot name, so this deleted the running request's claim. | Claim the arbiter first; a losing request returns without touching fleet state. Only an accepted request claims/relocates its destination, and the arbiter snapshot goal is updated after relocation. | `tests/navigation-path.test.js` — the second request is busy, the first claim remains at its real target, and the first move completes. |

Remaining observations: `BUG-27-10` (live event-loop blocking), fleet combat
target leasing, container serialisation, browser E2E and live Paper acceptance
remain open.

## Round 65 — movement cleanup, container windows and disconnect roles

**Starting head:** `8d5881e`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests and failure injection only. No live Paper
server and no browser engine were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 65.1 | P2 | Navigation fleet claims | A held task move is superseded by an operator move to a new stance. When the task executor settles, the fleet table loses the operator move's claim while that move is still running. | The `finally` block released fleet state by bot name, so the superseded request deleted the replacement claim. | `FleetCongestion.release(name, claim)` releases only when the supplied claim object is still current; the manager passes the claim it received. Corridors are untouched on mismatch. | `tests/navigation-path.test.js` — the replacement claim survives the old request's cleanup and the operator move completes. |
| 65.2 | P2 | Inventory container windows | A thrown `deposit()` or `withdraw()` leaves the container window unclosed; failure injection observed `closed: 0`. | Transfer, contents read and close were an unguarded sequence, unlike the bed-storage path. | `_runContainerTransfer()` always closes in a cleanup step, preserves the original transfer error, and updates the ledger only after a successful read. | `tests/inventory-storage.test.js` — thrown deposit and withdraw reject with the adapter error and close once. |
| 65.3 | P3 | Teamwork disconnect state | A miner marked disconnected still publishes role `MINER`; a reconnect does not clear it because the next tick only fills missing roles. | `setDisconnected()` cleared assignments/rescues but not `roles`. | Set the disconnected bot's published role to `IDLE`. | `tests/team.test.js` — assignment is cleared and the role is `IDLE` after disconnect. |
| 65.4 | P2 | Fishing task bounds | `FISH --params casts=10` bypasses the terminal 1–3 cast validator; `FishingController.tick()` loops over the raw task value, so a crafted task can keep one bot fishing for an arbitrary number of casts. | The controller trusted its caller; the bound existed only in command validation/metadata. | Clamp casts to `MAX_CASTS` (3), minimum one, inside the controller. | `tests/v4-features.test.js` — a successful stubbed cast receives 10 requested casts and executes exactly 3. |

Remaining observations: `BUG-27-10` (live event-loop blocking), fleet combat
target leasing, container serialisation, browser E2E and live Paper acceptance
remain open.

## Round 66 — fleet relocation truth, reservation bounds and duplicate reconnect events

**Starting head:** `a2a7586`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests and failure injection only. No live Paper
server and no browser engine were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 66.1 | P2 | Resource ledger retention | With 100 active reservations and a cap of 100, every new reserve/release cycle adds one inactive row that is never trimmed: length 101, 102, … 106 after five cycles. | `_trimReservations()` returned when `inactive.length <= excess`, so exactly the number of rows needed to return to the cap was left behind. | Trim when `inactive.length < excess` is the only reason not to drop; drop exactly `excess` otherwise. | `tests/team.test.js` — 100 active reservations then five reserve/release cycles keep the array at 100 rows. |
| 66.2 | P2 | Navigation fleet relocation | A second claim relocates from `(0,65,0)` to `(-1,65,-1)`. `nearestStandable()` skips its centre, so the executor is sent to `(-2,65,-2)` while the fleet claim remains at `(-1,65,-1)`. If the relocated cell is not standable, the goal falls back to `(0,65,0)` while the claim still advertises the empty offset. | Relocation tested standability by searching neighbours instead of testing the chosen cell, and the fleet claim was never synchronised with the goal handed to the executor. | Test the relocated cell with `standableAt()` first; fall back to `nearestStandable()` only when needed. Then set the claim's position to the settled goal and recompute `relocated`. | `tests/navigation-path.test.js` — flat ground keeps claim and goal equal; a sparse offset falls back to the original stance, claim included, with `relocated: false`. |
| 66.3 | P3 | Team reconnect events | A reconnect that changes both `connected` and `spawned` from false emits `BOT_CONNECTED` twice. The event log and any team-comms consumer see two connect notifications for one session. | `updateBot()` had two independent connect branches: the connected transition and the spawned transition. | Track whether the first branch announced the connection and skip the second announcement. A first observation or a spawn-only transition still emits once. | `tests/team.test.js` — disconnect then reconnect sends exactly one `BOT_CONNECTED`. |

Remaining observations: `BUG-27-10` (live event-loop blocking), fleet combat
target leasing, container serialisation, browser E2E and live Paper acceptance
remain open. The `findStorage()` stale-ledger ordering trade-off noted in round
65 was re-examined but not filed without a reproducible live failure.

## Round 67 — spawn memory, stale storage discovery and owner-release retention

**Starting head:** `041d9a4`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests and deterministic simulation only. No live
Paper server and no browser engine were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 67.1 | P2 | Sleep / team memory | `SleepController.claimSpawn()` succeeds and stores a spawn anchor, but team memory contains no `SPAWN` observation. A direct observe of the same record returns `unknown observation type: SPAWN`. | `TeamMemory.OBSERVATION_TYPES` did not include `SPAWN`, although the sleep controller has always published that type. `observe()` rejected every claim silently. | Add `SPAWN` to the supported observation types; the existing validation and deduplication apply unchanged. | `tests/bed-spawn-crops.test.js` — a verified `ensureSpawnPoint()` creates exactly one `SPAWN` observation at the bed foot with the adapter's spawn position. |
| 67.2 | P2 | Inventory storage discovery | A ledger still lists a broken chest nearer than a real chest. `findStorage()` returns the air block, so `deposit()` fails and never tries the live chest farther away. | `findStorage()` selected the nearest registered row without checking what block is actually there; the world-discovery branch only ran when no rows existed. | Inspect up to 16 registered rows nearest-first; use the first whose block is a real container. Keep the nearest unreadable row as a fallback for unloaded chunks, and discover world containers when every registered row is known not to be one. | `tests/inventory-storage.test.js` — stale near row plus live farther chest selects the live chest and deposits into it. |
| 67.3 | P3 | Resource ledger owner release | After 101 active reservations with a 100-row cap, `releaseOwner()` sets all 101 inactive but the table remains at 101 rows; nothing calls the retention trim. | `releaseOwner()` mutated rows directly and never invoked `_trimReservations()`; trimming lived only in reserve/commit/release. | Trim after releasing a non-zero number of reservations. | `tests/team.test.js` — `releaseOwner()` over 101 reservations returns 101 and leaves 100 retained rows with zero active. |

Remaining observations: `BUG-27-10` (live event-loop blocking), fleet combat
target leasing, container serialisation, browser E2E and live Paper acceptance
remain open.

## Round 68 — expired claims, terminal progress and lock waiter cleanup

**Starting head:** `7f5eb9b`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests and deterministic simulation only. No live
Paper server and no browser engine were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 68.1 | P2 | Task lease renewal | A task is claimed with a 1000 ms TTL. After 1500 ms the same bot calls `claim()` again; it returns `{ok:true, already:true}` with the old `claimExpiresAt`, then the next `expire()` releases the task the caller was just told it owned. | The same-owner idempotent branch returned before renewing `claimExpiresAt` or any resource-lock/region TTL. | Call `heartbeat()` in the idempotent branch, returning `renewed:true`; a repeated claim now always leaves a live lease. | `tests/team.test.js` — an expired re-claim renews the expiry and survives `expire()`. |
| 68.2 | P2 | Terminal task audit | A completed multi-unit task can be rewritten from `3/3` to `0/3` by a late `updateProgress()`; a late result can also change a cancelled task's units and target. | `updateProgress()` had no terminal-state guard, unlike `complete`, `fail`, `cancel`, `start` and `heartbeat`. | Return the terminal task unchanged and do not refresh its objective. | `tests/team.test.js` — completed and cancelled tasks keep their units and target after late progress calls. |
| 68.3 | P3 | Task lock wait table | A bot waits on a lock that expires. `expire()` removes the lock but leaves the wait-table key and owner set; every contended lock name can therefore remain in memory for the process lifetime. | The expiry loop deleted `locks` rows only, while waiters were cleared only by a successful acquire or task release. | Delete the matching wait-table entry when its holder's lock expires. | `tests/team.test.js` — an expired contended lock removes both the lock and its waiter entry. |

Remaining observations: `BUG-27-10` (live event-loop blocking), fleet combat
target leasing, container serialisation, browser E2E and live Paper acceptance
remain open.

## Round 69 — mid-scan disconnects, busy-bot rescue scoring, variety history and furnace placement

**Starting head:** `da1bec2`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests, failure injection and deterministic simulation only. No live Paper server and no browser engine were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 69.1 | P2 | Live World snapshot | A selected bot disconnects after the yielding terrain scan has begun. The scan finishes and `/api/world` returns `ok:true` with `LIVE` freshness for an offline bot. | Availability was checked before the asynchronous scan only; there was no post-scan re-check. | Re-check `botAvailabilityError()` after the terrain job and return the explicit offline/not-ready/no-position error. | `tests/world-view.test.js` — disconnect after 20 block reads returns `BOT_OFFLINE` and no columns. |
| 69.2 | P2 | Team rescue scoring | A busy bot wins an otherwise equal rescue race despite the `currentTaskId` penalty. | `getState()` synthesised `currentTaskId`, but `activeBots()` and the tick's emergency state passed raw `botStates` with a null field. | `_stateForScoring()` injects the real assignment id into `activeBots()` and emergency tick state. | `tests/team.test.js` — an assigned bot at equal health/distance is not chosen as the rescue responder. |
| 69.3 | P3 | Team variety history | The allocator's repeated-task-type penalty never fires; `recentTaskTypes` stays empty. | No coordinator code populated the adapter-declared field. | Maintain a bounded eight-entry per-bot history on assignment release/completion/disconnect/reconciliation and expose it in the scoring view and `getState()`. | `tests/team.test.js` — completed `MINE_ORE` work appears in the scoring state and scores lower for another `MINE_ORE` task. |
| 69.4 | P3 | Furnace placement | `ensureFurnace()` with no `home` but a valid bot position reports no free site, even though the area around the bot is usable. | The search used `this.home || this.bot.position`, but placement used `this.home` directly. | Use the same `near` origin for site selection. | `tests/inventory-storage.test.js` — no-home bot places and verifies a furnace near its position. |

Remaining observations: `BUG-27-10` (live event-loop blocking), fleet combat target leasing, container serialisation, browser E2E and live Paper acceptance remain open. The first full-suite run after the changes reported one uncaptured transient failure (717/718); two subsequent full runs and `npm run validate` passed 718/718.

## Round 70 — container serialisation, stuck-command exclusion and combat target cleanup

**Starting head:** `52ec6f5`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests, failure injection, deterministic simulation and local HTTP checks only. No live Paper server, no real chest/container and no browser engine were available. The container lease is cooperative and process-local; it cannot serialise a different process or a player opening the same chest.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 70.1 | P2 | Inventory / container transfers | Two `InventoryManager`s for the same chest both pass `openContainer` and run transfers at the same time. Pre-fix failure injection recorded two active windows (`2 !== 1`). A thrown transfer followed by a throwing `close()` could also leave the chest leased until the TTL, or (before this round) leak the window. | Deposits, withdrawals, surplus deposits and bed retrieval had no cross-manager serialisation; each manager only knew its own in-flight work. The bed path also ran its `finally` contents unconditionally, even when `openContainer` had failed. | Added a process-wide `ContainerLease` keyed by floored block position: FIFO waiters, 15 s acquire timeout, 30 s holder TTL, expiry handoff and `CONTAINER_BUSY`/`INVALID_CONTAINER` errors. `deposit()`, `withdraw()`, `_depositSurplusAt()` and `ensureBedFromStorage()` acquire before opening; release always runs in `finally`, including a nested `finally` around a failed `close()`. | `tests/inventory-storage.test.js` — two managers never overlap (`active.max === 1`), both windows close and no lease remains; a waiter returns `CONTAINER_BUSY`; a throwing `close()` releases the lease. The concurrency test fails on `52ec6f5` with `active.max === 2`. |
| 70.2 | P2 | Operator command scheduling | A never-settling autonomous step or safety pass ignores cancellation. After the 3 s grace timer the operator command executes anyway, so the command and the old step both own the bot. Pre-fix test observed the command ran (`true !== false`). | `runExclusive()` used the grace timer as a race that always completed; it never checked whether the cancelled work had actually settled. | Race the settle promise against a boolean grace result and return `BOT_BUSY` before calling the command when the old work is still pending. The grace is configurable (`commandCancelGraceMs`, default 3000 ms) for deterministic tests; the lock is still released and the next FIFO waiter woken. | `tests/runtime-safety.test.js` — a stuck `botSteps` promise leaves `ran === false`, returns code `BOT_BUSY`, and releases the lock. |
| 70.3 | P3 | Team combat target leases | A disconnected bot remains listed in `combatTeam.locks`; when the last participant is released, `combatTeam.focus` still advertises a target even though no bot is engaging it. | `_releaseBotLeases()` released resource and bed leases but not the combat coordinator. `releaseBot()` deleted empty lock rows but left `focus`/`focusSince`. | Call `combatTeam.releaseBot(name)` from the shared disconnect/state-sync-failure helper, and clear `focus` and `focusSince` when the last lock row is removed. | `tests/combat.test.js` — releasing the last participant clears the focus; `tests/runtime-safety.test.js` — disconnect releases `combat:________` together with resources and bed. Both fail on `52ec6f5`. |

Remaining observations: `BUG-27-10` (live event-loop blocking) remains open. A 31 s deterministic simulation sampled 1517 event-loop delays with p99 **24.4 ms** and max **90.1 ms**; the reported 1.16 s / 1.43 s live block was not reproduced. Browser end-to-end acceptance, a real Paper/Aternos run and a live chest conflict were not available. Combat focus is deliberately shared (focus fire); only stale participant/bookkeeping entries were fixed, not the shared-focus policy. Six moderate `minecraft-protocol` advisories remain untriaged.

## Round 71 — work-site double-chest overflow before walking home

**Starting head:** `4a52d43`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests and deterministic simulation only. No live Paper server and no real chest were available. The nearby scan is cooperative and only sees chest blocks visible to the bot/mock world.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 71.1 | P3 | Inventory overflow | A full bot standing at `(20,65,20)` next to a real double chest at `(18/19,65,20)` ignores it, walks to `home` at `(0,65,0)` and crafts/places another chest. The nearby storage is never used. | `makeRoomAtHome()` only searched for a double chest around `home`; it had no work-site search even though the task loop calls it while the bot is still at the work site. | Before the home path, search a bounded 8-block radius around the bot for an adjacent chest pair. If a real transfer moves and verifies surplus, register it as `warehouse:nearby`, resume at the saved work site, and return `nearbyChest:true`. If no pair exists or nothing was moved, fall back to the existing home double-chest creation. This also allows a nearby chest to be used when no home is configured. | `tests/home-storage.test.js` — a full bot with a nearby double chest deposits cobblestone/dirt, keeps tools, places nothing at home and returns to the work site. The test fails on `4a52d43` with `nearbyChest` absent. |
| 71.2 | P3 | Dashboard inventory page | The Inventory page shows stacks, items, food, blocks and the ledger, but not the overflow policy or the last overflow result. A user cannot tell whether a full bot used a nearby double chest, fell back home, moved nothing or failed. | The inventory status had no bounded overflow summary, and the page had no card for it. The browser therefore had nothing to render even though the backend had just gained the nearby-chest path. | Add `overflow` to `InventoryManager.snapshot()` with strategy, radius, run/drop counts and a bounded `last` summary (no live item maps). Add an **Overflow storage** card to the Inventory page showing the policy, last storage kind, items moved, verification, resume state and error. | `tests/dashboard-status.test.js` — a warmed snapshot exposes `strategy:'nearby-double-chest'`, radius 8 and `last:null` for all five bots. `tests/dashboard-modules.test.js` — the Inventory page renders the overflow card and last-result fields. |

Remaining observations: `BUG-27-10` (live event-loop blocking), exclusive combat-target leasing as a design question, browser E2E and live Paper acceptance remain open. The nearby scan is verified with the mock world only; a live test must confirm two block-adjacent chests form a double chest and that the bot can reach both halves. Six moderate `minecraft-protocol` advisories remain untriaged.

## Round 72 — farm work must stay on the farm

**Starting head:** `1f259cb`
**Fix commit:** `358b7c9`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests and deterministic simulation only. No live Paper server was available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 72.1 | P2 | Surface relocation | A surface farmer at `(80,65,80)` with `home` at `(0,65,0)` gets an empty `FARM_CROP` scan and walks home. | `_relocateForSurfaceWork` treated a surface position more than 64 blocks horizontally from home as "not back yet". | Only return when the bot is actually below the surface band (`y < home.y - 6`). An empty or immature harvest stays at the farm. | `tests/farming.test.js` — `an empty surface farm scan does not send the farmer home from a far plot`; fails on `1f259cb`. |
| 72.2 | P2 | Local planting | A farmer standing on a far plot calls `plantCrops`, walks home and prepares a new plot. A bot away from its prepared plot starts another instead of returning. | `plantCrops` always walked home when farther than `max(8, radius/2)`, even with farmland underfoot or a remembered plot. | Scan 12 blocks locally for farmland or standing crops; use the current position when either exists, otherwise return to `lastPlot`, and only then fall back to the home trip. | `tests/farming.test.js` — the local far-plot test and the remembered-plot test; both fail on `1f259cb`. |
| 72.3 | P2 | Plot extension | A full immature far plot is extended beside home instead of beside the farm. | `_flatPlot` anchored its candidate rings at `this.home`, ignoring the `origin` chosen by `_preparePlot`. | Anchor candidate rings at the farm origin, falling back to home only when none exists. | `tests/farming.test.js` — `a full far plot is extended next to the farm, not next to home`; fails on `1f259cb`. |
| 72.4 | P3 | Dashboard Farming page | The page did not show the farm anchor or explain the stay-at-farm behaviour. | No page copy or anchor row existed for the fixed behaviour. | Show `plot.origin` as the farm anchor and add a **Farm stay policy** callout. | `tests/dashboard-modules.test.js` — the farming page must render the policy and anchor; fails on `1f259cb`. |

Remaining observations: `BUG-27-10` (live event-loop blocking), live Paper acceptance, browser E2E, exclusive combat-target leasing and six moderate `minecraft-protocol` advisories remain open. First-plot establishment still walks home when there is no local farm evidence; that is intentional.

## Round 73 — early slot pressure, real containers, farm state and bounded parkour

**Starting head:** `86c9b9b`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests, deterministic MockWorld simulation and local static/HTTP checks only. No live Paper/Aternos server, real chest, browser engine or live parkour jump was available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 73.1 | P2 | Inventory pressure | A bot only offloaded when every slot was gone. Pressure tests with 32/36 used slots showed `pressure:false` before the round. | The action loop used the binary `isInventoryFull()`; `InventoryManager` had no slot-aware threshold. | `pressure()` and `shouldOffload()` trip at 4 free slots or 90% used, counting stacks rather than distinct names. The task loop uses the predicate and passes the real reason into `makeRoomAtHome`. | `tests/inventory-pressure.test.js` — 30/36 is calm, 32/36 trips and a real `BotActions.step` offloads while keeping the task claim. |
| 73.2 | P2 | Nearby containers | A barrel, shulker box, trapped chest or single chest within reach was skipped because discovery only returned adjacent chests. The private `_chestsNear` triple loop also did 2k+ unbounded reads on every overflow. | `_nearbyContainers()` was chest-pair-only, the overflow strategy was named for a double chest and the scan did not use the shared budget. | Discover every `CONTAINER_BLOCKS` name with capacity/double/distance, try candidates in order, skip full or busy ones and register the real container. Use budgeted `findBlocks` for the scan. Strategy is `nearby-container` and the status reports the bounded scan budget. | `tests/home-storage.test.js`, `tests/inventory-pressure.test.js` and `tests/dashboard-status.test.js`; barrel/shulker deposits assert real item movement. |
| 73.3 | P3 | Deposit errors | A failed surplus deposit had no reason, so a full container and a code bug were indistinguishable. | `_depositSurplusAt()` returned `ok:false` without an error on the moved-nothing path. | Return `container is full` or `no surplus item was accepted`, and record `nearbyAttempts[]`. | Pressure suite asserts the success-path attempts and a rejected container's error. |
| 73.4 | P2 | Container leases | A stale `finally` from an old connection with the same bot name could unlock the replacement connection's lease. | `release()` checked only position and owner name; no acquisition token existed. | Add a per-acquisition token, return it from `acquire()`, refuse a mismatched `release()` with `LEASE_OWNER_MISMATCH`, and release all leases held by a disconnected bot (`releaseOwner`) so the next waiter is not blocked until the TTL. Inventory and bed paths pass the token. | `tests/inventory-storage.test.js` — stale token refused, disconnect sweep hands off the lease, all existing lease tests pass. |
| 73.5 | P2 | Farming persistence/state | A reconnected farmer had no explicit state or active farm and could prepare a second plot. | The controller kept only an in-memory `lastPlot`, had no state machine and did not restore `farm_plot`. | Add `farmState`/`_setFarmState()`, `status().state/activeFarm/lastFarmAction`, restore `farm_plot` with a bounded anchor/boundary, and set `SCANNING`/`PLANTING`/`MAINTENANCE`/`WAITING_FOR_GROWTH`/`IDLE`/`FAILED`. | `tests/farming.test.js` — a far replacement bot restores the saved farm with the same origin and a real boundary; 26/26 farming tests pass. |
| 73.6 | P2 | Excavation overflow | Excavation waited for a completely full inventory even though the action loop had moved to pressure. | The executor had only the adapter's binary `isInventoryFull()` and no pressure callback. | `ExcavationManager.setInventoryCheck()`, `ExcavationExecutor._shouldOffload()`, and runtime wiring to the shared predicate; legacy full signal remains the fallback. | `tests/inventory-pressure.test.js` — pressure offload with a not-full adapter and legacy fallback. |
| 73.7 | P2 | Pathfinding parkour | A one-block gap with a safe landing was unreachable; `movementPolicy()` hardcoded `allowParkour:false`. | The A* neighbour generator had no jump edge. | Add bounded cardinal jump edges with take-off headroom, clear gap body and verified landing, plus configurable cost and `NAV_ALLOW_PARKOUR`; report `terrain.jump`. | `tests/parkour.test.js` — one- and two-block gaps, ceiling rejection, unsafe landing rejection and `allowJump:false`. |
| 73.8 | P3 | Dashboard | Inventory promised a nearby double chest, and Farming lacked state, boundary and restore information. | The page copy and rows were not updated when the backend gained pressure, container types and `activeFarm`. | Show free slots/trigger/all container names/actual container, farm state/active anchor/restored flag/boundary, parkour policy plus jump count, and a per-bot Storage logistics table on the Team page. | `tests/dashboard-status.test.js`, `tests/dashboard-modules.test.js`, `tests/dashboard-build.test.js`. |

Remaining observations: `BUG-27-10` (reported live event-loop blocking) is still unreproduced; the local status benchmark measured p50 2 ms / p95 5 ms / max 5 ms, which is not live latency. No live Paper server, real container transfer, browser-engine E2E or live parkour jump was available. Six moderate `minecraft-protocol` advisories remain untriaged. Exclusive combat-target leasing remains a design question.

## Round 74 — verified deposits, persistent farms and bed choice

**Starting head:** `31ad36d`
**Version:** `6.1.0` unchanged; post-release hardening, not a release claim.
**Evidence boundary:** unit tests, MockWorld simulation, static dashboard
checks and the local status benchmark. No live Paper server, real container or
browser engine was available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test |
|---|-----|-----------|------------------------|------------|-----|-----------------|
| 74.1 | P0 | Storage deposit | A container acknowledged `deposit(name, count)` while neither inventory changed; the bot reported success, registered a warehouse and resumed the task. | Verification was `contents >= before - after`, which is `0 >= 0` when both sides are unchanged. | Capture `contentsBefore`, verify the local loss and the container gain per item (`INVENTORY_NOT_REDUCED` / `CHEST_NOT_INCREASED`), return `verified`/`verifiedMoved`/`partial`/`code`, and refuse to register storage, resume or count `stats.deposited` when verification fails. | `tests/inventory-pressure.test.js` — “an acknowledged but unverified transfer is never reported as storage success”; direct and `makeRoomAtHome` paths. |
| 74.2 | P1 | Failure codes | An unreachable or unopenable home container was labelled `DEPOSIT_UNVERIFIED`, hiding whether a transfer had even been attempted. | The home path defaulted every non-verified result to the unverified code. | `_depositSurplusAt()` returns `CONTAINER_UNREACHABLE` or `CONTAINER_UNAVAILABLE`; the home path uses `DEPOSIT_REJECTED` when nothing moved and only uses `DEPOSIT_UNVERIFIED` after a real acknowledgement. | The storage suites assert the success and unverified paths; found in the independent pass. |
| 74.3 | P2 | Farming persistence | A reconnected or second farmer could not identify the team's existing farms; planting into already-tilled farmland succeeded while `lastPlot` stayed `null`. | The controller persisted only the active `farm_plot` and did not register real farmland it planted into. | Add a bounded `farm_registry` fact with id, origin, dimension, crop, cells, boundary, workers, state and timestamps; restore it in the constructor and update it on prepare, plant, harvest and existing-farmland planting. Derive a farm from verified planting results when the prepared-plot path was not used. | `tests/farming.test.js` — “multiple farms are registered persistently with identity and boundary”; previous 72–73 stay-at-farm tests still pass. |
| 74.4 | P2 | Farming state/status | A restored registry record could have no state, and `activeFarm` had no id. A mid-plant operator stop was overwritten by `IDLE`. | State was initialised after the registry restore; `_farmAnchor()` omitted the id; the final state assignment ignored `stopRequested`. | Initialise the state before restore, include `id` and `dimension` in the anchor, and preserve `PAUSED` at the end of a stopped planting run. | `tests/farming.test.js` — “an operator stop is an explicit PAUSED state, not IDLE” plus the registry test's `activeFarm.id` assertion. |
| 74.5 | P2 | Sleep selection | A bot whose nearest bed was reserved by a teammate failed to sleep even though another real bed was free. A broken reservation could also send the bot to air. | `sleep()` searched with `limit:1`, and only `reserve()` rejected the bed. The reservation was not revalidated. | Search up to eight beds, skip teammate reservations, reserve candidates in order, revalidate a held reservation against the loaded world and release a stale one. | `tests/survival.test.js` — “a sleeping bot skips a bed reserved by a teammate and takes the next real bed”. |
| 74.6 | P2 | Bed capacity | With every visible bed reserved, a bot carrying a bed reported failure instead of placing another bed. | The fallback called `ensureBed()` with `placeNew:false`, which returned the reserved bed again. | Call `ensureBed({ placeNew: true })` only after all visible free beds were exhausted; remove the duplicate call in `ensureSpawnPoint()`. | `tests/survival.test.js` — “a bot with no free bed places another one when every visible bed is reserved”. |
| 74.7 | P3 | Scanning | A scan returned only an array; callers could not tell indexed from fallback, whether a budget truncated the result or why nothing was scanned. | No diagnostic channel existed in `findBlocks()`. | Optional `diagnostics` object with method, reason, found, visited, truncation, duration and indexed error; inventory publishes `overflow.scan.last` and the page renders it. | `tests/dashboard-performance.test.js` — “findBlocks explains invalid, empty and indexed scans instead of only returning an array”; `tests/inventory-pressure.test.js` asserts the inventory scan snapshot. |
| 74.8 | P3 | Dashboard | Farming showed only the active plot; Sleep did not show how many nearby beds were actually free; Inventory did not show the last scan outcome. | Page copy and rows were not updated for the new registry and diagnostics. | Farming lists every registered farm with boundary/workers/state; Sleep shows free beds; Inventory shows the last scan method, count, truncation and duration. | `tests/dashboard-modules.test.js` — farming registry, overflow scan-last and existing page assertions. |

Remaining observations: live Paper acceptance, real chest transfer, live
disconnect/lease handoff, browser-engine E2E and live parkour remain
unverified. `BUG-27-10` is still unreproduced. Six moderate
`minecraft-protocol` advisories remain untriaged. The farm registry is capped
at 16 records (8 shown) and 512 cells per record; the scan diagnostic is a
single snapshot, not a history.

## Round 75 — mining event-loop responsiveness (BUG-27-10)

**Starting head:** `f4e52b4`
**Version:** `6.2.0` (bug-fix release; tag `v6.1.0` remains on `9bc9d02`)
**Evidence boundary:** unit tests, deterministic MockWorld and an instrumented
slow-read world. No live Paper/Aternos server, real chunk stream or real
Mineflayer mining session was available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test |
|---|-----|-----------|------------------------|------------|-----|-----------------|
| 75.1 / BUG-27-10 | P0 | Mining scans | A 41×41×41 exposed-block scan ran as one synchronous nested loop. With a 0.05 ms controlled world read, the old default `findOres()` took **3,552 ms** with **zero heartbeat ticks**; an explicit `budgetMs:0` took **3,629 ms**. A `find` command or any direct caller could therefore freeze all five clients. The clock check stopped the loop only when control returned to it; it never yielded to the event loop. | `findExposed()` was synchronous; `findOres()` defaulted to `budgetMs:0`, and the `find` command used that unbounded call. Mining helpers checked a deadline between slices but did not release control. | Added `ExposedScanSession` with bounded slices, saved scan position, resumable exposed-face checks, bounded top-N candidates and `pending/completed/truncated/cancelled/failed` states. `findOresAsync()` and `caveScanAsync()` yield with `setImmediate()`; mining actions use bounded budgets. The read-only `find` command uses an unbounded total budget but the same 2 ms slices, preserving its historical complete scan without blocking the loop. Synchronous compatibility methods clamp a zero budget. | `tests/mining-scan.test.js` — 13 tests covering slices/resumption, truncation/cancellation, deterministic heartbeat, five concurrent scans, stale targets, generation/dimension, reconnect during navigation, read-only stop-latch compatibility and sync/async candidate equality. |
| 75.2 | P1 | Mining stale actions | A candidate found before a yield could be dug after the block disappeared, the bot disconnected, a reservation moved to a teammate, the connection generation changed or the bot entered another dimension. A `mineOre()` pathfind could also outlive a reconnect and dig the same coordinates in the new world. | The scan returned plain arrays; `mineOre()` re-read the block but did not compare the scan's connection generation or reservation holder, and did not revalidate after `goTo()`. | `mineOre()` accepts the scan generation/dimension from its caller, rejects cancelled/not-ready starts, and rechecks before movement, after movement, after equipping and immediately before the dig; it also requires the block name to be unchanged. `mineBlocks()` rechecks a candidate after its yield and after pathfinding. `_targetStillValid()` covers block name, work zone, reservation owner, generation and dimension. `stats.staleTargets` is bounded telemetry. | `tests/mining-scan.test.js` — target removed, connection generation, dimension change, and “a reconnect while walking to an ore aborts before the dig”; the five-miner test keeps separate targets. |
| 75.3 | P1 | Large indexed scans | `findBlocks()` used `world.findBlocks()` for any radius when `indexedSearch` was true, even with a 2 ms budget. The index call is one synchronous function and cannot be interrupted by the caller's clock. | The code described the index path as time-bounded while the budget only covered the fallback. | Large budgeted queries (`radius > 24`) now use the interruptible fallback and report `indexedSkipped: 'large-budgeted-query'`; small status-scale indexed queries keep the palette skip. | `tests/dashboard-performance.test.js` — “a large budgeted scan does not claim an uninterruptible index query is bounded”; existing indexed search test still passes. |
| 75.4 | P2 | Cave command | `find cave` sampled ~1,800 positions and their neighbours synchronously. | `caveScan()` had no budget or yield path, and the command called it directly. | Added `caveScanAsync()` with the same order/results, bounded slices/yields and truthful `lastScan`. It now records generation/dimension and aborts with `world-changed` instead of mixing worlds; the command awaits it with the historical full-scan budget. The synchronous method remains for existing callers. | `tests/mining-scan.test.js` — cave scan cancels on a world change; `find` command audit plus the mining scan suite. |
| 75.5 | P2 | Mining diagnostics | Operators could not distinguish scan time, yields, reads, truncation or cancellation; the Mining page only showed a cached status age. | The controller kept no scan summary and the page had no row for it. | Bounded `lastScan` summary on status plus slice/yield/read counters; Mining page renders state, slices, yields, reads and max slice. | `tests/dashboard-controls.test.js` assertions plus `tests/mining-scan.test.js` state checks. |
| 75.6 | P3 | Release identity | Package/README/banner/tests/validation scripts still reported 6.1.0. | The release was not cut after the hardening batch. | Bumped to `6.2.0`, created `V6_2_RELEASE_NOTES.md`, updated the version gate, deploy check and README/banner/CLI. `V6_1_RELEASE_NOTES.md` remains historical. | `tests/version-consistency.test.js`, `tests/readme-consistency.test.js`, `npm run deploy:check`. |

### Before / after measurement

Instrumented MockWorld: every `blockNameAt()` cost 0.05 ms; 41³ scan; before
head `f4e52b4`, after head with this change.

| Measurement | Before | After |
|---|---|---|
| `findOres({radius:20, budgetMs:0})` | 3,629.3 ms, 0 heartbeat ticks | 249.5 ms (clamped), bounded |
| Default `findOres()` | 3,552.2 ms, 0 heartbeat ticks | 250 ms bound |
| Cooperative scan | not available | 249.9 ms total, **125 slices / 124 yields**, max uninterrupted slice **2 ms** |
| Heartbeat during scan | 0 ticks | **41 ticks**, max observed gap **6.1 ms** (timer-driven, supplementary to the deterministic scheduler test) |
| `find iron` (0.02 ms/read) | 1,849.0 ms, **0 heartbeat ticks** | 1,913.1 ms, **316 ticks**, max observed gap **20.0 ms** |
| Five miners, one ore each (0.02 ms/read) | 123.7–131.3 ms, 4 ticks, p99 49.7–54.8 ms | 571.6–577.0 ms (50 yields each), 54 ticks, p99 **12.0–13.7 ms**, max 56.6–59.0 ms |
| Candidates | 0 in this slow fixture | same 0; equality test on a normal world returns identical candidates |

The slow fixture is intentionally costlier than a normal MockWorld; it is used
to show bounded work, not to claim a live latency. The five-miner cooperative
wall time is longer because each worker yields ~50 times; its p99 and maximum
include the simulator's synchronous dig path, not only the scan (scan max slice
was 2–4 ms). One five-miner run executed concurrently with the pre-fix control
reported p99 55.3 ms; three isolated runs reported 12.0–13.7 ms. Live
Paper/Aternos p99 and maximum event-loop delay remain UNVERIFIED.

### Remaining limitations

The live server, real chunk streaming, real `minecraft-protocol` backpressure,
browser-engine E2E and a real five-bot mining session were not available. The
synchronous compatibility wrappers can still block for up to their bounded
budget (250 ms) if a caller deliberately uses them; runtime task paths use the
async methods. An individual `world.findBlocks()` index call can still take
longer than its caller's budget when a caller requests an unbounded query; the
budgeted path now avoids large indexes but a single cold index call remains
outside JavaScript's preemption control. `BUG-27-10` is fixed in deterministic
tests and unit coverage, not proven on a live server.

## Round 79 — verified clearing and truthful site statistics

**Starting head:** `b5c1890`
**Version:** `6.3.0` (release that carries these fixes)
**Evidence boundary:** unit tests, MockWorld and a simulated five-bot dashboard
run. No live Paper/Aternos server and no real plugin adapter were available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test |
|---|-----|-----------|------------------------|------------|-----|-----------------|
| 79.1 | P2 | Survival-base phase | A dig that reports `ok` without removing the vegetation left the site blocked; the phase then reported a blanket "not placed" for the cell and hid both the adapter failure and the stuck block. | `buildBasePhase()` awaited `digBlock()` and discarded the result; nothing re-read the cell. | The vegetation pass re-reads each dug cell and pushes an explicit reason (`could not clear <block>`, the adapter error, or `<block> is still present after the dig`) into the phase's `missing` list, which is what the phase result reports. | `tests/verified-completion.test.js` — a lying dig yields "still present after the dig"; a failing dig surfaces the adapter error. Both fail on the previous build. |
| 79.2 | P2 | Farm preparation | `_preparePlot()` cleared vegetation above each cell without checking the outcome, then tilled and planted a plot that still had tall grass standing in it. A single stuck cell also poisoned the whole attempt. | The dig result was ignored and every scanned cell stayed in `site.cells`. | The clearance is verified by re-reading the cell. Cells that cannot be cleared are dropped from `site.cells`; the plot is refused with a coded error only when no cell is clear. | `tests/verified-completion.test.js` — one blocked cell is dropped while the plot continues; a fully blocked plot is refused. Both fail on the previous build. |
| 79.3 | P3 | Site preparation statistics | `stats.cleared`, `stats.excavated` and `stats.levelled` were incremented as soon as the adapter returned `ok`, so a mock/plugin dig that changed nothing still raised the reported totals (and the failed count for the same action). | Counters were raised before the world was re-read. | Every counter is raised only in the verified branch; an unconfirmed dig counts as a failure. | `tests/verified-completion.test.js` — a lying dig leaves `stats.cleared` at 0 and `stats.failed` at 1. Fails on the previous build. |

### Remaining limitations

The live server, a real plugin adapter, real chunk streaming and browser-engine
E2E were not available. The audits above cover every `digBlock()`/`placeBlock()`
call site in `src/` except the ones that already re-read the world
(`building/engine.js`, `construction/sitePreparer.js`, `excavate/executor.js`,
`woodcutting.js`, `farming._harvestClaimed`). `excavate/executor.js`
`_carveAccess()` intentionally treats an access-route dig as best-effort: the
caller re-checks reachability and `_climbTo()` provides a verified fallback.
A simulated five-bot run (`mine all stone`, `chop all wood`, `farm all plant
wheat 4`) was exercised on the local dashboard: 31 then 37 stone mined, four of
five bots chopped 31 logs, all five planted. The single chopping failure was one
bot whose assigned tree base sat inside a leaf canopy; the planner returned
`PATH_PLAN_TIMEOUT` after 700 ms instead of a standable route, which is reported
honestly and remains an open navigation-budget limitation, not a silent success.

## Round 78 — verified mining completion

**Starting head:** `a961510`
**Version:** `6.2.0` (post-release hardening)
**Evidence boundary:** unit tests and MockWorld only. No live Paper server was available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test |
|---|-----|-----------|------------------------|------------|-----|-----------------|
| 78.1 | P1 | Mining completion | A fake/plugin adapter returns `digBlock({ok:true})` without changing the world. `mineOre()` still incremented `oresMined`/`blocksDug`, recorded an `ORE_DEPOSIT` and could satisfy a quota for a block that was still there. | Every mining call trusted `digBlock().ok`. The live adapter happened to verify removal, but the controller did not enforce it. | Added `_digVerified(pos, expectedName, timeoutMs)`: it re-reads the block and returns `DIG_UNVERIFIED` if the block is still present or the chunk is no longer readable. `mineOre()`, `mineBlocks()`, `branchMine()` and `_digStairStep()` use it before incrementing stats, ledger entries or drop counts. | `tests/mining-scan.test.js` — an `ok:true` dig with an unchanged world returns `DIG_UNVERIFIED`, `oresMined` stays 0 and `blocksDug` stays 0. |
| 78.2 | P1 | Mining cancellation | `mineBlocks()` reaches the shaft fallback, an operator stop arrives during a stair dig, and the function then called `branchMine()` although `mined === 0`. `branchMine()` calls `_begin()`, which clears the stop latch, so a cancelled run started a fresh branch. | The fallback condition checked only `!mined`; `branchMine()` intentionally clears the latch for a new operator command. | Require `!this.stopRequested` before the internal branch fallback. The public `branchMine()` command still starts a fresh operation. | `tests/mining-scan.test.js` — a stop observed in the shaft leaves `stopRequested` true and `branchMine` is never called. |

Remaining observations: the verified-dig check adds one block read per successful dig. It is synchronous with the action but is a single read, not a scan. Live chunk-unload timing remains unverified.

## Round 77 — resumable mining scans and a hard slice cap (BUG-27-10)

**Starting head:** `5060b48`
**Version:** `6.2.0` (same release; this is post-release hardening, not a new release claim)
**Evidence boundary:** deterministic unit tests, MockWorld, a controlled slow-read
world and a local event-loop benchmark. No live Paper/Aternos server, real chunk
stream, real Mineflayer read latency or five-bot live mining session was available.

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression test |
|---|-----|-----------|------------------------|------------|-----|-----------------|
| 77.1 / BUG-27-10 | P0 | Mining scans | Every controller call to `findOresAsync()` started at the scan origin. With a 2 ms slice and a 250 ms per-run budget, a radius-20 scan reported `visited 500` on call 1, `500` again on call 2, and so on; the same cube was re-read until a lucky per-run budget found a target. A resumed scan also inherited an exhausted lifetime budget, so it could be truncated immediately. | A truncated `ExposedScanSession` was resumable in memory, but the `findExposedAsync()` wrapper dropped its `resume` and `maxReadsPerSlice` options; the controller had no cursor store; and `_budgetExpired()` compared against the lifetime `startedAt` rather than the current run. The per-slice cap was also 512 reads, which is not a hard bound when the clock has coarse resolution or a test injects a frozen/large slice. | `findExposedAsync()` forwards `resume` and `maxReadsPerSlice`; a scan snapshot is produced only for `pending`/`truncated`; the hard cap is `MAX_SCAN_READS_PER_SLICE = 64`; each run has its own `runStartedAt`; `MiningController` keeps one cursor keyed by position, generation, dimension, radius, minY, limit, home and target names with a 60 s TTL; `mineNearby()` and `mineOresDeep()` request resume; moving the bot or changing the target invalidates the cursor; completion, cancellation and `stop()` clear it. | `tests/mining-scan.test.js` — hard-cap test (fails on `5060b48` with 512 reads), monotonic resume (`visited 500 → 1001 → 1502…` in the probe), controller cursor reuse, movement invalidation and cancelled scans offering no cursor. |
| 77.2 | P1 | Generic block scans | `mineBlocks()` (stone, dirt, obsidian and the tool-bootstrap cobblestone path) used its own direct `findExposedAsync()` call. A truncated 33×33×33 block scan restarted on the next retry, and the call did not share the controller's telemetry/cursor discipline. | The cooperative seam existed only in `findOresAsync()`, so a new caller could bypass it. | Added `MiningController._cooperativeScan()`; both ore and generic-block scans now use it, with the same bounded slices, cursor handling, stale checks and `lastScan` telemetry. `mineBlocks()` passes `resumeScan: true`. | Existing mining suite; the wrapper is exercised by every `mineBlocks` path. The cursor key includes `minY` so a changed depth band cannot resume the wrong cube. |
| 77.3 | P1 | Hazard evaluation | A target's safety check read six neighbours, two ceiling blocks and the floor in one synchronous burst. With a cold world read, that was the largest uninterrupted cluster left inside an otherwise sliced action. | `checkSafety()` was synchronous and called directly from four async mining paths. | Added `checkSafetyAsync()` with the same read order and hazard semantics; it yields between reads when the 2 ms slice is exceeded. `mineOre()`, `mineBlocks()`, `branchMine()` and `_digStairStep()` await it, then revalidate cancellation, generation/dimension and the target block before claiming a lease or pathfinding. `checkSafety()` remains for synchronous callers. | `tests/mining-scan.test.js` — nine 5 ms reads yield at least twice while preserving the safe result; a stop set during the yield returns `STALE_TARGET` and digs nothing. |
| 77.4 | P2 | Scan diagnostics | A resumed scan reported only cumulative counts, so an operator could not tell whether progress advanced or the same slice repeated. | No `resumed`/`resumeDiscarded` fields and no per-run duration. | `summary` and `lastScan` now expose `resumed`, `resumeDiscarded` (`invalid/shape/levels/origin/world/names/cursor`), `runDurationMs`, `maxReadsPerSlice` and the `resume` cursor state; no block objects or history are retained. | `tests/mining-scan.test.js` asserts `resumed`, `resumeDiscarded` and cursor invalidation. |
| 77.5 | P3 | Contract compatibility | The fix had to remain a drop-in for existing callers. | n/a | `findExposed()`/`findOres()`/`caveScan()` remain synchronous compatibility wrappers with clamped budgets; command names/parameters/result shapes, Express routes, dashboard controls and the no-AI default are unchanged. No new dependency. | Full suite, lint, deploy check, command audit and dashboard control tests. |

### Before / after evidence

The matching probe used the same `ExposedScanSession`/controller API and a
controlled clock, so the numbers are deterministic and not wall-clock claims.

| Measurement | Before (`5060b48`) | After |
|---|---|---|
| Consecutive radius-20 controller scans | `visited 500`, `500`, `500` …; each run restarted | `visited 500`, `1001`, `1502`, `2003` …; one ore found once |
| Hard reads in one slice with a frozen clock | up to **512** | **64** maximum |
| Truncated scan cursor | none from `findExposedAsync` (option dropped) | versioned snapshot; resumed only after `origin/world/names/levels/cursor` validation |
| Resume budget | inherited exhausted lifetime budget | fresh per-run budget; lifetime duration still reported |
| Generic `mineBlocks()` scan | restart on retry | same resumable seam as ores |
| Hazard reads | 9 reads in one burst | yields after the 2 ms slice while preserving hazard result |
| Five-bot bench (`/tmp/bench-mining.js`, MockWorld) | — | event-loop p50 ≈10.7 ms, p99 ≈15.1 ms, max gap **13 ms**; each scan sliced, `maxSliceMs` 2 ms |
| Full `MockBot.mineNearby({radius:20,limit:5})` | `truncated` at the 250 ms budget (~500 visited) | `completed`, `visited 68921`, ~1078 slices (mock world has no ore, so `ok:false` is expected) |

The 64-read cap is an additional hard bound, not a replacement for the 2 ms
clock check: with a real (non-frozen) clock the time check normally ends a
slice first. The cap protects against coarse clocks, injected clocks and
pathological fast reads. One individual `world.blockNameAt()` can still exceed
any JavaScript-side bound; the fix cannot preempt a single native/plugin call.

**Fresh local dashboard check (not live):** at `a961510`, `mine 10101000 stone`
verified 7 blocks in 149 ms, `mine 10101000 diamonds` failed honestly after a
safe staircase attempt, and `mine all stone` verified 20 blocks with 5/5 bots
completed in 1,043 ms. After the verified-dig change at `ce4450d`, the same
command verified 18 blocks in 401 ms with 5/5 bots. No event-loop watchdog
warning was logged. This exercises the real command registry and five-bot
fan-out, but only against the simulated world.

### Remaining limitations

The live Paper/Aternos server, real chunk streaming, real Mineflayer read cost,
real `world.findBlocks()` cold-index latency, browser-engine E2E and a live
five-bot mining session were not available. `BUG-27-10` remains
**partially fixed**: deterministic tests prove bounded work, resumption and
yields, but live p99/max event-loop delay is still unverified. The synchronous
compatibility wrappers remain synchronous by contract.

## Round 76 — boat-following player watch

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 76.1 | P1 | Player follow | Following a player onto water either swam slowly, lost the player or refused the route. There was no vehicle awareness anywhere in the player watch. | `PlayerController.tick()` only called `bot.goNear()`; no adapter exposed mount/dismount/vehicle/placeEntity, and the mock had no boat primitives. | Added `BoatController` in `navigation/boat.js` with explicit dock, place, board, paddle, hold, unstick, dismount, pickup and release phases plus a bounded water-surface BFS when a local heading fan is blocked. It runs inside the existing FOLLOW/ESCORT tick and only when the target is on water and a boat is available; otherwise the walking controller is unchanged. | `tests/boat-follow.test.js` — shore-to-water placement/mount, distance closure, island routing, planks/log milling, occupied-boat avoidance, render-distance loss, land dismount with hull pickup, stop/disable pickup and PlayerController `movement: 'boat'`. |
| 76.2 | P1 | Bot adapters | Mineflayer boat calls were unused, and a mock-only implementation would not prove the live call order. | `RealBot` had no boat methods; `MockBot` lacked a deterministic water vehicle model. | `RealBot`: `placeBoat()` equips one boat item, clicks the top face of an observed water block through `placeEntity`, waits for the returned Boat entity, `mountVehicle()` waits for `bot.vehicle`, `steerBoat()` uses `lookAt` + `moveVehicle(strafe, forward)`, and `dismountVehicle()` waits for the server to clear the vehicle. `MockBot` models the consumed item, hull entity, water-only steps, blocked-axis sliding and nearest standable dismount. Both publish `boatStatus()`. | RealBot fake-adapter test asserts the water reference, top face `(0,1,0)`, equip order, mount confirmation, `moveVehicle` argument order and dismount; MockBot primitive test covers place, steer and dry landing. |
| 76.3 | P1 | Failure recovery | A missing boat, rejected placement, unconfirmed mount, beached hull or destroyed entity could leave a watch reporting success while the bot stood still or pressed into land. | No honest reason states or fallback path existed. | Every phase has a coded state and error (`no-boat`, `placement-failed`, `mount-failed`, `boat-lost`, `blocked`, `dismounted`). Placement failures back off up to 15 s, stale vehicle references are released through the dismount path, beached/blocked hulls are left at a verified landing and broken for their item, and a failed boat tick falls back to walking. Stop/unfollow/guard/target-offline releases the boat. | `tests/boat-follow.test.js` — destroyed hull returns `boat-lost`, missing item returns `no-boat`, a boat with passengers is left alone, and stopping a watch awaits the release. `tests/players-overhaul.test.js` — a lost boat never hands a still-mounted bot to the walking pathfinder. |
| 76.4 | P2 | Website and command parity | Operators could not see or control the boat phase. | The Players and Fleet pages had no vehicle fields, and `players` had no boat subcommand. | Added `players boat [status|on|off] [bot|all]` (metadata mirror included). Players page: Boat follow stat card, per-watch Boat cell with Paddling/Holding/Landing/No boat/Unsupported, Boat status control. Fleet connection detail: live Vehicle row. | `tests/dashboard-controls.test.js` render/metadata assertions; boat command test executes status/off/on against a simulated runtime. |
| 76.5 | P3 | Acceptance honesty | Boats are a new gameplay capability and could be over-claimed from a mock. | No live Paper session or browser-engine E2E was available. | Documented the deterministic coverage and the live gap. Synthetic bots start with two boats so the simulator can exercise the path; real bots need a carried boat, planks or logs, plus a table. | Full suite and lint gates; no live-server claim. |

### Remaining limitations

Boat placement, mount confirmation, steering and landing are proven against
MockWorld and a fake Mineflayer adapter, not a live Paper/Aternos server. Real
boat physics, server anti-cheat, chunks unloading mid-lake, two boats colliding
and a live player's inventory were not exercised. The `RealBot` placement call
relies on Mineflayer's `placeEntity` water-click semantics and its 5 s entity
wait; a server that rejects boat placement reports `placement-failed` and the
watch continues on foot.

## Round 78 — live-dashboard stability pass (6.5.2 / 6.5.3)

Scope: drive a simulated five-bot dashboard end to end through its own HTTP API
and fix every defect it exposed. Evidence boundary: the deterministic simulation
only. No live Paper/Aternos server was reachable, so nothing here is a live-server
claim.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 78.1 | P0 | Dashboard Stop | A Stop click reported `ECONNRESET` in 13 ms although the runtime had stopped. | `stop` awaited `runtime.shutdown()` inside the `/api/command` handler; shutdown closes the dashboard server, so the JSON reply was destroyed before Express flushed it. | The command returns `{ ok: true, stopping: true, … }` and shuts down 100 ms later; the process still exits by itself. | `tests/stop-command.test.js`; live probe returns the acknowledgement then a clean exit. |
| 78.2 | P1 | Schematic export | `GET /api/schematics/:id.json` answered `404 unknown schematic` for every design. | The generic `/api/schematics/:id` route was registered first and matches the same one-segment path. | Export route registered first. | `tests/controllers.test.js`; live probe: unknown id → `404 application/json`, valid id → raw schematic. |
| 78.3 | P1 | Connection state | After a dashboard disconnect/reconnect a bot read `activity: 'offline'` while online and moving. | `disconnect()` wrote `activity = 'offline'` and nothing cleared it on rejoin. | `markOnline()` clears the marker when a session reaches READY; `summary()` cannot report offline activity on a live socket. | `tests/runtime-safety.test.js`; live probe after reconnect: `activity: idle`. |
| 78.4 | P1 | Fleet movement | `bot all goto x y z` stacked the whole roster on one block. | The fleet form resolved a single stance for every bot; only `goto all` fanned out. | The fleet form uses the same stance fan as `goto all` (`fleetGotoStances`). | `tests/fleet-commands.test.js` — a full roster must occupy more than one stance. |
| 78.5 | P0 | Mining / woodcutting | With a full inventory, digging and felling kept breaking blocks; the drop despawned while the run still reported `mined: N` / `chopped: N` and the ledger counted it as production. | Neither controller checked capacity before the dig; `mineBlocks` had no guard on the stair-shaft or branch paths at all. | `MiningController._digVerified()` — the single funnel for ore, block, stair and branch digs — refuses before touching the world; woodcutting checks at tick start and before a felling. Both return `code: 'INVENTORY_FULL'`, `mined/chopped: 0`, and `chop` reports that reason. A full bot fails alone in a fleet run. | `tests/inventory-pressure.test.js` (fails without the fix); live probes: `chop -> {ok:false, code:'INVENTORY_FULL', chopped:0}`, `chop all` with one full bot → `completed 4, failed 1`. |
| 78.6 | P1 | Starter kit | A fresh simulation had 35 of 36 slots used, so the first dig filled the inventory and every later gather refused with a slot 1 short. | The kit's stacks summed to almost the whole inventory, above its own 32/36 storage-pressure trigger, and cobblestone was an exact multiple of 64. | Quantities only (no item removed): 30 slots used, 6 free, cobblestone 160 so ordinary stone mining stacks into it. | `tests/autonomy.test.js` (stone mining from a fresh runtime); live probe: `mine stone 4` → 4 mined, `chop 3` → 11 chopped. |

### Remaining limitations

The five-bot session, the reconnect paths and every command were exercised against
MockWorld through the dashboard's own HTTP API, not a live Paper server. Inventory
pressure was forced in-process, because the dashboard has no inventory-injection
endpoint. The repository description could not be set: `gh repo edit` returns
`403 Resource not accessible by integration` for this token, so metadata changes
need an operator with admin scope.

## Round 79 — command and route honesty sweep (6.5.4)

Scope: run all 50 registry commands bare and with `all`, an 85-invocation status
sweep, every dashboard GET route, malformed POST bodies, and the task, batch,
storage, woodcutting, farming and fishing lifecycles. Evidence: deterministic
simulation through the command registry and the live dashboard HTTP API.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 79.1 | P0 | Woodcutting commands | `woodcutting plant`, `woodcutting store` and `woodcutting chop` with no bot named answered `EXECUTION_ERROR: Cannot read properties of null (reading 'name')`. | The handler's local `pick()` returns `null` for "no bot given" (most subcommands read every roster row there); these three action branches dereferenced it. | The no-argument default is the whole fleet, matching the `[bot|all]` usage. | `tests/woodcutting-overhaul.test.js`; live probe on `/api/command`. |
| 79.2 | P1 | Batch | A batch that stopped on a failed step reported `completedSteps` equal to the attempted count and gave no top-level reason. | `completedSteps: results.length` with the loop breaking after the failure. | Counts successes only; adds `attemptedSteps`, `failedStep`, `code`, `error`. | `tests/fleet-commands.test.js`. |
| 79.3 | P1 | Fleet aggregates | `farm all`, `fish all`, `sleep all` and friends returned `ok: false` with no reason at all. | `runFleetActions` summarised counts but copied no row reason. | The aggregate copies the first failing row's `code`/`error` (falling back to `reason`/`note`); `FLEET_NO_REASON` only if no row explains itself. | `tests/command-reasons.test.js`. |
| 79.4 | P1 | Mining | `mine` with nothing in range returned `{ ok: false, mined: 0 }` with no message. | `mineNearby` had a reason only for the truncated-scan case. | Returns `NO_ORES`, `INVENTORY_FULL` or `SCAN_TRUNCATED` with a message. | `tests/command-reasons.test.js`. |
| 79.5 | P2 | Fishing | `fish` without a rod returned `{ ok: false }` with the reason only inside a per-cast row. | The bot-action branch forwarded `tick()` verbatim. | Reports `NO_CATCH` plus the first failing row's message. | `tests/command-reasons.test.js`. |
| 79.6 | P2 | Sleep | `sleep all` in daylight reported a bare failure. | `ok: results.some(...)` with no reason aggregation. | Reports `SLEEP_REFUSED` with the row's reason. | `tests/command-reasons.test.js`. |
| 79.7 | P2 | Farming | `farm animals` with no animals returned only a `note`. | The result used `note` as its only explanation. | Adds `NO_ANIMALS` / `ANIMALS_UNFED` plus `error`, keeping `note`. | `tests/farming.test.js`. |
| 79.8 | P2 | Storage | `storage organise confirm` returned `{ ok: false }` with the reasons only inside `actions`. | `organise()` returned a bare boolean. | Returns `STORAGE_UNAVAILABLE` / `PARTIAL_STORAGE` with the first blocker. | `tests/construction.test.js`. |
| 79.9 | P3 | Task command | `task` usage omitted `fleet`; `task add mine_block` failed while `MINE_BLOCK` worked. | Usage string stale; type taken as raw `toUpperCase()`. | Usage documents `add`/`fleet`; types normalise (`mine_block`, `MINE-BLOCK`, `Mine_Block`); a rejected type lists every valid one. | `tests/task-pipeline.test.js`. |

### Remaining limitations

The sweep is deterministic-simulation evidence. Every route answered, malformed
bodies were rejected with 4xx rather than 5xx, and no command crashed under the
bare/`all` matrix, but live-server behaviour, browser rendering and a genuinely
full live inventory remain unverified (see the 6.5.3 report).

## Round 80 — argument safety (6.5.5)

Scope: 21 malformed argument shapes against 28 commands (504 invocations), eight
conflicting command pairs raced concurrently, and the async job API. Evidence:
deterministic simulation.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 80.1 | P1 | Command arguments | `mine __proto__`, `farm __proto__` and other prototype keys resolved to `Object.prototype`, so the bot was told to mine/farm `[object Object]`; `matchesCategory` then called a non-function and crashed its caller. | Ore, crop, wood-species and item-category tables were used as bare object maps. | Own-property lookups in `miningCatalog`, `crops`, `woodcutting` (`normalizeLogTypes`) and `items` (`matchesCategory`). | `tests/arg-validation.test.js`. |
| 80.2 | P1 | PvP targets | `target -1`, `target {}`, `target __proto__` were stored as authorised player names; `target two words` silently used only `two`. | No name validation in the `target` handler. | `playerNameArg()` validates letters/digits/`_`, 1–16 characters and refuses prototype keys; extra words are an error. Failures carry `error`/`code`. | `tests/arg-validation.test.js`. |
| 80.3 | P3 | Job API | A refused async job had a code but `error: null`; the reason lived only in `job.result`. | The runner copied `code` but not the message. | Promotes `error`/`reason`/`note` from the result onto the job. | `tests/command-reasons.test.js`. |

### Verified in the same round

- 504 malformed invocations: no crashes, no non-finite numbers, no unexplained
  failures (one benign echo of a user-chosen name `NaN`, which is a legal
  username).
- Eight conflicting command pairs raced concurrently: every result explained
  itself, no negative or non-finite inventory counts, no overflow, every bot
  still ready.
- The confirmation gate is enforced on the async job path: `excavate start`
  queued as a job still ends `CONFIRMATION_REQUIRED`.

## Round 81 — usage-keyword and site-prep sweep (6.5.6)

Scope: every keyword advertised by every command's usage string executed
(≈150 invocations), every dashboard GET route, malformed uploads (traversal,
null bytes, junk bytes, empty), a 40-connection SSE burst, and config validation
for malformed `MC_*` values. Evidence: deterministic simulation plus the live
dashboard HTTP API.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 81.1 | P0 | Construction | `site drain` with no active project answered `EXECUTION_ERROR: Cannot read properties of null (reading 'sitePreparation')`. | The unconfirmed branch called `_liquidsInFoundation(this.activeProject())`; the helper dereferenced the project without a null check. | `_liquidsInFoundation` treats a missing project as "no known liquids"; unconfirmed `drain` with no project reports `NO_ACTIVE_PROJECT`. | `tests/construction.test.js`. |
| 81.2 | P2 | Construction | `site clear`, `excavate`, `flatten`, `drain`, `light`, `secure` refused without a `code`, so clients keying on `CONFIRMATION_REQUIRED` showed a bare failure. `runPhase` also had no code for "no project". | The handlers used `needsConfirmation` only. | Standard `code: 'CONFIRMATION_REQUIRED'` + `requiresConfirmation: true`; `runPhase` returns `NO_ACTIVE_PROJECT`. | `tests/construction.test.js`. |

### Verified in the same round (no defect)

- All dashboard GET routes answered 200 JSON; malformed POSTs answered 4xx.
- Schematic upload: path traversal, control characters and empty bodies are
  refused (`BAD_FILENAME` / `400`), junk bytes are a clean `422`, and the
  filename is never used as a path.
- A 40-connection SSE burst left the server healthy and the stream well-formed.
- Malformed `MC_PORT` / `DASHBOARD_PORT` values are refused at startup by
  `validateConfig` with a named range error, not a socket exception.

## Round 82 — construction pipeline and team surface (6.5.7)

Scope: the full construction lifecycle (`builder create` → `site survey` →
`site candidates` → `site select confirm` → `site boundaries` → `site preview` →
`site audit` → `materials status/readiness` → `builder advance confirm`), plus
`home`, `team`, `sleep`, `auto`, `pvp`/`pve` and `pause`/`resume`. Evidence:
deterministic simulation.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 82.1 | P1 | Construction | A blocked phase (`materials gather confirm`, `builder advance`) answered `ok: false` with the reason only in `detail`. | `_blockPhase()` returned `{ ok, blocked, phase, detail }`. | Adds `code: 'PHASE_BLOCKED'`, `error` and the project's blocked reason. | `tests/command-reasons.test.js`. |
| 82.2 | P2 | Team | `team sleep` in daylight returned `ok: false` with no reason. | The aggregate copied no row reason. | `SLEEP_REFUSED` plus the first bot's reason, matching `sleep all`. | `tests/command-reasons.test.js`. |

### Verified in the same round (no defect)

- The construction pipeline runs from create through survey, selection,
  boundaries, preview, audit, materials and advance without a crash.
- `home set` rejects out-of-range and non-integer coordinates with named errors,
  and keeps the previous home.
- `pause`/`resume`, `auto *`, `pvp`/`pve`, `team on/off/plan/regroup/retreat/
  defend/follow/reassign/combat heal` and `sleep spawn` all answer honestly.
- `builder run confirm` executes a real 427-block build and blocks the command
  for minutes by design; the async job API is the intended path for that.
- Note for maintainers: `tests/construction.test.js` and
  `tests/command-reasons.test.js` share the on-disk builder project store, so a
  project left by one file is visible to the other when they run in parallel.
  Both are tolerant of that now.

## Round 83 — player/combat/materials subcommands (6.5.8)

Scope: 84 explicit subcommand invocations across `players`, `combat`, `gear`,
`potions`, `totem`, `trade`, `find`, `queue`, `storage` and `materials`, plus
missing-argument forms. Evidence: deterministic simulation.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 83.1 | P2 | Player/totem/trade aggregates | Nine `players` actions plus `totem refill` and `trade run` returned `ok: false` with the reason only inside per-bot rows. | Each handler summarised its rows without copying a reason. | Shared `rowFailure()` helper folds the first failing row's `code`/`error` (then `reason`/`note`) into the aggregate; `FLEET_NO_REASON` only when no row explains itself. | `tests/command-reasons.test.js`. |
| 83.2 | P3 | Player arguments | `players info` → `invalid player name 'undefined'`; `players give Steve` → `invalid item name 'undefined'`. | Missing arguments fell through to the value validators. | Missing argument is a usage error naming the grammar. | `tests/command-reasons.test.js`. |

### Verified in the same round (no defect)

- All 84 subcommand invocations produce an honest answer; the sweep now reports
  zero crashes, zero unexplained failures and zero non-finite values.
- `find village|cave|diamonds|iron` deliberately answer `ok: true` with
  `found: false`: the scan succeeded, and the explicit `found`/`count` carry the
  result. This is a query, not an action, so it is left as designed.
- Tournament-style combat, gear, potions, storage scan/locate and materials
  readiness/calculate/missing/reserve all answer honestly.

## Round 84 — registry-wide sweep and filter validation (6.5.9)

Scope: 248 usage-derived subcommand invocations across every category, 43
argument-validation probes (`goto`/`path`/`find`/`return`, `task`, `excavate`,
`batch`, `queue`) and on/off state round-trips for `pvp`, `pve`, `combat`,
`arena`, `survival`, `trade` and all eleven `auto` switches. Evidence:
deterministic simulation.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 84.1 | P2 | Team/task filters | `task list bogus` and `team tasks bogus` returned `ok: true` with an empty list; `team memory bogus` returned `ok: true` with no observations. | The status/type token was upper-cased and passed straight to the query. | `taskStatusArg()` and an observation-type check raise `COMMAND_ERROR` listing the valid values. | `tests/command-reasons.test.js`, mutation-checked. |

### Verified in the same round (no defect)

- All 248 subcommand invocations: zero crashes, zero unexplained failures, zero
  non-finite or `[object Object]` values.
- 43 argument probes: `goto`/`path` reject non-numeric, out-of-range and
  fractional coordinates, unknown `--mode` and out-of-range `--tolerance`;
  `task`, `excavate`, `batch` and `queue` reject unknown ids, types and bots
  with named errors.
- Every toggle round-trips: `pvp`, `pve`, `combat`, `arena`, `survival`, `trade`
  and all eleven `auto` switches change observable state on `off` then `on`.

## Round 85 — dashboard control API (6.5.10)

Scope: `POST /api/command` with malformed bodies (non-string `line`, broken
JSON, empty object), method and route probes (`GET`/`DELETE /api/command`,
`HEAD /api/state`), unknown job ids, negative pagination, path traversal and a
bad `Last-Event-ID`. Evidence: the real dashboard server on an ephemeral port
plus the running preview.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 85.1 | P1 | Control API | `{"line": 42}` (or an object) was stringified and executed, running a line the caller never wrote and recording the coerced text in the audit trail. | The handler only checked truthiness of `line`. | Non-string lines are refused with `ARGS` / `command line must be a string`. | `tests/dashboard-host-guard.test.js`, mutation-checked. |
| 85.2 | P3 | Control API | A malformed JSON body returned a bare `{ ok: false, error }` with the parser's prose; a client could only pattern-match it. | No code on the body-parser error path. | `BAD_JSON` for parse failures, `BODY_TOO_LARGE` for 413, `BAD_REQUEST` for other 400s. | Same test. |

### Verified in the same round (no defect)

- `GET`/`DELETE /api/command` → 404 with a path echo; `HEAD /api/state` → 200
  with the build headers; `{}` → 400 `ARGS`; unknown job → 404 `UNKNOWN_JOB`.
- `--path-as-is` traversal under `/api/schematics/` is not served (404).
- Negative `limit`/`offset` are clamped rather than accepted; a bad
  `Last-Event-ID` still opens the stream and sends a fresh state event.
- A valid `{"line":"status"}` still returns 200 `ok: true`.

## Round 86 — structured control path (6.5.11)

Scope: `executeStructured({name, args, confirm})` with non-primitive arguments,
`__proto__`/`constructor` command names, over-long argument lists, and
confirmation values of `"false"`, `"true"`, `1`, `"yes"`, `false`, `true`.
Evidence: deterministic simulation and the running preview.

| ID | Priority | Area | Problem | Cause | Change | Evidence |
|---|---|---|---|---|---|---|
| 86.1 | P1 | Structured invocation | `{"name":"status","args":[{"a":1}]}` ran the literal line `status "[object Object]"` and returned `ok: true`; the audit trail recorded the fabricated text. | `executeStructured` built the line with `args.map(serializeArg)`, bypassing the primitive-type guard that `serialize()` applies. | It calls `this.serialize()` and refuses with `ARGS` / `command arguments must be strings, numbers or booleans`. | `tests/command-manifest.test.js`, mutation-checked. |
| 86.2 | P1 | Confirmation gate | A truthy non-boolean `confirmed` satisfied the destructive-command gate: `confirmed: "false"` ran `site clear`. | `const explicitConfirm = confirmed \|\| …`. | `confirmed === true`; the literal `confirm` argument still works. | Same test. |

### Verified in the same round (no defect)

- Argument-count limits still apply before the handler (`too many arguments`),
  `args: null` is refused, `name: "__proto__"`/`"constructor"` → `UNKNOWN_COMMAND`
  with no prototype access, and a Unicode name is an unknown command rather than
  a crash.
- Numbers and booleans still serialise faithfully (`goto 1 64 2`).
- `{"line":"status\nhelp"}` does not execute two commands.
- The HTTP layer already passed `confirm === true`, so the dashboard was safe;
  the gap was in the shared registry entry point that the CLI and the job runner
  also use.
