# Chickenbots 6.5.11 — Structured control path

**Release 6.5.11.** Baseline `6.5.10`. Build identity **`6.5.11`**. Found by
probing the structured `{name, args, confirm}` path rather than the raw `line`
path.

* **An object argument was laundered into `[object Object]`:**
  `executeStructured` serialised arguments itself and skipped the type guard, so
  `{"name":"status","args":[{"a":1}]}` ran `status "[object Object]"` and
  returned `ok: true`. It now shares `serialize()` and refuses with `ARGS`.
* **A truthy non-boolean confirmed a destructive command:** `confirmed: "false"`
  satisfied the `confirmed || …` gate and ran `site clear`/`stop`/`builder run`.
  The gate is now `confirmed === true`.

Regression: `tests/command-manifest.test.js`, mutation-checked. The full list is
in `CHANGELOG.md`.

---

# Chickenbots 6.5.10 — Control API input validation

**Release 6.5.10.** Baseline `6.5.9`. Build identity **`6.5.10`**. Found by
probing `POST /api/command` with malformed requests.

* **A non-string `line` was stringified and executed:** `{"line": 42}` ran a
  command line the caller never wrote. It is refused with `ARGS` now.
* **A malformed JSON body had no code:** the parser message was returned
  anonymously. It now carries `BAD_JSON` (and `BODY_TOO_LARGE` when oversized).

Regression: `tests/dashboard-host-guard.test.js`, mutation-checked. The full list
is in `CHANGELOG.md`.

---

# Chickenbots 6.5.9 — Filter validation

**Release 6.5.9.** Baseline `6.5.8`. Build identity **`6.5.9`**. Found by
sweeping all 248 usage-derived subcommands, toggle state round-trips and
argument validation.

* **An unknown filter listed nothing instead of erroring:** `task list bogus`
  and `team tasks bogus` returned an empty task list, and `team memory bogus`
  returned no observations, all with `ok: true`. They now return
  `COMMAND_ERROR` listing the valid statuses or observation types.

Regression: `tests/command-reasons.test.js` (verified to fail with the fix
reverted). The full list is in `CHANGELOG.md`.

---

# Chickenbots 6.5.8 — Player surface refusals

**Release 6.5.8.** Baseline `6.5.7`. Build identity **`6.5.8`**. Found by
sweeping all 84 subcommands of the player, combat, gear, potions, totem, trade,
find, queue, storage and materials surfaces.

* **Eleven aggregate results refused without a reason:** nine `players` actions
  plus `totem refill` and `trade run` kept the explanation inside their per-bot
  rows. A shared `rowFailure()` helper now folds the first failing reason into
  the aggregate.
* **A missing argument was reported as an invalid value:** `players info` said
  `invalid player name 'undefined'` and `players give Steve` said
  `invalid item name 'undefined'`. Both are usage errors now.

Regressions: `tests/command-reasons.test.js`. The full list is in
`CHANGELOG.md`.

---

# Chickenbots 6.5.7 — Build and team refusals

**Release 6.5.7.** Baseline `6.5.6`. Build identity **`6.5.7`**. Found by driving
the construction pipeline (`builder create` → `site survey` → `site select` →
`builder advance`) and the team/home command surface.

* **A blocked build phase reported no reason.** Every phase, including material
  acquisition, returns `code: 'PHASE_BLOCKED'` and `error` with the project's
  blocked reason instead of only `detail`.
* **`team sleep` refused without a reason.** It now returns `SLEEP_REFUSED` with
  the first bot's reason, matching `sleep all`.

Regressions: `tests/command-reasons.test.js`. The full list is in
`CHANGELOG.md`.

---

# Chickenbots 6.5.6 — Site preparation honesty

**Release 6.5.6.** Baseline `6.5.5`. Build identity **`6.5.6`**. Found by
executing every keyword the usage strings advertise — a stale keyword is a
broken dashboard button, because the controls come from that metadata.

* **`site drain` crashed when no project existed.** It previewed foundation
  hazards for a null project and answered `EXECUTION_ERROR: Cannot read
  properties of null (reading 'sitePreparation')`. A missing project now reports
  `NO_ACTIVE_PROJECT`.
* **Site preparation refusals carried no code.** `site clear`, `excavate`,
  `flatten`, `drain`, `light` and `secure` now return
  `CONFIRMATION_REQUIRED` with `requiresConfirmation`, matching the rest of the
  destructive commands.

