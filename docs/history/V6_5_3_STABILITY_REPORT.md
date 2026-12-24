# Chickenbots 6.5.3 – 6.5.11 — stability pass report

Branch `arena/59ad9c3f-chickenbots`, builds `6.5.3`–`6.5.11`, tests 960, lint
268 files, validation 11/11, secret scan 393 files.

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

## F. Round 79 — command and route honesty (6.5.4)

A second sweep ran every registry command bare and with `all` (98 invocations),
an 85-invocation status sweep, every dashboard GET route, malformed POST bodies,
and the task, batch, storage, woodcutting, farming, fishing, sleep and job
lifecycles. Nine defects, all fixed with regressions:

| # | Defect | Fix |
|---|---|---|
| 7 | `woodcutting plant`, `store` and `chop` crashed with `EXECUTION_ERROR: Cannot read properties of null (reading 'name')` when no bot was named — the handler's `pick()` returns `null` for "no bot". | The `[bot|all]` default is now the whole fleet. |
| 8 | `batch` counted a failed step as completed and gave no top-level reason. | `completedSteps` counts successes; adds `attemptedSteps`, `failedStep`, `code`, `error`. |
| 9 | Fleet aggregates (`farm all`, `fish all`, `sleep all`) reported `ok: false` with no reason. | The aggregate copies the first failing row's `code`/`error` (falling back to `reason`/`note`). |
| 10 | `mine` with nothing in range reported a bare failure. | `NO_ORES` / `INVENTORY_FULL` / `SCAN_TRUNCATED` with a message. |
| 11 | `fish` without a rod reported `{ ok: false }`. | `NO_CATCH` plus the row reason. |
| 12 | `sleep all` in daylight reported a bare failure. | `SLEEP_REFUSED` plus the row reason. |
| 13 | `farm animals` explained itself only through `note`. | `NO_ANIMALS` / `ANIMALS_UNFED` plus `error`, keeping `note`. |
| 14 | `storage organise confirm` returned `{ ok: false }` with reasons only inside `actions`. | `STORAGE_UNAVAILABLE` / `PARTIAL_STORAGE` plus the first blocker. |
| 15 | `task` usage omitted `fleet` and its types were case-sensitive. | Usage documents `add`/`fleet`; types normalise; a rejected type lists the valid ones. |

Verification on the running 6.5.4 dashboard: `woodcutting chop` returns a fleet
result instead of a crash; `batch … then nosuchcommand` →
`{ ok: false, code: 'STEP_FAILED', completedSteps: 1, failedStep: 'nosuchcommand' }`;
`mine` → `NO_ORES`; `fish` → `NO_CATCH`; `sleep all` → `SLEEP_REFUSED`;
`farm all` → `NO_CROPS`; `task add mine_block stone` → ok. The bare-command
matrix now produces zero crashes and zero unexplained failures, and the
85-invocation sweep reports zero problems.

Residual risk is unchanged: deterministic simulation only, no live Paper server,
no browser engine.

## G. Round 80 — argument safety (6.5.5)

A third sweep fed 21 malformed argument shapes to 28 commands (504 invocations),
raced eight conflicting command pairs, and exercised the async job API.

| # | Defect | Fix |
|---|---|---|
| 16 | `mine __proto__`, `farm __proto__` and other prototype keys resolved through the ore, crop, wood-species and item-category tables to `Object.prototype`; `matchesCategory` could then call a non-function and crash its caller. | Own-property lookups in all four tables. |
| 17 | `target` stored anything as a player name (`-1`, `{}`, `__proto__`) and truncated multi-word input. | `playerNameArg()` validation, prototype keys refused, extra words rejected, failures carry a reason. |
| 18 | A refused async job carried a code but `error: null`; the reason lived only in `job.result`. | The job runner promotes the result reason onto the job record. |

