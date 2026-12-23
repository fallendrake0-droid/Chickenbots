# Chickenbots V6.1 audit checklist

**Audit date:** 2026-11-22  
**Version under audit:** `6.1.0`  
**Method:** inspect the implementation and the command/website wiring, run the
targeted suite and the system gates, then look for a second class of defect in
adjacent ownership code. Evidence is labelled; no simulator result is called a
live-server result.

## Evidence labels

- **Static** — source/config inspection only.
- **Unit/integration** — `node --test` on MockWorld/MockBot or a fake adapter.
- **Simulation** — deterministic five-bot runtime with no network.
- **Local HTTP** — the simulator dashboard on loopback.
- **Browser** — not executed (no browser engine in this sandbox).
- **Live** — not executed (`EmpiSMP.aternos.me:32990` unreachable).

## Checklist

| Area | What was inspected | Regression evidence | Verdict | Limits |
|---|---|---|---|---|
| Command registry, aliases, parameters | `src/commands/*`, generated manifest, audit script | `command-audit`, `command-params`, `command-metadata`, `command-manifest`, `commands:audit` | PASS; 48/49 families covered, zero failures | One family is covered by another command's test |
| Website controls and API parity | Router, every page, command manifest generation, relative URLs | `dashboard-*` (37 checks), `deploy:check` route list, `dashboard-controls` | PASS, static + local HTTP | No browser click-through |
| Pathfinding and movement ownership | `src/navigation/{arbiter,manager,planner,congestion}`, `RealBot.goTo`, recovery paths | `navigation-path`, `navigation-upgrade`, `navigation-overhaul`, `connection-lifecycle`, `goto-command`, `recovery` | PASS; equal-priority task stealing fixed | Water/lava/doors/entity push not live-tested |
| Stuck detection, cancellation, teleport correction | Navigation manager cancel causes, server-correction reclaim, deadline handling | `navigation-overhaul` corrected/superseded paths; `connection-lifecycle` stopped path rejection | PASS at unit level | A real server correction was not reproduced live |
| Mining, caves, woodcutting | Mining safety, cave guards, tree leases, work-zone return | `mining-teamwork`, `woodcutting-safety`, `woodcutting-overhaul`, `controllers` | PASS at unit level | Deep cave route not live-accepted |
| Survival and threat response | Survival controller, armour truth, flee/clutch, PvE profiles | `survival`, `combat`, `players`, `players-overhaul` | PASS at unit/sim level | Live mob behaviour unverified |
| Teamwork and task allocation | Task board, claims, regions, leases, reconnect reassignment | `team`, `task-pipeline`, `fleet-commands`, `mining-teamwork`, `farming` | PASS | One assignment per bot remains the coordinator limit |
| Combat team coordination | Roles, focus hysteresis, locks, rescue, retreat | `combat`, `players-overhaul`, `command-manifest` | PASS for existing coordinator | No fleet-wide damage/target lease (V7 backlog) |
| Sleep, bed detection and placement | `SleepController` scan cache, bed pairing, reservation TTL, release on throw/disconnect | `bed-spawn-crops`, `controllers`, `runtime-safety` | PASS at unit level | No live bed/sleep/respawn check |
| Building and schematics | Builder safety, site survey/prep, materials, storage, lighting | `builder`, `building-engine`, `construction`, `construction-safety`, `schematic-safety`, `schematics` | PASS | No real placement run |
| Excavation | Plan, tasks, ownership, stop, pause, verifier, dimension, reassignment | `excavation`, `excavation-exec` (21 tests) | PASS; five defects fixed in this release cycle | Multi-site deliberately refused |
| Crafting and inventory | Crafting-table reachability, inventory full, storage deposits | `inventory-storage`, `home-storage`, `construction-safety` | PASS at unit level | Live container timing unverified |
| Farming | Crop/plot leases, contention, partial fleet results, replant | `farming`, `command-format` | PASS at unit/sim level | No live crop growth cycle |
| Crashes, disconnect and reconnect | Connection state machine, join scheduler reset, lease cleanup, reconnect budget, protocol compatibility | `connection-lifecycle`, `connection`, `recovery`, `runtime-safety`, `join-skin`, `protocol-compression`, `plugin-compat`, `serverVersion` | PASS at unit level | No live reconnect loop against Paper |
| Performance and event loop | Status cache budgets, navigation bounds, dashboard p50/p95, queue limits | `dashboard-performance`, `perf:status`, full suite | PASS in simulation; p50 2 ms / p95 4 ms / max 4 ms | `BUG-27-10` live event-loop blocking remains OPEN |
| Security and configuration | Bind guard, secret scan, explicit PvP, config validation | `audit-regressions`, `check:secrets`, `validate-all` configuration checks | PASS | No external penetration test |
| Dead code, TODO and disabled features | Source scan, manifest generation, README/version equality | `validate-all` placeholder scan, `readme-consistency`, `version-consistency` | PASS | No automated cyclomatic/dead-export analysis |
| Documentation and release identity | README, CHANGELOG, release notes, backlog, banner, package metadata, build identity | `version-consistency`, `deploy:check` metadata check, `dashboard-build` | PASS | Website displays build identity, not a hardcoded version label |

## Defects fixed during this release

| ID | Class | Evidence |
|---|---|---|
| 60.1 | Stop left active tasks/locks/regions | Unit + simulation + local HTTP |
| 60.2 | Site control affected another site's executors | Unit |
| 60.3 | Stale/foreign task could dig | Unit |
| 60.4 | Stale completion reported success | Unit |
| 60.5 | Paused worker moved/carved | Unit |
| 60.6 | Verifier throw wedged a task | Unit |
| 60.7 | README/credential roster was stale | Static + readme test |
| 61.1 | Second active excavation overwrote assignments | Unit |
| 61.2 | Equal-priority task stole movement | Unit + RealBot fake adapter |
| 61.3 | Verification read through the wrong dimension | Unit |
| 61.4 | Disconnect reassignment re-resolved the newest site | Unit |
| 61.5 | Incomplete site blocked future starts | Unit |

## Independent tests added

- second active excavation refused and original ownership unchanged;
- same-owner movement refresh allowed, different-owner task claim refused,
  operator pre-emption retained;
- a second task never reaches pathfinder on a real bot;
- wrong-dimension excavation work refused before any executor exists;
- whole-site verification skips a first-attached wrong-dimension adapter;
- manual verification refuses when only a wrong-dimension bot is attached;
- package/lock/banner/README/changelog/release-note/build identity version
  equality.

## Boundary and failure cases not executed

- Browser: no Chromium/Firefox binary is installed; controls were verified by
  static wiring and HTTP API, not clicks.
- Live Minecraft: the configured Aternos host did not resolve/accept from the
  sandbox. No claim of live server acceptance is made.
- Real pathfinder water/lava/door/entity collisions: unit fixtures only.
- Multi-excavation: refused by design, so concurrent-site behaviour is not
  claimed.
- Combat target lease and container serialisation: not implemented; V7 backlog.

## Final release gate

- [x] Implementation reviewed against root cause
- [x] Targeted and full regression tests (649/649 at the time of writing)
- [x] System validation, secret scan, lint and deploy check
- [x] Version identity consistent
- [x] Release notes and changelog written
- [x] Bug ledger updated with accurate evidence labels
- [ ] Live Paper acceptance (blocked by network)
- [ ] Browser E2E (blocked by missing browser engine)