Regressions: `tests/construction.test.js`. The full list is in `CHANGELOG.md`.

---

# Chickenbots 6.5.5 — Argument safety

**Release 6.5.5.** Baseline `6.5.4`. Build identity **`6.5.5`**. Three defects
found by feeding every command 21 malformed argument shapes (504 invocations),
racing conflicting commands and probing the async job API.

* **Prototype keys resolved through the game tables.** `mine __proto__` and
  `farm __proto__` returned `Object.prototype` as a target, crop or item
  category, and one item helper then called a non-function and crashed. The ore,
  crop, wood-species and item-category tables now use own-property lookups.
* **`target` accepted anything as a player name,** so `target -1` or
  `target __proto__` joined the authorised PvP list and multi-word input was
  truncated. Names are validated and extra words are refused.
* **A refused async job carried a code but no message.** The runner now promotes
  the result's reason onto the job record. The confirmation gate was already
  enforced on that path.

Regressions: `tests/arg-validation.test.js`, `tests/command-reasons.test.js`.
The full list is in `CHANGELOG.md`.

---

# Chickenbots 6.5.4 — Command honesty

**Release 6.5.4.** Baseline `6.5.3`. Build identity **`6.5.4`**. Nine defects
found by sweeping all 50 commands and every dashboard route. No command grammar,
roster name, default server, auth profile or configuration change.

* **Three woodcutting commands crashed.** `woodcutting plant`, `store` and `chop`
  dereferenced the handler's `pick()` result, which is `null` when no bot is
  named, and answered `EXECUTION_ERROR: Cannot read properties of null (reading
  'name')`. With no bot named they now act on the fleet.
* **Eight results said "failed" without saying why.** `batch` counted a failed
  step as completed; fleet aggregates (`farm all`, `fish all`, `sleep all`) had no
  top-level reason; `mine` with nothing in range, `fish` without a rod,
  `sleep all` in daylight, `farm animals` with no animals and
  `storage organise` all reported bare failures. Each now carries a `code` and a
  message, and `tests/command-reasons.test.js` asserts the rule for every
  refusing command.
* **`task` types were case-sensitive and its usage was incomplete.** `mine_block`
  and `MINE-BLOCK` now normalise to `MINE_BLOCK`, a rejected type lists the valid
  ones, and the usage string documents `add`/`fleet` with parameters.

Regressions: `tests/woodcutting-overhaul.test.js`, `tests/fleet-commands.test.js`,
`tests/farming.test.js`, `tests/construction.test.js`,
`tests/task-pipeline.test.js`, `tests/command-reasons.test.js`. The full list is
in `CHANGELOG.md`.

---

# Chickenbots 6.5.3 — Fleet formation and honest inventory limits

**Release 6.5.3.** Baseline `6.5.2`. Build identity **`6.5.3`**. Three defects
found by driving a live simulation dashboard end to end. No command grammar,
roster name, default server, auth profile or configuration change.

* **`bot all goto` piled every bot on one block.** The fleet form resolved one
  stance for the whole roster. It now uses the `goto all` stance fan, so each bot
  gets its own standable cell around the target.
* **Mining and chopping destroyed drops when the inventory was full, and still
  counted them.** Every dig path funnels through `_digVerified()`, which now
  refuses to break a block the bot cannot hold, and the woodcutting tick refuses
  the same way. The refusal is reported as `code: 'INVENTORY_FULL'` with
  `mined: 0` / `chopped: 0`; a full bot in a fleet run fails alone.
* **The starter kit occupied 35 of 36 slots,** so the first dig filled the
  inventory and gathering refused almost immediately in a fresh sim. The kit now
  uses 30 slots with a partial cobblestone stack, so ordinary mining stacks into
  it.

Regressions: `tests/inventory-pressure.test.js`, `tests/fleet-commands.test.js`.
The full list is in `CHANGELOG.md`.

---

# Chickenbots 6.5.2 — Stop feedback and reconnect activity

**Release 6.5.2.** Baseline `6.5.1`. Build identity **`6.5.2`**. Three defects found
by driving a live simulation dashboard end to end. No command grammar, roster
name, default server, auth profile or configuration change.