Verification on the running 6.5.5 dashboard: `mine __proto__` →
`unknown mineable target '__proto__'`; `farm __proto__` → `UNKNOWN_CROP`;
`target -1` → refused with the name rule; `target EnemyOne` → accepted;
async `excavate start` → job ends `failed`, `code: CONFIRMATION_REQUIRED`,
`error` populated. The 504-invocation matrix reports zero crashes, zero
non-finite values and zero unexplained failures; the eight raced command pairs
leave every bot ready, no negative counts and no inventory overflow.

## H. Round 81 — usage keywords and site preparation (6.5.6)

Every keyword advertised by every usage string was executed (≈150 invocations),
alongside dashboard route, upload, SSE-burst and config-validation probes.

| # | Defect | Fix |
|---|---|---|
| 19 | `site drain` with no active project answered `EXECUTION_ERROR: Cannot read properties of null (reading 'sitePreparation')` — the unconfirmed branch previewed hazards for a null project. | `_liquidsInFoundation` treats a missing project as "no known liquids"; unconfirmed `drain` reports `NO_ACTIVE_PROJECT`. |
| 20 | `site clear/excavate/flatten/drain/light/secure` refused with no `code`, so clients keying on `CONFIRMATION_REQUIRED` showed a bare failure; `runPhase` also had no code for "no project". | Standard `CONFIRMATION_REQUIRED` + `requiresConfirmation`; `runPhase` returns `NO_ACTIVE_PROJECT`. |

Verified clean in the same round: all dashboard GET routes answer 200 JSON and
malformed POSTs answer 4xx; schematic upload refuses traversal, control
characters and empty bodies and gives junk bytes a clean 422; a 40-connection
SSE burst leaves the server healthy; malformed `MC_PORT`/`DASHBOARD_PORT` values
are refused at startup with a named range error. Live on 6.5.6:
`site drain` → `NO_ACTIVE_PROJECT`, `site clear` → `CONFIRMATION_REQUIRED`.

## I. Round 82 — construction pipeline and team surface (6.5.7)

The whole construction lifecycle was driven end to end — `builder create` →
`site survey` → `site candidates` → `site select confirm` → `site boundaries` →
`site preview` → `site audit` → `materials status/readiness` →
`builder advance confirm` — plus `home`, `team`, `sleep`, `auto`, `pvp`/`pve` and
`pause`/`resume`.

| # | Defect | Fix |
|---|---|---|
| 21 | A blocked build phase answered `ok: false` with the reason only in `detail`, so `materials gather confirm` and `builder advance` looked like blank failures. | `_blockPhase()` adds `code: 'PHASE_BLOCKED'`, `error` and the project's blocked reason. |
| 22 | `team sleep` in daylight returned a bare `ok: false`. | `SLEEP_REFUSED` plus the first bot's reason, matching `sleep all`. |

Verified clean: the pipeline runs from create to advance without a crash;
`home set` rejects out-of-range and non-integer coordinates and keeps the old
home; `pause`/`resume`, the `auto *` switches, `pvp`/`pve` and the team modes all
answer honestly; `builder run confirm` really executes a 427-block build (it
blocks the command for minutes by design — the async job API is the intended
path for that). Maintainer note: `tests/construction.test.js` and
`tests/command-reasons.test.js` share the on-disk builder project store, so a
project left by one file is visible to the other when they run in parallel; both
are tolerant of that now.

## J. Round 83 — player, combat and materials subcommands (6.5.8)

84 explicit subcommand invocations across `players`, `combat`, `gear`,
`potions`, `totem`, `trade`, `find`, `queue`, `storage` and `materials`, plus
missing-argument forms.

| # | Defect | Fix |
|---|---|---|
| 23 | Eleven aggregates refused without a reason: nine `players` actions plus `totem refill` and `trade run` kept the explanation inside their per-bot rows. | Shared `rowFailure()` folds the first failing row's `code`/`error` (then `reason`/`note`) into the aggregate. |
| 24 | A missing argument was reported as an invalid value: `players info` → `invalid player name 'undefined'`, `players give Steve` → `invalid item name 'undefined'`. | Both return a usage line naming the grammar. |

