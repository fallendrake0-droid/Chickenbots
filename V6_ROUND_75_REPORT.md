# Chickenbots V6.2 — Round 75 engineering report

**Bug:** `BUG-27-10` — severe event-loop blocking during mining  
**Branch:** `arena/de11bd2d-chickenbots`  
**Starting head:** `f4e52b4`  
**Version:** `6.2.0` (from `6.1.0`; tag `v6.1.0` remains on `9bc9d02`)  
**Evidence boundary:** deterministic MockWorld tests, an instrumented slow-read
world, the local HTTP dashboard and the simulation runtime. No live
Paper/Aternos server, real chunk stream or real Mineflayer session was available.

## 1. Root cause

### Confirmed

1. `findExposed()` in `src/actions/mining.js` was one synchronous nested loop.
   It checked a clock between reads, but it never yielded. On a 41×41×21 cube
   (radius 20), a zero-budget call read the whole volume before returning.
2. `MiningController.findOres()` defaulted to `budgetMs: 0`. The `find` command
   called `findOres({radius: 64, limit: 200})`, so a normal command could enter
   that unbounded loop directly.
3. The mining helpers checked action deadlines between blocks but had no yield
   inside candidate discovery. Once a scan started, the five bots' timers,
   pathfinders, keep-alives and dashboard snapshots had to wait for it.
4. `caveScan()` had the same synchronous shape (about 1,800 positions, each
   with block and hazard reads), and `find cave` called it directly.
5. `common.findBlocks()` treated `world.findBlocks()` as if the caller's
   `budgetMs` bounded it. The indexed call is a single synchronous function;
   a clock check before/after it cannot pre-empt it. A large budgeted query
   could therefore spend an unknown amount of time inside the index while the
   caller reported a bounded scan.
6. Scan results were plain arrays. `mineNearby()` and `mineBlocks()` could act
   on a candidate after a yield, a block change, a disconnect, a connection
   generation change, a dimension change or a reservation move. `mineOre()`
   re-read the target block but did not compare its generation/dimension and
   did not revalidate after `goTo()`.

### Assumed, not proven here

The live incident's exact event-loop delays and the real cost of a cold chunk
read were not reproducible without the live server. The fix therefore bounds
work and preserves state by construction; it does not claim a measured live
p99. See §7.

## 2. Change summary and key diff

### Cooperative scanner

`ExposedScanSession` now owns scan state:

- bounded slices (`MINING_SCAN_SLICE_MS = 2`, hard cap
  `MAX_SCAN_READS_PER_SLICE = 512`);
- scan position (`levelIndex`, `zIndex`, `xIndex`);
- a partially checked candidate (`pending`, `neighbourIndex`);
- bounded top-N candidates (no unbounded collection);
- explicit `pending` / `completed` / `truncated` / `cancelled` / `failed` /
  `invalid` state and a bounded summary.

`step()` performs one slice. `run()` yields with `setImmediate()` between
slices. `runSync()` remains for compatibility. A neighbour check is never
restarted after a yield because the candidate and neighbour index survive.

```js
// src/actions/mining.js
class ExposedScanSession {
  step() {
    // ...
    if (this.pending) {
      while (this.neighbourIndex < NEIGHBOUR_OFFSETS.length) {
        if (this._budgetExpired()) return this._finish('truncated', 'budget');
        if (reads > 0 && this.now() - started >= this.sliceMs) {
          this._recordSlice(started);
          this._currentSliceStarted = null;
          return this.summary();          // resume from this.pending later
        }
        // ... read one neighbour, increment neighbourIndex
      }
      if (this.pending.exposed) this._insert(/* top-N candidate */);
      this.pending = null;
      this.neighbourIndex = 0;
    }
    // ... otherwise advance _nextPosition() and read one block
  }
  async run() {
    while (this.state === 'pending') {
      this.step();
      if (this.state === 'pending') { this.yields += 1; await this.yieldFn(); }
    }
    return this.summary();
  }
}
```

### Public paths