* **Stop answered with a network error.** `stop` awaited `runtime.shutdown()`
  inside the `/api/command` handler, and shutdown closes the dashboard server,
  so the JSON reply was torn down before Express flushed it. A live probe got
  `ECONNRESET` in 13 ms for a runtime that had actually stopped, which left the
  operator unable to tell a successful Stop from a broken connection. The
  command now returns `{ ok: true, stopping: true, … }` and stops the runtime
  100 ms later; the browser sees an acknowledgement and the process still exits.
* **The raw schematic JSON export answered "unknown schematic" for every
  design.** `/api/schematics/:id.json` sat behind the generic
  `/api/schematics/:id` route, which matches the same single path segment and
  therefore always replied first. The export route is now registered before it.
* **A reconnected bot advertised "offline" activity.** `disconnect()` writes
  `activity = 'offline'` and nothing cleared it, so after a dashboard reconnect
  (or any supervised rejoin) the bot was online, ready and moving while its card
  read "offline" until restart. `markOnline()` clears the marker when a session
  reaches READY, and the bot summary can no longer report offline activity on a
  connected socket.

Both fixes carry regression tests: `tests/stop-command.test.js` and
`tests/runtime-safety.test.js`. The full list is in `CHANGELOG.md`.

---

# Chickenbots 6.5.1 — 26-defect hardening

**Release 6.5.1.** Baseline `6.5.0`. Build identity **`6.5.1`**. The number is
6.5.1 rather than the review's 6.3.1 because 6.5.0 is the shipped release and
every finding was against that code.

The full list is in `CHANGELOG.md`. The two that matter most:

* The dashboard had no `Host` validation. A page at any domain that rebound its
  DNS to `127.0.0.1` passed the same-origin check because its `Origin` matched
  its own forged `Host`, and could then run any command. `Host` is now checked
  against an allow-list before any route runs (`421 HOST_REFUSED`), `Origin` is
  checked against the same list, and mutating requests must be JSON.
  `DASHBOARD_ALLOWED_HOSTS` names extra hosts (a preview proxy needs its public
  name); `DASHBOARD_TRUST_PROXY` opts into `X-Forwarded-Host` from a loopback
  proxy; `DASHBOARD_MAX_SSE` caps live streams (default 16, `503` above it).
* Player chat could fake authentication: `<griefer> Successfully logged in`
  matched the success regex. Only server-originated chat is classified now,
  `classifyAuthText` rejects player-chat shapes itself, and
  `AUTHENTICATION_PROFILES.md` documents the boundary. A password containing
  `$&` is also sent intact (function replacer), so it no longer fails every
  attempt and risks an AuthMe lockout.

Operational behaviour is otherwise unchanged: one bot (`Bobthechicken`), the
same default server, no `/login` unless a profile is enabled, no new
dependencies, and the same command grammar.

---

# Chickenbots 6.5.0 — Auto Trading

**Release 6.5.0.** Baseline `6.4.0`. Build identity **`6.5.0`**. Two changes: the shipped bot is
**`Bobthechicken`**, and the bot can run a trading loop that pays for itself —
it asks the server for string, sells it to a nearby fisherman, banks the
emeralds and repeats every 65 seconds.

## The loop

```
trade on
  ↓
/strings  ──────────────►  string in the inventory (verified, not assumed)
  ↓
nearest villager whose trades buy string for emeralds   (≤ 24 blocks)
  ↓
trade string → emeralds  ──►  emerald count must rise, or the pass fails
  ↓
nearest chest ≤ 16 blocks  ──►  deposit verified by the chest contents
  ↓
wait 65 000 ms  ─────────►  repeat until `trade off`
```

- A fisherman price is normally 20+ string while one `/strings` grant is
  smaller, so a pass repeats the command up to four times before it reports a
  shortfall.
- Nothing is counted until the world agrees: string must arrive, the emerald
  count must rise, the deposit must leave the inventory.
- A failed pass is not a wedge. It reports a code and waits the same 65 seconds.

## Starting and stopping

Trading is **off by default**. Nothing trades until the operator asks.

| Command | Effect |
| --- | --- |
| `trade status [bot\|all]` | armed state, string/emerald counts, verified trades, countdown |
| `trade on [bot\|all]` | arm the loop; the first pass starts immediately |
| `trade off [bot\|all]` | disarm; a pass in flight stops at its next checkpoint |
| `trade run [bot\|all]` | run exactly one pass now, without arming the loop |

