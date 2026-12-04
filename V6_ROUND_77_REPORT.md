# Round 77 engineering report — resumable mining scans (BUG-27-10)

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `5060b48`
**Version:** `6.2.0` (bug-fix release; no new version bump)
**Evidence boundary:** deterministic unit tests, MockWorld, a controlled
slow-read world and a local event-loop benchmark. No live Paper/Aternos server,
real chunk stream or real Mineflayer mining session was available.

## 1. Summary

The original multi-second `MINE_ORE` / `MINE_BLOCK` stalls came from mining
scans running a whole exposed-block volume in one synchronous loop. Round 75
introduced `ExposedScanSession`, `findOresAsync()` and bounded slices. Round 77
closes the remaining ways that a scan could still repeat work or hold the loop:

1. A truncated scan did not resume across controller calls. Every retry started
   at the scan origin because `findExposedAsync()` dropped its `resume` and
   `maxReadsPerSlice` options, and the controller had no cursor.
2. A resumed scan inherited an exhausted lifetime budget, so it could be
   truncated before doing any work.
3. Generic block scans (`mineBlocks()`: stone, dirt, obsidian and the tool
   bootstrap) bypassed the cooperative seam and restarted their cube on retry.
4. Hazard evaluation read nine neighbours in one synchronous burst.
5. The per-slice cap was 512 reads, which is not a hard bound when the clock is
   coarse or frozen.

The fix keeps every public route, command, parameter, result shape and
dashboard control unchanged. It adds no dependency and does not reduce the
mining catalogue, work-zone rules, tool gates or hazard checks.

## 2. Root cause and changes

### 2.1 Wrapper dropped the resume options

`findExposedAsync(bot, names, options)` constructed `ExposedScanSession` with
only the legacy options. `resume` and `maxReadsPerSlice` were accepted by the
session but never forwarded. `run()` also returned no cursor. A caller could
therefore not resume a truncated scan even though the session was internally
resumable between slices.

**Change:** `findExposedAsync()` forwards `resume` and `maxReadsPerSlice`;
`run()` attaches a versioned `summary.resume` only for `pending`/`truncated`
states. `snapshot()` stores the cursor, top-N candidates, target names, origin,
levels, generation, dimension and counters; no block history is retained.

### 2.2 Resume validation

**Change:** `_applyResume()` rejects a cursor with an explicit reason:
`invalid`, `shape` (radius/minY/limit), `levels`, `origin`, `world`
(generation/dimension), `names`, or `cursor` (out-of-range indices). A rejected
cursor starts a clean scan; `resumeDiscarded` is reported. This prevents
mixing a cursor from another world, dimension, work zone or target set.

### 2.3 Budget was lifetime-scoped

`_budgetExpired()` compared `now() - startedAt`, where `startedAt` was the
lifetime start restored from the cursor. A second call could therefore be
truncated immediately. **Change:** each run has `runStartedAt`; the 250 ms
budget applies per run. Lifetime duration and cumulative counters are still
reported (`durationMs`, `visited`, `slices`), with per-run deltas
(`runDurationMs`, `runVisited`, `runSlices`, `runYields`).

### 2.4 Controller cursor

`MiningController` now keeps at most one cursor, keyed by floored position,
connection generation, dimension, radius, minimum Y, limit, home and sorted
target names. It expires after 60 s. It is cleared by `updateHome()`, `stop()`,
completion, cancellation and a target/position change. `mineNearby()` and
`mineOresDeep()` request resume; a read-only `find` scan deliberately does not.

### 2.5 Generic block scans

**Change:** added `MiningController._cooperativeScan()`. `findOresAsync()` and
`mineBlocks()` both go through it, so a new mining caller cannot bypass bounded
slices, cursor handling, stale checks or `lastScan` telemetry. `mineBlocks()`
passes `resumeScan: true`.

### 2.6 Hazard reads

**Change:** `checkSafetyAsync()` preserves `checkSafety()`'s exact read order
(six neighbours, two ceiling blocks, floor) and result, but yields after the
2 ms slice. `mineOre()`, `mineBlocks()`, `branchMine()` and `_digStairStep()`
await it, then revalidate cancellation, generation/dimension and the target
block before claiming a lease or pathfinding. The synchronous `checkSafety()`
remains for tests and read-only callers.