- `findOresAsync()` (default 250 ms total) and `caveScanAsync()` are the
  runtime paths for mining.
- `find` uses the async scan. The read-only command keeps its historical full
  scan by passing `budgetMs: 0`; the total is unbounded but every slice is
  still 2 ms, so it cannot block the loop. It passes `honourStop: false`
  because `mine stop` is a mining-action latch, not a read-only `find` cancel.
- `findBlocks()` keeps the palette-index path for small queries and uses the
  interruptible fallback for large budgeted queries, with
  `indexedSkipped: 'large-budgeted-query'` in diagnostics.

### Stale-world guards

- `_stillCurrent(generation, dimension, honourStop)` checks ready/connected,
  connection generation, dimension and (when applicable) the stop latch.
- `_targetStillValid()` additionally checks the block name, work zone and
  reservation holder.
- `mineOre()` accepts the scan generation/dimension from its caller, then
  rechecks before moving, after `goTo()`, after equipping and immediately
  before the dig, and requires the block name to be unchanged.
- `mineBlocks()` rechecks after its yield and after pathfinding; shaft/stair
  and branch digs recheck generation/dimension and the block before digging.
- Cave scans abort with `world-changed` if generation/dimension changes, do not
  record partial caves from the wrong world, and report the reason.
- `stats.staleTargets` is bounded telemetry; `scan*` counters are cumulative
  numbers, not histories.

### Diagnostics

`findOresAsync()`/`ExposedScanSession.summary()` expose:

`state`, `error`, `found`, `visited`, `slices`, `yields`, `maxSliceMs`,
`durationMs`, `budgetMs`, `sliceMs`, `radius`, `limit`, `truncated`,
`cancelled`, `generation`, `dimension`.

`MiningController.status().scan.last` exposes the same bounded values for the
Mining page. Cave summaries add `kind: 'caves'`. `mineBlocks()`/`mineNearby()`
return `scan`, `scanTruncated` and `SCAN_TRUNCATED` when nothing was mined.

## 3. Before/after evidence

All measurements are from this workspace. The "before" tree is
`/tmp/cb-before75`, extracted from `f4e52b4` with the updated tests copied in.
The slow-read fixtures deliberately add 0.02–0.05 ms per block read.

### Unbounded scan (41×41×21 exposed-block cube)

Command: `node /tmp/bench-mining-scan.js <tree>`

| Tree | `findOres({radius:20,budgetMs:0})` | Heartbeat ticks |
|---|---:|---:|
| before (`f4e52b4`) | 3,629.3 ms | 0 |
| after | 249.5 ms (clamped) | 41 (supplementary 5 ms timer) |

After: 249.9 ms total, 125 slices, 124 yields, maximum uninterrupted slice
2 ms. The 250 ms value is a budget clamp, not a timeout increase; the scan
stops at the budget and reports `truncated`.

### `find` command

Command: `node /tmp/bench-find-command.js <tree>`

| Tree | Wall time | Scheduler ticks | Max observed gap |
|---|---:|---:|---:|
| before | 1,849.0 ms | 0 | 0 ms |
| after | 1,913.1 ms | 316 | 20.0 ms |

The wall time is similar because the read-only command still completes its
historical scan; the difference is that the after run yields 316 times. On a
normal simulation world, `find iron` completed in 368 ms with 230 slices and
maximum slice 5 ms.

### Five miners, one ore each

Command: `node /tmp/bench-five-mining.js <tree>` (three isolated runs)

| Tree | Wall time | Ticks | p50 / p95 / p99 / max | Mined |
|---|---:|---:|---|---|
| before | 131.3 / 123.7 / 123.9 ms | 4 | p99 54.8 / 49.7 / 51.9 ms | 1 each |
| after | 571.6 / 577.0 / 575.0 ms | 54 | p99 13.7 / 13.4 / 12.0 ms; max 56.6–59.0 ms | 1 each |

The after run is slower in wall time because each worker yields about 50 times.
Scan max slice was 2–4 ms. The remaining max gap is the simulator's synchronous
dig path, not the scan. One earlier five-miner run executed concurrently with
the pre-fix control reported p99 55.3 ms; isolated runs are the figures above.

