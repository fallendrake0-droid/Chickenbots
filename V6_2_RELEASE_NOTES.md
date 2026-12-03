# Chickenbots V6.2 release notes

**Version:** `6.2.0`  
**Type:** bug-fix release (event-loop responsiveness during mining)  
**Baseline:** `6.1.0` / tag `v6.1.0` on `9bc9d02`  
**Branch:** `arena/de11bd2d-chickenbots`

## What changed

V6.2 replaces the remaining synchronous mining scans with a cooperative
exposed-block scanner. The deterministic planner, mining catalogue, work-zone,
tool-tier, cave-safety, reservation and task rules are unchanged.

- Mining candidate discovery is split into bounded slices (default 2 ms) and
  yields through `setImmediate()` so the five Mineflayer clients keep ticking.
- Scan position, candidate top-N order and a partially checked exposed face
  survive a yield. A scan does not restart from the beginning after each slice.
- `findOresAsync()` and `caveScanAsync()` publish `pending`, `completed`,
  `truncated`, `cancelled` and `failed` states instead of reporting an
  incomplete scan as complete.
- Before mining, a candidate is revalidated against the live world, the work
  zone, the reservation holder, the connection generation and the dimension.
  `mineOre()` rechecks again after pathfinding, equipping and immediately
  before the dig, so a reconnect cannot dig coordinates from the old world.
- Mining status and the Mining page show the last scan's slices, yields, block
  reads, maximum slice and truncation/cancellation reason. The Mining page also
  aggregates fleet-wide slice/yield/read totals, the worst uninterrupted slice
  and stale-target rejections.
- `find cave` and the mining actions no longer run a whole volume in a command
  or task handler. The read-only `find` command keeps its historical complete
  scan, now in 2 ms slices; it does not treat an earlier `mine stop` as a
  cancellation of a read-only lookup.
- A truncated scan now resumes **across controller calls**, not just across
  yields. The controller keeps one bounded cursor keyed by position, connection
  generation, dimension, radius, minimum Y, limit, home and target names with a
  60 s TTL. Movement, a target change, completion, cancellation or `stop()`
  invalidates it. A resumed run gets a fresh per-run budget instead of
  inheriting the exhausted previous one.
- Each slice has a hard **64-read** cap in addition to the 2 ms clock check.
  `mineBlocks()` (stone/dirt/obsidian/tool bootstrap) uses the same cooperative
  seam, so a truncated block scan advances instead of restarting its cube.
- Hazard evaluation is cooperative: `checkSafetyAsync()` preserves the exact
  neighbour read order and hazard result but yields after the 2 ms slice.
  `mineOre()`, `mineBlocks()`, `branchMine()` and the safe staircase await it.
- Scan diagnostics expose `resumed`, `resumeDiscarded`, `runDurationMs` and
  `maxReadsPerSlice`; the Mining page shows the cap, resume state and run time.

## Boat following (operator-requested)

The player watch can now use boats without changing its PvP or safety rules.
For FOLLOW and ESCORT, a target that is swimming, standing in water or riding a
boat triggers a bounded boat phase:

- dock at a reachable shore cell when the hull is not yet in placement reach;
- place one boat item on a verified water block and wait for the server's Boat
  entity, then mount that exact entity and confirm `bot.vehicle`;
- paddle with look/steer input, sampling the water ahead and trying alternate
  headings before reversing; when a headland or island blocks the local fan, a
  bounded breadth-first search over nearby water cells supplies waypoints;
- hold position when the player is close or their position is stale;
- step ashore at a verified landing cell when the player reaches land, then break
  the empty hull and verify the recovered boat item; stopping or disabling the
  watch does the same.

A missing boat item with no planks or logs, a rejected placement, an unconfirmed mount,
a hull that vanishes without an item drop,
a beached hull, a destroyed entity or repeated lack of progress all produce an
explicit state and a walking fallback. `players boat [status|on|off] [bot|all]`
reports or toggles the phase per bot. The Players page shows a Boat follow stat
and per-watch boat phase; Fleet shows the live vehicle element. Simulated bots
start with two oak boats; real bots use a carried boat, five matching planks, or
logs milled into planks when a crafting table is available. A boat that already
carries the player or another bot is never mounted.

## Compatibility

No Express route, HTTP method, status code, CLI command, command parameter,
task type or dashboard control contract was removed or renamed. The synchronous
`findOres()`/`findExposed()` methods remain available for compatibility; a zero
budget is clamped instead of becoming an unbounded scan. `findOresAsync()` and
`caveScanAsync()` are additive.

## Evidence

- `tests/mining-scan.test.js` covers bounded slices, resumption, cancellation,
  truncation, deterministic heartbeat, five concurrent scans, stale targets,
  generation/dimension changes, reconnect-during-navigation, the zero-budget
  compatibility clamp, the hard slice cap, monotonic cross-call resume,
  controller cursor reuse/invalidation and cooperative hazard reads.
- `tests/boat-follow.test.js` covers placement on a water reference block,
  inventory consumption, mount verification, distance closing, shore landing,
  destroyed-hull recovery, hull pickup, missing-item honesty, planks and log milling,
  occupied-boat avoidance, unsupported-adapter honesty, PlayerController
  integration, the `players boat` command and the RealBot adapter's exact call
  order.
- Full suite, lint, validation, deployment check, command audit and status
  benchmark results are recorded in `V6_ROUND_75_REPORT.md`; the boat round and
  the resumable-scan hardening are recorded in `BUG_LEDGER.md` Rounds 76–77.
- Live Paper/Aternos, real chunk streaming and a real Mineflayer mining session
  were **not** available in this environment. No live claim is made.