### 2.7 Hard slice cap

`MAX_SCAN_READS_PER_SLICE` is **64** (was 512), and a per-session
`maxReadsPerSlice` is clamped to 1–64. The cap is an additional bound to the
2 ms clock check: with a real clock the time check normally ends a slice first,
but a coarse/frozen clock or very fast reads cannot produce an unbounded slice.

## 3. Diff summary

| File | Change |
|---|---|
| `src/actions/mining.js` | `MAX_SCAN_READS_PER_SLICE=64`; `resume`/`maxReadsPerSlice` forwarding; `snapshot()`/`_applyResume()`; per-run budget and deltas; controller cursor/TTL/key; `_cooperativeScan()`; `checkSafetyAsync()`; scan telemetry |
| `src/dashboard/public/js/pages/gameplay.js` | Mining page shows hard slice cap, resumed count, per-run reads/run time and cursor-discard state; explains cross-call resume. No control changes |
| `tests/mining-scan.test.js` | Hard-cap regression (fails on `5060b48`), monotonic resume, controller cursor reuse/invalidation, cancellation/no cursor, cooperative hazard reads, cancellation-during-hazard-yield, no double-counted fleet counters |
| `tests/dashboard-controls.test.js` | Asserts the Mining page exposes the cap and resume state |
| `BUG_LEDGER.md` | Top BUG-27-10 row and new Round 77 section; status stays **partially fixed / live OPEN** |
| `CHANGELOG.md`, `README.md`, `V6_2_RELEASE_NOTES.md` | Operator-facing explanation and evidence boundary |

No route, command, parameter, response shape, status code or dashboard control
was changed. No dependency was added.

## 4. Before / after evidence

### 4.1 Hard slice cap (controlled, frozen clock)

Same session API, `radius:10`, `budgetMs:0`, `sliceMs:60_000`, `now:()=>0`:

| Build | Reads in one slice | State |
|---|---:|---|
| `5060b48` | **512** | pending |
| this change | **64** | pending |

The new test `one scan slice never exceeds the hard read cap` fails on
`5060b48` with 512 reads and passes with 64.

### 4.2 Cross-call resume (controlled, real clock)

A world read costs 0.05 ms (busy wait), radius 10, 80 ms per-run budget, two
consecutive controller calls. Both builds return `truncated` on each call.

| Build | First call visited | Second call visited | `resumed` |
|---|---:|---:|---|
| `5060b48` | 1,462 | 1,482 (restarts) | false |
| this change | 1,464 | **2,951** (continues) | true |

### 4.3 Full mock scan

`MockBot` + `MockWorld`, `mineNearby({radius:20,limit:5})`, no ore in the mock
fixture (so `ok:false` is expected):

| Build | State | Visited | Slices | Wall time |
|---|---|---:|---:|---:|
| `5060b48` | completed | 68,921 | 137 | 73 ms |
| this change | completed | 68,921 | 1,078 | 81 ms |

The extra slices are the cost of the 64-read cap and more frequent yields. In
the five-bot MockWorld bench the completed operation still keeps the event loop
responsive:

| Measurement | This change |
|---|---|
| Wall time, five concurrent `mineNearby(radius:20)` | ~257 ms |
| Heartbeats (5 ms timer) | 46 |
| Max observed heartbeat gap | **11 ms** |
| Event-loop delay p50 / p99 / max | **10.1 / 13.6 / 13.6 ms** |
| Per-scan max slice | 2–3 ms |
| Per-scan reads before the 250 ms budget | 30,988–57,877 (varies by bot) |

The historical 1,155.5 ms / 1,433.4 ms reports are **live** logs; they were not
reproduced or re-measured against a live server here. The numbers above are
deterministic/local and are not a live latency claim.

## 5. Tests and gates

At the final working tree:

- `npm test` — **794/794**
- `npm run lint` — **PASSED (234 files)**
- `npm run validate` — **PASSED** (tests 794, schematics, consistency 11/11)
- `npm run deploy:check` — **13/13**
- `npm run commands:audit` — **48/49** (the one intentionally help-only entry;
  0 failures)
- `npm run perf:status` — **pass**, p50 2 ms / p95 3 ms / max 3 ms against the
  50 ms target
- `node --test --test-concurrency=1 tests/mining-teamwork.test.js
  tests/runtime-safety.test.js tests/connection-lifecycle.test.js
  tests/dashboard-performance.test.js` — **94/94**

