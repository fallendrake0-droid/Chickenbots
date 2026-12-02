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

## Compatibility

No Express route, HTTP method, status code, CLI command, command parameter,
task type or dashboard control contract was removed or renamed. The synchronous
`findOres()`/`findExposed()` methods remain available for compatibility; a zero
budget is clamped instead of becoming an unbounded scan. `findOresAsync()` and
`caveScanAsync()` are additive.

## Evidence

- `tests/mining-scan.test.js` covers bounded slices, resumption, cancellation,
  truncation, deterministic heartbeat, five concurrent scans, stale targets,
  generation/dimension changes, reconnect-during-navigation and the zero-budget
  compatibility clamp.
- Full suite, lint, validation, deployment check, command audit and status
  benchmark results are recorded in `V6_ROUND_75_REPORT.md`.
- Live Paper/Aternos, real chunk streaming and a real Mineflayer mining session
  were **not** available in this environment. No live claim is made.
