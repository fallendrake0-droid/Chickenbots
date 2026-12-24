# Chickenbots 6.5.3 — stability pass report

Branch `arena/59ad9c3f-chickenbots`, build `6.5.3`, tests 944, lint 266 files,
validation 11/11, secret scan 390 files.

## A. Scope and evidence boundary

The pass drove a **deterministic simulation** five-bot fleet through its own
dashboard HTTP API — the same surface the browser uses — and fixed every defect
that surfaced. Releases 6.5.2 and 6.5.3 are the result.

No live Paper/Aternos server was reachable from this sandbox, and no browser
engine ran the front end. Anything proven below is proven against MockWorld, the
mock adapters and the real Express dashboard. Nothing here claims live-server
behaviour, and the bug ledger marks those rows accordingly.

Commands used to run the app under test:

```
MC_SIMULATE=1 DASHBOARD_HOST=0.0.0.0 DASHBOARD_PORT=3199 \
  DASHBOARD_ALLOWED_HOSTS='*.e2b.app,localhost,127.0.0.1' \
  DASHBOARD_TRUST_PROXY=true node src/index.js --allow-insecure
```

## B. What changed

Six defects, all reproduced before the fix and covered afterwards.

| # | Release | Defect | Fix |
|---|---|---|---|
| 1 | 6.5.2 | **Stop reported `ECONNRESET`.** `stop` awaited `runtime.shutdown()` inside the `/api/command` handler; shutdown closes the dashboard server, so the JSON reply was destroyed before Express flushed it. The operator could not tell a successful Stop from a broken connection. | The command acknowledges with `{ ok: true, stopping: true, … }` and shuts down 100 ms later. The process still exits on its own. |
| 2 | 6.5.2 | **A reconnected bot advertised `activity: 'offline'`.** `disconnect()` wrote the marker; nothing cleared it on rejoin, so the card read offline while the bot was online and moving. | `markOnline()` clears it when a session reaches READY; the bot summary cannot report offline activity on a live socket. |
| 3 | 6.5.2 | **The schematic JSON export answered “unknown schematic” for every design.** `/api/schematics/:id.json` was registered after `/api/schematics/:id`, which matches the same single path segment and always replied first. | The export route registers first. |
| 4 | 6.5.3 | **`bot all goto x y z` stacked the roster on one block.** The fleet form resolved a single stance for every bot; only `goto all` fanned out. | The fleet form uses the same stance fan (`fleetGotoStances`). |
| 5 | 6.5.3 | **A full inventory kept mining and chopping, and counted drops it could not hold.** The block despawned, the run still reported `mined: N` / `chopped: N`, and the ledger recorded the loss as production. `mineBlocks` had no guard on its stair-shaft or branch paths at all. | `MiningController._digVerified()` — the single funnel for ore, block, stair-shaft and branch digs — refuses before touching the world; woodcutting checks at tick start and before a felling. Both return `code: 'INVENTORY_FULL'` with `mined: 0` / `chopped: 0`. A full bot fails alone in a fleet run. |
| 6 | 6.5.3 | **The starter kit left one free slot.** 35 of 36 slots were occupied — above the kit's own 32/36 storage-pressure trigger — so the first dig filled the inventory and every later gather refused. | Quantities only, no item removed: 30 slots used, 6 free, cobblestone 160 so ordinary stone mining stacks into it. |

Regression tests: `tests/stop-command.test.js`, `tests/controllers.test.js`,
`tests/runtime-safety.test.js`, `tests/fleet-commands.test.js`,
`tests/inventory-pressure.test.js`, `tests/autonomy.test.js`.

Fix 5 was mutation-checked both ways: reverting `_digVerified` and the
woodcutting guard turns the new inventory-pressure test red, restoring them turns
it green.

## C. Verification

Gates, run after the last code change:

| Gate | Result |
|---|---|
| `npm test` | 944 tests, 944 pass, 0 fail |
| `npm run lint` | LINT PASSED (266 files) |
| `npm run validate` | VALIDATION PASSED (11/11) |
| `npm run check:secrets` | SECRET LEAK CHECK PASSED (390 tracked files) |

Live probes against the running 6.5.3 dashboard:

| Probe | Observed |
|---|---|
| `GET /api/state` | 200; build `6.5.3+3b608c3`; bot online, `activity: idle` |
| `mine stone 4` | `{ ok: true, mined: 4 }` |
| `chop 3` | `{ ok: true, chopped: 11 }` |
| `goto all 30 65 30` | `{ ok: true, completed: 1 }` |
| `GET /api/schematics/unknown.json` | `404 application/json` |
| `stop` (6.5.2 build) | `{ ok: true, stopping: true }`, then a clean exit |

Forced full-inventory probes (in-process, because the dashboard has no
inventory-injection endpoint):

| Probe | Observed |
|---|---|
| 36/36 slots, `mine stone` | `{ ok: false, code: 'INVENTORY_FULL', mined: 0 }`; slots unchanged 36, overflow 0 — nothing broken, nothing lost |
| 36/36 slots, `chop` | `{ ok: false, code: 'INVENTORY_FULL', chopped: 0, error: 'inventory is full; deposit before chopping' }` |
| `mine all stone`, one bot full | four bots mine 2–8 blocks, the full bot returns `ok: false, INVENTORY_FULL, mined: 0` |
| `chop all`, one bot full | `completed: 4, failed: 1`; the full bot alone returns `INVENTORY_FULL` |

## D. Not defects — deliberately unchanged

- **A dead mock bot stays dead until `respawn()`.** `MockBot.damage()` leaves
  `health: 0`; the real adapter is respawned by the server. Every runtime path —
  `goto`, tasks, recovery — already refuses actions with an honest
  `not gameplay-ready (Dead — online)` reason, so auto-respawning the mock would
  hide the gate rather than test it.
- **`mine stone` can still gain a couple of dirt blocks before stopping.** The
  pre-existing junk-drop path can free a slot mid-sweep, so one or two digs land
  before the guard bites. Removing the junk drop to make the stop instant would
  lose a legitimate recovery path.
- **Excavation is already correct.** It checks slot pressure before every dig,
  offloads to storage, and stops with `status: 'inventory-full'` plus a
  `RESOURCE_NEEDED` message when it cannot.
- **Farming is already honest.** Harvests measure the inventory before and after,
  so a lost crop is never counted.

## E. Residual risk and how to re-check

1. **Live server.** None of this is proven against Paper/Aternos: real chunk
   streaming, real drop timing, anti-cheat movement rejections. Re-run the same
   dashboard probes against a live session before claiming it.
2. **Inventory pressure was forced in-process.** There is no way to inject an
   inventory through the dashboard API. A live session that genuinely fills up
   would also exercise the storage-offload path in the same run.
3. **Repository metadata.** `gh repo edit --description` returns
   `403 Resource not accessible by integration` for this token — the description
   and topics still need an operator with admin scope.
4. **Front-end.** Only the HTTP contract was exercised; the dashboard build
   serves, but no browser engine rendered it here.