The new regression test is deliberately failing-first: the old build allows 512
reads in one slice; the new build caps at 64. The resume test also fails on the
old build because `findExposedAsync()` ignores `resume`/`now`.

## 6. Compatibility

- Express routes, URLs, methods, JSON shapes and status codes: unchanged.
- CLI commands, names, parameters and result conventions: unchanged.
- Dashboard controls: unchanged; only read-only Mining telemetry was extended.
- `findExposed()` / `findOres()` / `caveScan()` remain synchronous
  compatibility wrappers with clamped budgets.
- No-AI default remains fully functional.
- No new dependency; no Express/Mineflayer/minecraft-protocol/pathfinder
  replacement; no DB/ORM.

## 7. Verified dig completion

A separate correctness gap was found while reviewing the mining result path:
`mineOre()` and `mineBlocks()` trusted `digBlock({ok:true})`. The live adapter
already verified removal, but a mock or plugin could return success without
changing the world, and the controller would increment `oresMined` /
`blocksDug` and record a deposit for a block that was still there.

`_digVerified()` now re-reads the block and returns `DIG_UNVERIFIED` when it is
still present or the chunk is unreadable. The four mining dig sites use it
before any counter, ledger entry or drop accounting. This adds one read per
successful dig, not a scan. Regression:
`tests/mining-scan.test.js` — “a dig that reports ok without removing the block
is not counted as mined”.

A second cancellation bug was found in the same fallback path: if a stop arrived
during the safe shaft, `mineBlocks()` still called `branchMine()`, whose
`_begin()` clears the stop latch for a fresh operator command. The internal
fallback is now guarded by `!this.stopRequested`. Regression:
`tests/mining-scan.test.js` — “a stop observed in the shaft does not fall through
into a fresh branch mine”.

## 8. Risks and remaining limitations

- **Single expensive world read is not preemptible.** If one
  `world.blockNameAt()`/`bot.blockAt()` call itself takes >250 ms, no JavaScript
  caller can interrupt it. The fix bounds the number of reads between yields and
  yields between hazard reads, but does not make a native/plugin call
  interruptible.
- **Live latency remains unverified.** Real chunk loading, `world.findBlocks()`
  cold-index cost, Mineflayer backpressure and a five-bot live session were not
  available. `BUG-27-10` remains **partially fixed**, not proven live.
- **More yields.** The 64-read cap increases the number of slices (137 → 1,078
  in the fast mock scan). Measured MockWorld cost was small (73 → 81 ms), but a
  live host with high `setImmediate` overhead should be measured during
  commissioning.
- **One cursor per controller.** Switching between an ore scan and a block scan
  discards the other cursor. This is deliberate: the controller keeps bounded
  memory and one active scan.
- **Movement invalidates a cursor.** A bot that mines a target and moves starts
  a fresh cube at its new position. This is deliberate because distances and
  exposed faces are origin-relative.

## 9. Final status

- **Simulation / MockWorld / deterministic tests:** resumable, bounded and
  yielding; all gates pass.
- **Live Paper/Aternos:** not tested. Do not describe BUG-27-10 as fully fixed
  until a live run records p99 < 50 ms and no mining-attributable stall
  > 250 ms.

## 9. Fresh local dashboard verification

After the deterministic gates, the simulated dashboard was started at
`a961510` and the real command registry was exercised through the local
dashboard HTTP endpoint:

| Command | Result |
|---|---|
| `mine 10101000 stone` | verified `true`, **7** blocks, 149 ms command time |
| `mine 10101000 diamonds` | honest failure: `no diamonds ore was reached and removed`; a safe staircase was attempted, no false success |
| `mine all stone` | verified `true`, **20** blocks, 5/5 bots completed, 1,043 ms total |

Per-bot `mine all stone` timings were 299–1,042 ms (one bot took longer to
reach a safe target); all five completed and no event-loop watchdog warning was
logged. After the verified-dig change at `ce4450d`, the same command verified
**18** blocks in **401 ms** with 5/5 bots completed (per-bot 135–318 ms). This is a local deterministic simulation, not a live Paper/Aternos
session. It confirms that the command registry, dashboard execution path,
five-bot fan-out and mining verification still behave correctly at the current
build.