### Suite and status

| Check | Result |
|---|---|
| `npm test` | **768/768 pass** (123.2 s) |
| `npm run lint` | **PASSED (232 files)** |
| `npm run validate` | **VALIDATION PASSED** |
| `npm run deploy:check` | **13/13** |
| `node scripts/deploy-check.js --url http://127.0.0.1:3199` | **19/19** |
| `npm run commands:audit` | **48/49 executed/help-audited; 0 failures** |
| `npm run perf:status` | **pass**, target 50 ms, p50 2 / p95 3 / max 3 ms |

## 4. Regression tests

The main new file is `tests/mining-scan.test.js` (13 tests). It covers:

1. bounded slices, saved position, no duplicate target reads and exact
   candidate equality with the compatibility scan;
2. `truncated` / `cancelled` states and no reads after cancellation;
3. deterministic heartbeat via an injected scheduler (`yieldFn`);
4. five independent scans and five concurrent `mineNearby()` miners;
5. removed target, connection generation change, dimension change, a
   reconnect before `mineOre()` and a reconnect during `goTo()` (the dig must
   not happen);
6. cave scan cancellation on a world change;
7. read-only `find` scan ignoring a previous `mine stop` latch;
8. a zero-budget compatibility scan clamped to bounded reads.

The last test is a direct pre-fix regression. It uses a virtual clock (0.1 ms
per read) and the public `findOres({radius:20, budgetMs:0})` API, so it can be
run against both trees:

```text
node /tmp/regression-clamp.js /home/user/Chickenbots
  -> {"validClamp":true,"reads":1042}
node /tmp/regression-clamp.js /tmp/cb-before75
  -> {"validClamp":false,"reads":68922}
```

The same new test file against the pre-fix tree fails immediately:

```text
cp tests/mining-scan.test.js /tmp/cb-before75/tests/
cd /tmp/cb-before75 && node --test tests/mining-scan.test.js
  not ok 1 ... error: 'ExposedScanSession is not a constructor'
  TypeError
```

After the fix:

```text
node --test --test-concurrency=1 tests/mining-scan.test.js
  # tests 13
  # pass 13
  # fail 0
```

Required coverage mapping:

| Requirement | Test |
|---|---|
| A bounded scan | `an exposed scan is split into bounded slices...` |
| B expensive index + fallback | `a large budgeted scan does not claim an uninterruptible index query is bounded` |
| C heartbeat/yield | `the asynchronous scan hands control to a heartbeat scheduler...` |
| D five-bot fairness | `five miners run concurrently...` |
| E cancellation/stale state | cancellation, removed target, generation, dimension, reconnect-during-goTo, cave world change |
| F correctness | sync/async candidate equality; full mining/teamwork suites |
| G compatibility | full 768-test suite, command audit, deploy check |

No existing assertion was weakened. Existing test edits are additive
assertions (`dashboard-controls`), a new performance case
(`dashboard-performance`) and the release-title regex in
`readme-consistency` for V6.2.

## 5. Compatibility

Preserved:

- Express routes, URLs, methods, status codes and response shapes; no route
  was added or removed.
- CLI command names, aliases and arguments; `find`, `mine` and the other 48
  audited commands still execute.
- `findOres()`/`caveScan()` remain available for existing callers.
- Mining catalogue, aliases, pickaxe tiers, exposed-face/reachability,
  tool bootstrap, work zone, reservations, teamwork, lava/water/shaft safety,
  drops, inventory pressure and verification.
- Five-bot client ticks, pathfinding, keep-alive, reconnect supervision,
  dashboard snapshots and the command registry.
- No new dependencies; no Express/Mineflayer/minecraft-protocol/pathfinder
  replacement; persistence formats, roster, credentials and server defaults
  unchanged.

Unavoidable behaviour changes:

1. `findOres({budgetMs: 0})` no longer means "run unbounded". It clamps to the
   250 ms mining budget. Callers that genuinely need a complete scan use
   `findOresAsync({budgetMs: 0})` (full, cooperative) or the read-only `find`
   command. This is deliberate: the old meaning was the bug.
2. A mining scan can now return `truncated` even though the old call would
   eventually have completed. Mining actions report `SCAN_TRUNCATED` when no
   target was mined; they do not claim success. A larger caller budget can be
   passed explicitly.
3. The `find` command can now take the same wall time as before but yields
   during it; its JSON gains additive `truncated` and `scan` fields.
4. Large budgeted `findBlocks()` queries use the fallback instead of the
   palette index. Small/status-scale indexed queries are unchanged.
5. A candidate that changed during movement is rejected as `STALE_TARGET`
   instead of being dug. This is a safety correction, not a silent skip.

## 6. Version verification

Verified in the worktree and in the running local dashboard:

- `package.json`: `6.2.0`
- `package-lock.json` root and package: `6.2.0`
- CLI usage banner: `Chickenbots V6.2 CLI`
- runtime banner: `v6.2`
- `README.md`, `CHANGELOG.md`, `V6_2_RELEASE_NOTES.md`, `BUG_LEDGER.md`
- `scripts/deploy-check.js`: `package metadata is V6.2`
- `/healthz` and `/api/build`: `appVersion: "6.2.0"`,
  build ID `6.2.0+f4e52b4.79d56b32672c.de5ef0087a96` at the time of the
  local check (the commit hash in a build ID updates after the local commit)
- `tests/version-consistency.test.js`: 2/2
- `tests/readme-consistency.test.js`: 2/2

Historical references to `6.1.0` remain only in the V6.1 release notes,
historical changelog/ledger rows and the tag baseline. No current runtime or
package identity reports 6.1.0.

## 7. Remaining risks / limitations

- **Live unverified.** No live Paper/Aternos session was available. The live
  p99 and maximum event-loop delay, real chunk generation and Mineflayer
  backpressure are not measured. `BUG-27-10` is recorded as PARTIALLY FIXED
  (deterministic) and live OPEN.
- **Single read is not pre-emptible.** A single cold `blockNameAt()` call can
  exceed the 2 ms slice; the scanner bounds the number and frequency of reads,
  not the latency of one host operation. No test can make a single JS function
  interruptible.
- **Synchronous compatibility wrappers.** `findOres()` and `findExposed()` can
  still block for up to their clamped budget (250 ms / 6 ms) by design. Runtime
  mining and command paths use the async scanner.
- **`find` total remains unbounded.** The read-only command preserves its
  historical complete scan with 2 ms slices; it does not have an overall wall
  deadline. It is one bot and yields, but a pathological world could take
  longer in total.
- **Reservations.** `_targetStillValid()` accepts a target when no reservation
  exists. That preserves the old behaviour for callers that do not use
  reservations; the claim itself remains the exclusive gate in `mineOre()`.
- **Simulator dig spikes.** The five-miner benchmark's maximum gap includes
  MockBot's synchronous dig path (max slice 2–4 ms). This is not a mining-scan
  stall, but it means the benchmark's maximum is not a pure scanner figure.
- **Command audit coverage.** 48/49 commands executed or help-audited; the
  remaining command is the audit tool's existing intentional help path, not a
  mining failure.

## 8. Final status

The root cause is fixed across the mining scan path: candidate discovery,
cave scanning, the `find` command, the large-index decision, stale-target
revalidation and the reader-visible diagnostics. Deterministic tests enforce
bounded slices, progress preservation, yields and cancellation instead of
relying on wall-clock thresholds. The full local gate suite passes.

Final gate at the time of writing: `npm test` **768/768**,
`npm run lint` **232 files**, `npm run validate` **PASSED**,
`npm run deploy:check` **13/13**, live local probe **19/19**,
`npm run commands:audit` **0 failures**, `npm run perf:status` **pass**.

This is a local, deterministic verification. It is **not** a live-server fix
claim. No push, deploy, PR or live Minecraft server configuration change was
made.