Verified clean: the 84-invocation sweep now reports zero crashes, zero
unexplained failures and zero non-finite values; combat, gear, potions, storage
scan/locate and materials readiness/calculate/missing/reserve all answer
honestly. `find village|cave|diamonds|iron` deliberately answer `ok: true` with
`found: false` — the scan succeeded and `found`/`count` carry the result — so
that behaviour is left as designed and recorded here rather than "fixed".
Live on 6.5.8: `players follow Steve` → `PLAYER_NOT_SEEN`, `players info` →
usage error, `totem refill` and `trade run` → reasons present.

## K. Round 84 — registry-wide sweep and filter validation (6.5.9)

248 usage-derived subcommands across every category, 43 argument-validation
probes (`goto`/`path`, `task`, `excavate`, `batch`, `queue`, `return`) and on/off
state round-trips for `pvp`, `pve`, `combat`, `arena`, `survival`, `trade` and
all eleven `auto` switches.

| # | Defect | Fix |
|---|---|---|
| 25 | An unknown filter listed nothing instead of erroring: `task list bogus` and `team tasks bogus` returned `ok: true` with an empty task list, `team memory bogus` returned `ok: true` with no observations. | `taskStatusArg()` and an observation-type check raise `COMMAND_ERROR` naming the valid values. |

Verified clean: the 248-invocation sweep reports zero crashes, zero unexplained
failures and zero non-finite values; `goto`/`path` reject non-numeric,
out-of-range and fractional coordinates, unknown `--mode` and out-of-range
`--tolerance`; `task`, `excavate`, `batch` and `queue` reject unknown ids, types
and bots; every toggle round-trips.

## L. Round 85 — dashboard control API (6.5.10)

`POST /api/command` with malformed bodies, method and route probes, unknown job
ids, negative pagination, path traversal and a bad `Last-Event-ID`, against a
real dashboard server on an ephemeral port.

| # | Defect | Fix |
|---|---|---|
| 26 | `{"line": 42}` (or an object) was stringified and executed — a line the caller never wrote, recorded as such in the audit trail. | Non-string lines are refused with `ARGS`. |
| 27 | A malformed JSON body returned a bare `{ ok: false, error }`, so a client could only pattern-match the parser's prose. | `BAD_JSON` for parse failures, `BODY_TOO_LARGE` for 413, `BAD_REQUEST` for other 400s. |

Verified clean: 404s for `GET`/`DELETE /api/command` with a path echo;
`HEAD /api/state` 200 with build headers; `{}` → `ARGS`; unknown job →
`UNKNOWN_JOB`; traversal under `/api/schematics/` not served; negative
`limit`/`offset` clamped; a bad `Last-Event-ID` still streams; a valid line still
returns 200.

## M. Round 86 — structured control path (6.5.11)

`executeStructured({ name, args, confirm })` with non-primitive arguments,
prototype-flavoured command names, over-long argument lists and every shape of
confirmation value.

| # | Defect | Fix |
|---|---|---|
| 28 | `{"name":"status","args":[{"a":1}]}` ran the literal line `status "[object Object]"` and returned `ok: true`, recording the fabricated text in the audit trail. | `executeStructured` now shares `serialize()` and refuses with `ARGS`. |
| 29 | A truthy non-boolean confirmed a destructive command: `confirmed: "false"` ran `site clear`. | The gate is `confirmed === true`; the literal `confirm` argument still works. |

Verified clean: argument-count limits and `args: null` still refuse;
`__proto__`/`constructor` names are `UNKNOWN_COMMAND` with no prototype access;
numbers and booleans serialise faithfully; a newline inside a raw line does not
run two commands. The HTTP layer already used `confirm === true`, so the
dashboard was safe — the gap was in the shared registry entry point that the CLI
and the job runner also use, which is why this one mattered.