The dashboard has the same surface at **Auto Trading** (`#/auto-trading`), with
arm / one pass / stop buttons per bot and a live countdown to the next pass. The
action watchdog (`cancelCurrent`) disarms trading along with the other
controllers, so a recovery pass can never race a trading pass.

## Failure codes

`BOT_NOT_READY`, `COMMAND_FAILED`, `STRINGS_NOT_DELIVERED`, `NO_FISHERMAN`,
`NO_TRADE`, `TRADE_UNVERIFIED`, `NO_CHEST`, `DEPOSIT_FAILED`, `TRADE_STOPPED`,
`TRADE_ERROR`, `TRADE_BUSY`, `TRADE_UNSUPPORTED` (adapter cannot open a villager
window). Each one names the step that failed, so the dashboard row is enough to
fix the setup — stand a fisherman near the bot, put a chest within 16 blocks.

## Configuration

| Key | Env | Default |
| --- | --- | --- |
| `trading.enabled` | `MC_TRADE_ENABLED` | `false` |
| `trading.command` | `MC_TRADE_COMMAND` | `/strings` |
| `trading.stringItem` | `MC_TRADE_STRING_ITEM` | `string` |
| `trading.currencyItem` | `MC_TRADE_CURRENCY_ITEM` | `emerald` |
| `trading.intervalMs` | `MC_TRADE_INTERVAL_MS` | `65000` |
| `trading.stringWaitMs` | `MC_TRADE_STRING_WAIT_MS` | `6000` |
| `trading.stringPollMs` | `MC_TRADE_STRING_POLL_MS` | `250` |
| `trading.villagerRadius` | `MC_TRADE_VILLAGER_RADIUS` | `24` |
| `trading.chestRadius` | `MC_TRADE_CHEST_RADIUS` | `16` |
| `trading.approachRange` | `MC_TRADE_APPROACH_RANGE` | `3` |
| `trading.maxTradesPerCycle` | `MC_TRADE_MAX_PER_CYCLE` | `16` |
| `trading.maxStringCommandsPerCycle` | `MC_TRADE_MAX_STRING_COMMANDS` | `4` |

## The server

`MC_HOST` now defaults to **`chungismp.swiftservers.org`** on port `25565`
(`MC_VERSION=auto`), replacing the Aternos host. Everything else about joining
is unchanged and deliberately generic: a validated status ping before any login
socket, jittered spacing between joins, and a bounded rejoin hold-down when the
host throttles. Override `MC_HOST`/`MC_PORT` in `.env` if the panel gives you a
different port.

## The roster

`BOT_NAMES` is the single frozen account **`Bobthechicken`**. The four other
accounts from earlier releases are never created or connected. Fleet behaviour
is still supported for a multi-bot deployment by passing an explicit
`botNames` list; command targets resolve an exact roster name first and then a
case-insensitive match, so `trade on bobthechicken` reaches `Bobthechicken`.

## Fixed after the first live join

The first live connection to `chungismp.swiftservers.org` (protocol 775, 1.21.2+)
crashed the process immediately after spawn:

```
TypeError: object is not iterable (cannot read property Symbol(Symbol.iterator))
    at record (src/bot/realBot.js:2627) -> RealBot._syncInventory ->
    mineflayer health plugin 'spawn' handler
```

Modern versions send enchantments as **data components**, i.e. an object map
(`{ 'minecraft:sharpness': 2 }`), while the code iterated the NBT-era list of
`{ name, lvl }`. Two changes:

- `_enchantMap()` accepts both shapes (and the `minecraft:` namespace), and
  counts are recorded before any optional metadata is read, so an unknown item
  shape can only cost metadata, never the count.
- `_syncInventory()` is a guarded wrapper over `_syncInventoryUnsafe()`: a throw
  inside a mineflayer event handler is logged once and the last good inventory
  map is kept, instead of shutting the runtime down.

Both are covered by regression tests in `tests/realbot-verification.test.js`.

The Auto Trading page itself also shipped with a render-time bug: a local
`const command` (the configured command string) shadowed the module-level
`command()` button helper, so the dashboard showed "This view failed to render —
command is not a function". The helper is now `runButton()`, and
`tests/dashboard-trading-page.test.js` renders the actual page module in Node for
the empty, disarmed, armed and failed states.

## Villager detection and the join skin

The first live passes reported `NO_FISHERMAN — no villager within 24 blocks buys
string for emerald`, which conflated three different situations. Now a pass scans
before it types, and the failure names what the bot can actually see:

| code | meaning |
| --- | --- |
| `NO_ENTITIES` | the client tracks nothing around it (entity tracking / chunk view) |
| `NO_VILLAGERS` | entities tracked, none of them a villager — the error lists them |
| `NO_FISHERMAN` | a villager exists, the nearest is outside the trade radius — the error gives the distance |
| `NO_TRADE` | villagers in reach, none trades string → emeralds |

- `trade scan [bot|all]` shows entity count, villager count and nearest villager
  distance without moving or typing anything.
- `MC_TRADE_VILLAGER_RADIUS` defaults to 32 (was 24); `MC_TRADE_SEARCH_RADIUS`
  (64) is the wider diagnostic scan.
- The Auto Trading page gained a **Villagers seen** column and a **Scan** button.
- `MC_SKIN_ON_JOIN` is **retired** — nothing is typed on join. The server
  already skins the bot; a stale `MC_SKIN_ON_JOIN=true` is logged as ignored.

### The first live trade

The next live pass found the villager and reported
`TRADE_UNVERIFIED — the villager accepted 16 trade(s) but no emerald reached the
inventory`. The trade table, the villager and the click were all fine: the bot
read its inventory before the slot updates that carry the emeralds arrived.

- `RealBot.openVillager()` now waits (bounded, 700 ms) for the inventory to
  change after a trade, and the controller polls briefly for the emerald before
  calling a trade unverified.
- Emeralds are counted as banked only when the inventory drop proves they left
  the bot. A container that answers without moving items is `DEPOSIT_UNVERIFIED`
  and the emeralds stay in the inventory for the next pass.
- `TRADE_EXHAUSTED` means the fisherman has used all of its string trades and
  will restock; `NO_TRADE` still means it does not buy string at all.
### What ended the recovery loop

`unsafe spawn: creeper 13.4m away` put the bot into recovery for 30 s at a time
on every spawn. Any hostile anywhere inside the 16 m threat scan counted as an
emergency, which on a live server means "always". A spawn is now unsafe only
when something can actually reach the bot:

- a hostile within `MC_SPAWN_DANGER_RADIUS` (8 m), or one at an unknown distance,
- three hostiles inside that radius,
- critical health or food, or a real hazard (lava, suffocation).

Everything further away is recorded and scored, not treated as an emergency.
Related fixes from the same sweep: unknown distances are no longer read as 0 m
(`Number(null) === 0`), `trade <typo>` reports an unknown action instead of an
unknown bot, the status cache is only refreshed live when somebody is watching,
and a partially filled chest no longer makes the next deposit ask for emeralds
the bot no longer holds.

### Recovery and stalls are not trading failures

Live pass 3 found the fisherman and then reported
`NO_TRADE — movement paused while resynchronising after a client stall`: the bot
had spawned next to a creeper, emergency recovery owned it for a minute, and the
1.5 s movement pause after a client stall was treated as "no villager sells
string".

- The pass defers with `BOT_RECOVERING` while emergency recovery owns the bot.
- A stall-paused walk is retried up to three times; a walk that still fails
  reports `MOVE_PAUSED` (transient) or `TRADE_UNREACHABLE` with the movement
  error, never `NO_TRADE`.
- Transient failures (`MOVE_PAUSED`, `BOT_RECOVERING`, `TRADE_UNREACHABLE`,
  `BOT_NOT_READY`) retry after 10 s instead of the full 65 s; the Auto Trading
  page shows `Retrying after <code>`.
- `tests/auto-trading-live-path.test.js` drives the whole pass through the live
  adapter (`openVillager` → trade → `openContainer` → measured deposit) with a
  fake client, including the delayed-packet case and a chest that keeps nothing.

## Verified

`npm test` 838/838 · `npm run lint` clean · `npm run validate` PASSED ·
`npm run deploy:check` green · `npm run commands:audit` 0 failures over 50
commands and 38 dashboard pages.

The live `chungismp.swiftservers.org` path was not exercised. The loop is verified against the
same adapter contract that `RealBot` (mineflayer) implements, including
`openVillager()`, in `tests/auto-trading.test.js`. Before relying on it, check
that the server's `/strings` plugin grants string and that a fisherman trades
string for emeralds within 24 blocks of the bot, with a chest within 16.
