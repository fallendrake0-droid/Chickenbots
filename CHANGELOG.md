# Changelog

All notable changes to Chickenbots are recorded here. The version in this file,
`package.json`, the README and the release notes is authoritative for the build
identity exposed by the dashboard and terminal.

## [6.5.11] — 2026-11-22

**Bug-fix release.** Found by probing the structured `{name, args, confirm}`
control path. No command grammar, roster name, default server, auth profile or
configuration change.

### Structured control path

- **An object argument was laundered into `[object Object]`.** `executeStructured`
  built its line with `args.map(serializeArg)` directly, skipping the
  argument-type guard in `serialize()`, so `{"name":"status","args":[{"a":1}]}`
  ran the literal line `status "[object Object]"` and returned `ok: true`. It now
  shares the serialiser and refuses with `ARGS`.
- **A truthy non-boolean confirmed a destructive command.** The gate was
  `confirmed || …`, so `confirmed: "false"` (a stringified checkbox) satisfied it
  and ran `site clear`, `stop` or `builder run`. It is now `confirmed === true`.
  Regression: `tests/command-manifest.test.js` (mutation-checked: the test fails
  with the fix reverted).

## [6.5.10] — 2026-11-22

**Bug-fix release.** Found by probing the dashboard control API with malformed
requests. No command grammar, roster name, default server, auth profile or
configuration change.

### Control API

- **A non-string `line` was stringified and executed.** `POST /api/command` with
  `{"line": 42}` (or an object) ran a command line the caller never wrote, and
  the audit trail recorded the coerced text. It is now refused with
  `code: 'ARGS'` and `command line must be a string`.
- **A malformed JSON body had no code.** The parser's message was returned as a
  bare `{ ok: false, error }`, so a client could only pattern-match prose. It
  now returns `code: 'BAD_JSON'`; an oversized body returns
  `code: 'BODY_TOO_LARGE'`.
  Regression: `tests/dashboard-host-guard.test.js` (mutation-checked: the test
  fails with the fix reverted).

## [6.5.9] — 2026-11-22

**Bug-fix release.** Found by sweeping all 248 usage-derived subcommands plus
toggle state round-trips and command-argument validation. No command grammar,
roster name, default server, auth profile or configuration change.

### Silent empty filters

- **An unknown filter listed nothing instead of erroring.** `task list bogus`
  and `team tasks bogus` answered `ok: true` with an empty task list, and
  `team memory bogus` answered `ok: true` with no observations — an operator
  reads that as "nothing recorded" rather than "that filter does not exist".
  All three now return `COMMAND_ERROR` naming the valid statuses or observation
  types. Regression: `tests/command-reasons.test.js` (mutation-checked: the
  test fails with the fix reverted).

## [6.5.8] — 2026-11-22

**Bug-fix release.** Found by sweeping all 84 subcommands of the player,
combat, gear, potions, totem, trade, find, queue, storage and materials
surfaces. No command grammar, roster name, default server, auth profile or
configuration change.

### Failure reasons

- **Eleven aggregate results refused without a reason.** Nine `players` actions
  (`follow`, `escort`, `guard`, `observe`, `come`, `give`, `drop`, `message`,
  `greet`), plus `totem refill` and `trade run`, returned `ok: false` with the
  explanation only inside their per-bot rows. A shared `rowFailure()` helper now
  folds the first failing row's `code`/`error` (then `reason`/`note`) into the
  aggregate, so the player action, the totem refill and the trade cycle all say
  what went wrong. Regression: `tests/command-reasons.test.js`.

### Player arguments

- **A missing argument was reported as an invalid value.** `players info`
  answered `invalid player name 'undefined'` and `players give Steve` answered
  `invalid item name 'undefined'`, sending the operator looking for a bad name
  instead of a missing one. Both now return a usage line.
  Regression: `tests/command-reasons.test.js`.

## [6.5.7] — 2026-11-22

**Bug-fix release.** Two defects found by driving the construction pipeline and
the team/home command surface. No command grammar, roster name, default server,
auth profile or configuration change.

### Construction

- **A blocked build phase reported no reason.** `_blockPhase()` — used by every
  pipeline phase, including material acquisition — returned
  `{ ok: false, blocked: true, detail }`, so `materials gather confirm` and
  `builder advance` answered a failure whose explanation sat only in `detail`.
  A client reading `error`/`code` (as every other command provides) showed a
  blank failure. Blocked phases now carry `code: 'PHASE_BLOCKED'` and `error`
  alongside `detail`, plus the project's blocked reason.
  Regression: `tests/command-reasons.test.js`.

### Team

- **`team sleep` refused without a reason.** The team form aggregated per-bot
  results but copied no reason, so a daytime `team sleep` reported `ok: false`
  with nothing else. It now returns `SLEEP_REFUSED` with the first bot's reason,
  matching `sleep all`. Regression: `tests/command-reasons.test.js`.

## [6.5.6] — 2026-11-22

**Bug-fix release.** One defect found by executing every keyword the command
usage strings advertise (a stale usage keyword is a broken button, because the
dashboard builds its controls from that metadata), plus one honesty gap in the
same handler. No command grammar, roster name, default server, auth profile or
configuration change.

### Construction

- **`site drain` crashed with no active project.** The unconfirmed branch
  previewed foundation hazards for `activeProject()`, which is `null` when no
  construction project exists, so the command answered
  `EXECUTION_ERROR: Cannot read properties of null (reading 'sitePreparation')`
  — and that hazard preview was the only thing standing between an operator and
  a destructive action. `_liquidsInFoundation()` now treats a missing project as
  "no known liquids", and an unconfirmed `drain` with no project reports
  `NO_ACTIVE_PROJECT`. Regression: `tests/construction.test.js`.
- **Site preparation refusals had no code.** `site clear`, `excavate`,
  `flatten`, `drain`, `light` and `secure` refused with a message and
  `needsConfirmation` but no `code`, so a client keying on `CONFIRMATION_REQUIRED`
  (as it does for `storage deposit`, `excavate start` and `home build`) showed a
  bare failure. They now return `code: 'CONFIRMATION_REQUIRED'` with
  `requiresConfirmation: true`, and `runPhase` returns
  `NO_ACTIVE_PROJECT` when there is nothing to build.

## [6.5.5] — 2026-11-22

**Bug-fix release.** Three defects found by feeding every command 21 malformed
argument shapes (504 invocations), racing conflicting commands and probing the
async job API. No command grammar, roster name, default server, auth profile or
configuration change.

### Command arguments

- **Inputs were used as bare object keys.** `mine __proto__`, `farm __proto__`
  and
  any other prototype key resolved through the ore, crop, wood-species and item
  category tables to `Object.prototype`, so the bot was told to mine, farm or
  categorise `[object Object]`. `matchesCategory` would then call a
  non-function and crash its caller. All four lookups now use own-property
  checks; `isMineableTarget`, `isOreName`, `requiredPickaxeTier`,
  `normalizeCrop`, `normalizeLogTypes` and `sumCategory` all return the honest
  "unknown" answer. Regression: `tests/arg-validation.test.js`.
- **`target` stored anything as a player name.** `target -1`, `target {}` and
  `target __proto__` were added to the authorised PvP list, where the fleet
  would try to find them; multi-word input was silently truncated to the first
  word. Names are now validated (letters, digits and `_`, 1–16 characters,
  prototype keys refused) and extra words are an error rather than a truncated
  name. Regression: `tests/arg-validation.test.js`.

### Job API

- **A refused async job did not say why.** The job record carried the failure
  code but a `null` `error`, so the reason was only visible by digging into
  `job.result`. The runner now promotes the result's `error`/`reason`/`note`
  onto the job. Regression: `tests/command-reasons.test.js`.
  The confirmation gate itself was already enforced on this path: an async
  `excavate start` still ends `CONFIRMATION_REQUIRED`.

## [6.5.4] — 2026-11-22

**Bug-fix release.** Nine defects found by sweeping all 50 commands and every
dashboard route for crashes and unexplained failures. No command grammar,
roster name, default server, auth profile or configuration change.

### Crashes

- **`woodcutting plant`, `woodcutting store` and `woodcutting chop` crashed with
  no bot named.** The handler's `pick()` helper returns `null` for "no bot
  given" (most subcommands read every roster row there), and those three
  branches dereferenced it: every one answered
  `EXECUTION_ERROR: Cannot read properties of null (reading 'name')`. The usage
  says `[bot|all]`, so the no-argument default is now the whole fleet.
  Regression: `tests/woodcutting-overhaul.test.js`.

### Honest failures

Nine results that reported `ok: false` without a reason (or counted a failed
step as completed) now name the cause. Assertion: every refusing command in
`tests/command-reasons.test.js` must carry a non-empty reason.

- **`batch` counted a failed step as completed.** A batch that stopped on a bad
  step reported `completedSteps` equal to the number of attempted steps and gave
  no top-level reason. `completedSteps` now counts successes only, and the
  result carries `failedStep`, `code` and `error`. Regression:
  `tests/fleet-commands.test.js`.
- **Fleet aggregates** (`farm all`, `fish all`, `sleep all`, …) reported
  `ok: false` with no reason at all. `runFleetActions` now copies the first
  failing row's `code`/`error` (falling back to its `reason`/`note`) to the
  aggregate, and `FLEET_NO_REASON` only appears if no row explains itself.
- **`mine` with no target found nothing and said nothing.** `mineNearby` now
  returns `NO_ORES`, `INVENTORY_FULL` or `SCAN_TRUNCATED` with a message.
- **`fish` without a rod** returned `{ ok: false }` with the reason buried in a
  per-cast row; the command now reports `NO_CATCH` and the row's message.
- **`sleep all` in daylight** reported a bare failure; it now reports
  `SLEEP_REFUSED` with the row's reason.
- **`farm animals`** with no animals returned only a `note`; it now returns
  `NO_ANIMALS` / `ANIMALS_UNFED` plus `error`, keeping the old `note` field.
  Regression: `tests/farming.test.js`.
- **`storage organise confirm`** returned `{ ok: false }` with the reasons only
  inside `actions`. It now returns `STORAGE_UNAVAILABLE` / `PARTIAL_STORAGE`
  with the first blocker. Regression: `tests/construction.test.js`.

### Command surface

- **`task` usage was incomplete and its types were case-sensitive.** `task`'s
  usage string omitted `fleet` (which the code supports) and listed no
  parameters; `task add mine_block` failed while `task add MINE_BLOCK` worked.
  Types are now normalised (`mine_block`, `MINE-BLOCK`, `Mine_Block` all become
  `MINE_BLOCK`), a rejected type lists every valid one, and the usage string
  documents `add`/`fleet` with parameters. Regression:
  `tests/task-pipeline.test.js`.

## [6.5.3] — 2026-11-22

**Bug-fix release.** Three defects found by driving a live simulation dashboard
end to end, continuing the 6.5.2 sweep. No command grammar, roster name, default
server, auth profile or configuration change.

### Fleet

- **`bot all goto x y z` stacked the whole roster on one block.** Six bots told
  to walk to the same coordinate resolved to the same stance and piled up on it;
  only the single-bot form spread them. The fleet form now uses the same stance
  fan as `goto all` (one distinct stance per bot, five standable cells around the
  target), so a fleet move ends with the roster in loose formation. Regression:
  `tests/fleet-commands.test.js` (a full roster must occupy more than one block).

### Gathering

- **A full inventory kept mining and chopping, and counted drops it could not
  hold.** `mineBlocks` and `woodcutting.chopTree()` broke blocks with no free
  slot, so the item despawned while the run still reported `mined: N` /
  `chopped: N` and the ledger recorded the loss as production. The dig itself now
  refuses: `MiningController._digVerified()` — the single funnel for ore, block,
  stair-shaft and branch digs — checks capacity before touching the world, and
  `WoodcuttingController` checks at the start of a tick and before a felling.
  Both return `{ ok: false, code: 'INVENTORY_FULL', error: 'inventory is full;
  deposit before …' }` with `mined: 0` / `chopped: 0`, and `chop` reports that
  reason instead of the generic "no tree was chopped and verified". A full bot in
  a fleet run fails alone: `chop all` with one full bot reports
  `completed: 4, failed: 1` and the other four keep working. Regressions:
  `tests/inventory-pressure.test.js`.
- **The starter kit left one free slot.** The kit used 35 of 36 slots, so the
  first dig filled the inventory and every later gather refused — the sim felt
  broken out of the box. The kit now uses 30 slots (6 free), below the storage
  pressure trigger, and its cobblestone stack is no longer an exact multiple of
  64 so ordinary stone mining stacks into it instead of needing a new slot.
  Quantities only: no item was removed from the kit.

## [6.5.2] — 2026-11-22

**Bug-fix release.** Three defects found while exercising a live simulation
dashboard end to end. No command grammar, roster name, default server, auth
profile or configuration change.

### Dashboard

- **Stop no longer reports a network failure.** `stop` awaited
  `runtime.shutdown()` inside the `/api/command` handler, and shutdown closes the
  dashboard server, so the JSON reply was destroyed before Express could flush
  it: the operator's Stop click always surfaced as `ECONNRESET` (13 ms in a live
  probe) even though the runtime had stopped. The command now returns
  `{ ok: true, stopping: true, … }` first and shuts the runtime down 100 ms
  later, so the button gets an honest acknowledgement and the process still
  exits on its own. Regression: `tests/stop-command.test.js`.
- **The raw schematic JSON export responds instead of claiming the design is
  unknown.** `/api/schematics/:id.json` was registered after `/api/schematics/:id`;
  both patterns match one path segment, so the generic route answered first and
  every export request — valid design or not — came back `404 unknown schematic`.
  The export route now registers first. Regression: the dashboard endpoint test
  in `tests/controllers.test.js`.
- **A reconnected bot no longer advertises "offline" activity.** `disconnect()`
  writes `activity = 'offline'` and nothing cleared it, so after a dashboard
  disconnect/reconnect — or any supervised rejoin — the bot was online, ready
  and moving while its card read "offline" until the process restarted.
  `markOnline()` now clears that marker when a session becomes READY again (real
  and simulated adapters), and `summary()` cannot report offline activity on a
  connected socket. Regression: `tests/runtime-safety.test.js`.

## [6.5.1] — 2026-11-22

**Security and reliability fix release.** Twenty-six defects found in a review of
6.5.0, each with a regression test. No command grammar, roster name, default
server or default auth profile changes. 6.5.1 ships instead of the review's
suggested 6.3.1 because 6.5.0 is the current release; the findings were all
against that code.

### Security

- **BUG-01** — the dashboard now validates `Host` before any route runs and
  refuses anything not on the allow-list with `421 HOST_REFUSED`. `Origin` is
  compared against the same allow-list instead of the request's own `Host`, so a
  DNS-rebinding page can no longer drive `/api/command`. New
  `DASHBOARD_ALLOWED_HOSTS` and `DASHBOARD_TRUST_PROXY`; `/healthz` stays exempt.
  Mutating requests must carry `application/json` (the schematic upload is
  exempt because it takes raw bytes).
- **BUG-02** — only server-originated chat feeds auth classification. Player
  chat, whispers and `profileless_chat` can no longer fake a login prompt,
  satisfy a login waiter or raise `AUTH_REQUIRED_MANUAL`.
- **BUG-03** — `{password}` is substituted with a function replacer, so a
  password containing `$&`, `$1`, `` $` `` or `$'` is sent intact.
- **BUG-04** — the session cookie is an HMAC-signed `{id, exp}` minted from a
  per-process key, accepted only from `Cookie`, refreshed only when missing or
  near expiry, and marked `Secure` behind TLS. A restart invalidates old
  sessions and the cookie is never a bearer token.
- **BUG-05** — uploaded schematic filenames are plain names only (traversal is
  rejected, not normalised quietly), upload bytes are stored inside the
  catalogue so `reimport` works, `reimport` refuses any path outside the
  catalogue, and a `application/json` native upload reaches `express.raw`.
- **BUG-07** — the audit trail records `source: 'dashboard'`; a client cannot
  claim `terminal`/`cli`, and a supplied operator label is cleaned and
  namespaced.

### Reliability

- **BUG-06** — live streams are capped by `DASHBOARD_MAX_SSE` (default 16) with
  `503` + `Retry-After` instead of silent eviction, and the world-pulse revision
  is tracked per client, so one browser connecting no longer freezes another's
  terrain view.
- **BUG-09** — the live lock is created with `O_EXCL`, records
  `{pid, startedAt, hostname, argv0}`, reclaims a stale holder once, and reads
  the legacy plain-pid format.
- **BUG-10** — `src/index.js` and `src/cli.js` install SIGINT/SIGTERM and
  exception handlers before the first `await`, and shut the runtime down when
  startup fails. Ctrl+C during a slow `runtime.start()` is graceful.
- **BUG-11** — container leases can be renewed; the inventory transfer renews
  its lease while the window is open, so a slow transfer is no longer handed to
  a waiter mid-write. `stats.renewed`/`stats.refusedRenew` expose it.
- **BUG-12** — the custom-catalogue scan counts duplicate files once, prunes
  entries whose file disappeared, separates `scanRejected` from
  `uploadRejected`, and keeps generating a unique id under `force`.
- **BUG-16** — the dashboard removes its one-shot `error` listener after a
  successful listen and logs later errors instead of crashing.
- **BUG-18** — a restored construction project has `paused` and `status` in
  agreement, so `resume` works after a restart.
- **BUG-19** — every persistence write (`construction`, schematic manifest,
  custom catalogue) uses the shared atomic writer with a unique temp name and
  `fsync`.
- **BUG-26** — `trust proxy` follows `DASHBOARD_TRUST_PROXY`, so the rate-limit
  key is the client, not the proxy.

### Correctness

- **BUG-13** — a relative `MC_CREDENTIALS_FILE` resolves against the repository
  root, not the working directory.
- **BUG-14** — the `.env` reader accepts `export`, strips unquoted ` #` tails,
  and keeps quoted values verbatim.
- **BUG-15** — `--port`/`--host` are validated (exit code 2 with usage), and CLI
  overrides go through `validateConfig`.
- **BUG-17** — the unreachable Sponge v2 branch is replaced by an explicit
  `sponge2`/`schem2` alias.
- **BUG-20** — every configured secret is redacted regardless of length; short
  ones match on word boundaries so logs are not shredded.
- **BUG-21** — `PVP_ENABLED` is read first; the old `PvP_ENABLED` still works
  with a deprecation warning.
- **BUG-22** — stale "ten bots" comments describe the one-bot roster.
- **BUG-23** — one `isLoopbackHost`/`isAllowedHost` implementation in
  `src/util/net.js` handles bracketed IPv6 and `127.0.0.0/8`.
- **BUG-24** — `schematics export` and `custom export` report
  `overwritten: true` when they replace an earlier file.
- **BUG-25** — historical reports moved to `docs/history/`; `README.md`,
  `CHANGELOG.md` and `AUTHENTICATION_PROFILES.md` stay at the root.
- **Lint** — `scripts/lint.js` flags a string `.replace()` with a bare
  identifier in `src/bot/` and `src/util/`, and a `path.join()` of a
  caller-supplied name without a containment check in `src/building/` and
  `src/dashboard/`.

## [6.5.0] — 2026-11-22

**Auto trading release.** Baseline `6.4.0`. The shipped bot is
**`Bobthechicken`**, and it can run a self-contained trading loop: type
`/strings`, sell the string to the nearest fisherman villager for emeralds, put
the emeralds in the nearest chest, wait 65 seconds and start again. Trading is
off by default and is armed with `trade on`.

### Added

- **Auto trading controller** (`src/trading/autoTrader.js`). One pass is:
  bank leftovers → type the configured command (`/strings`) → wait for the
  string to reach the inventory → walk to the nearest villager whose trade
  table buys string for emeralds → trade → deposit the emeralds in the nearest
  chest → schedule the next pass `MC_TRADE_INTERVAL_MS` (65 000 ms) later. A
  failed pass also waits the full interval and reports its code
  (`BOT_NOT_READY`, `COMMAND_FAILED`, `STRINGS_NOT_DELIVERED`,
  `NO_FISHERMAN`, `NO_TRADE`, `TRADE_UNVERIFIED`, `NO_CHEST`,
  `DEPOSIT_FAILED`, `TRADE_STOPPED`, `TRADE_ERROR`, `TRADE_BUSY`).
- **`trade` command** — `trade status [bot|all]`, `trade on [bot|all]`,
  `trade off [bot|all]`, `trade run [bot|all]` (one pass now, without arming
  the loop). The command is fleet-aware and rides the existing argument
  schema, metadata catalogue and palette.
- **Auto Trading dashboard section** (`#/auto-trading`) — armed state, string
  and emerald counts, verified trades, earned/banked totals, per-bot countdown
  to the next pass and arm/pass/stop buttons. The snapshot exposes a `trading`
  section next to the other controllers.
- **Adapter primitive `openVillager()`** — normalised trade windows on
  `RealBot` (mineflayer `openVillager`) and `MockBot`; the base adapter answers
  `TRADE_UNSUPPORTED` rather than pretending.
- **Configuration** — `trading.{enabled, command, stringItem, currencyItem,
  intervalMs, stringWaitMs, stringPollMs, villagerRadius, chestRadius,
  approachRange, maxTradesPerCycle, maxStringCommandsPerCycle}` with
  `MC_TRADE_*` environment overrides and range validation.

### Changed

- **The bot is `Bobthechicken`.** `BOT_NAMES` (and every gate that publishes
  it: `.env.example`, auth profile example, README, deploy check, dashboard)
  reports `Bobthechicken` instead of `________`.
- **Server target.** `MC_HOST` defaults to `chungismp.swiftservers.org` on port
  `25565` (`MC_VERSION=auto`), replacing the Aternos host. `.env.example`, the
  README, the compatibility matrix, the configuration self-check and the deploy
  check assert the new default. The join spacing, version probe and rejoin
  hold-down are unchanged: they are generic to public hosts, not Aternos
  specific.
- **Roster names are case sensitive but operator-friendly.** Command targets
  and controller names resolve an exact roster match first, then a
  case-insensitive one, so `players follow Alex bobthechicken` still reaches a
  `Bobthechicken` deployment.
- **The watchdog disarms trading.** `cancelCurrent()` stops the trade loop with
  the other controllers, so a recovery pass cannot race the trading pass.
- **`/strings` may be repeated within a pass.** A fisherman price (20+ string)
  is usually larger than one command grant, so a pass repeats the command up to
  `MC_TRADE_MAX_STRING_COMMANDS` times (4) before reporting a shortfall.

### Changed (villager detection and the join skin)

- **Trading looks before it types.** A pass now scans the world first; with no
  villager inside `MC_TRADE_VILLAGER_RADIUS` the command is not sent, so string
  no longer piles up with nothing to spend it on.
- **Honest failure codes.** `NO_ENTITIES` (the bot tracks nothing around it),
  `NO_VILLAGERS` (entities but no villager; the error lists what it saw) and
  `NO_FISHERMAN` (a villager exists but the nearest is out of range; the error
  gives the distance) replace the single misleading "no villager within 24
  blocks" message. A wider `MC_TRADE_SEARCH_RADIUS` (64) scan produces the
  diagnosis.
- **`trade scan [bot|all]`** reports entity count, villager count and the nearest
  villager's distance without moving, typing or opening a window.
- **Radii.** `MC_TRADE_VILLAGER_RADIUS` now defaults to 32 (was 24);
  `MC_TRADE_SEARCH_RADIUS` (64) is new.
- **Auto Trading page.** New "Villagers seen" column (seen villagers / seen
  entities, nearest villager distance) and a `Scan` button per bot.
- **The join skin is retired.** Nothing is typed on join: the server already
  gives the bot its own skin. A stale `MC_SKIN_ON_JOIN=true` is reported as an
  ignored config warning instead of being obeyed.

### Fixed (third live run)

- **A hostile in sight is no longer an emergency.** `RecoveryManager` treated
  *any* hostile inside the 16-block threat scan as an unsafe spawn, so a creeper
  13.4 m away put the bot into a 30 s recovery (and away from all work) on a
  busy public server. Only a hostile within `MC_SPAWN_DANGER_RADIUS` (8 m), a
  pack of three inside that radius, critical health/food or a real hazard now
  makes the spawn unsafe; distant hostiles are recorded and scored.
- **Unknown distances are unknown.** `Number(null)` is `0`, so a threat the
  client reported without a distance was scored as "on top of you" and logged
  as `zombie 0.0m away`. It is now recorded as an unknown distance (still
  unsafe, because it cannot be proven safe).
- **`trade bunk` said "unknown bot bunk".** A mistyped action is now reported as
  an unknown action, listing `status, on, off, run, scan`.
- **Idle status refreshes cost nothing.** With no dashboard viewer and no API
  call in the last 30 s, the controller status cache is refreshed one tick in
  three (still inside the 30 s freshness window) instead of every 750 ms tick.
  On the live box a single controller refresh took up to 1.05 s, and those
  bursts stalled the client ticker enough to pause movement — which is what
  trading kept tripping over.
- **Deposits re-read the balance.** A partially filled chest no longer makes the
  next chest deposit a count the bot no longer holds, and the pass log no longer
  claims a 65 s wait when it is retrying in 10 s.
- **A truncated ore scan is resumed, not abandoned.** Under load the 250 ms
  scan budget can expire before the cursor reaches the ore, and the fleet then
  sank a blind shaft and mined nothing (a real cross-suite failure). `mineNearby`
  now resumes the saved cursor up to three times before falling back, so a slow
  machine does not change the answer.
- Safety-stage timings are logged as whole milliseconds.

### Fixed (the first live trade)

- **A successful trade is no longer called unverified.** `RealBot` read its
  inventory immediately after `window.trade()` resolved, but the trade response
  and the slot updates that carry the emeralds are different packets — so a
  villager that accepted 16 trades looked like it had paid nothing
  (`TRADE_UNVERIFIED`). The adapter now re-reads the counts and waits (bounded,
  700 ms) for the inventory to change; the controller also polls briefly before
  failing a trade, so the same lag cannot produce a false failure.
- **Deposits count the inventory, not the request.** Emeralds are only counted
  as banked when the inventory drop proves they left; a chest that answers
  without moving an item is reported as `DEPOSIT_UNVERIFIED` and the emeralds
  stay with the bot.
- **`TRADE_EXHAUSTED`** separates "this fisherman has used all of its string
  trades" (it restocks over time) from "this villager does not buy string".
- **Trading waits for emergency recovery.** A pass used to path to the villager
  while the bot was fleeing a creeper and reported the movement refusal as
  `NO_TRADE — movement paused while resynchronising after a client stall`. The
  pass now defers with `BOT_RECOVERING`, retries a stall-paused walk (up to 3
  attempts), and reports `MOVE_PAUSED` / `TRADE_UNREACHABLE` with the real
  reason. Transient codes retry on a 10 s backoff instead of the full 65 s.
- `tests/auto-trading-live-path.test.js` runs the whole pass through the live
  adapter — `RealBot.openVillager()` → trade → inventory re-read →
  `RealBot.openContainer()` → measured deposit — against a fake client, so the
  packet ordering that caused the live failure stays covered.

### Fixed

- **Spawn crash on 1.21.2+ item data.** `RealBot._syncInventory()` iterated
  `item.enchants` directly. On modern protocol versions enchantments are data
  components (`{ 'minecraft:sharpness': 2 }`) rather than the NBT-era list of
  `{ name, lvl }`, so the spawn inventory sync threw `object is not iterable`
  and the process exited. Enchantments are now read through `_enchantMap()`,
  which accepts both shapes and strips the `minecraft:` namespace, and item
  counts are recorded before any optional metadata is read, so a hostile or
  unknown shape can only cost metadata. `_syncInventory()` itself is now a
  guarded wrapper over `_syncInventoryUnsafe()`: a throw inside a mineflayer
  event handler is logged once and the last good inventory map is kept instead
  of terminating the runtime.

- **The Auto Trading page rendered an error card.** `pages/trading.js` declared a
  local `const command` (the configured command string) that shadowed the
  module-level `command()` button helper, so `render()` threw
  `command is not a function` and the shell showed "This view failed to render"
  instead of the section. The helper is now `runButton()`, and
  `tests/dashboard-trading-page.test.js` renders the real page module in Node
  (imports stubbed, page logic untouched) for the empty, disarmed, armed and
  failed states.

### Verified

`npm test` 838/838, `npm run lint` clean, `npm run validate` PASSED,
`npm run deploy:check` and `npm run commands:audit` green with 50 commands and
38 navigation pages. The live connection path was not exercised against
`chungismp.swiftservers.org`; the loop is verified against the same adapter contract in
`tests/auto-trading.test.js`.

## [6.4.0] — 2026-11-22

**Deployment release.** Baseline `6.3.0`. The shipped configuration now runs a
single bot, the default server is the Aternos host, and a destination with no
standable stance is refused immediately instead of consuming the shared plan
budget. No public contract changes: every Express route, CLI command, result
code, dashboard control and configuration key behaves as before, and every
existing navigation code keeps its meaning.

### Changed

- **One bot.** `BOT_NAMES` is the single frozen account `________`. The other
  four accounts are never created or connected, and every gate (deploy check,
  validation, config self-check, README/credential consistency) asserts the
  single-name roster. Fleet cooperation is still supported: `createRuntime()`
  accepts an explicit `botNames` list and `RealBot` a matching `roster`, which
  is how the test suite exercises focus fire, shared leases and rescue.
- **Server target.** `MC_HOST` defaults to `BGC1-d99X.aternos.me` on port
  `25565` (`MC_VERSION=auto`). `.env.example`, the README, the terminal banner
  and the dashboard configuration view report the same values.
- **Roster-aware services.** Team memory attribution, player-directory team
  exclusion, player-target teammate refusal, PvP target validation, fleet
  command fan-out, task fan-out, dashboard bot actions and the dashboard's
  reported roster all read the runtime roster instead of a literal five-name
  list, so a multi-bot deployment keeps the same safety rules.

### Fixed

- **Goal with no standable cell.** `PlanSession` now answers
  `goal-not-standable` (`NO_STANDABLE_GOAL`) after one bounded stance scan,
  with zero A* expansions, instead of expanding the loaded envelope until the
  shared 700 ms plan budget ran out. Unloaded goal areas are still reported as
  `DESTINATION_UNLOADED`, and existing codes (`PATH_NOT_FOUND`,
  `PATH_PLAN_TIMEOUT`, `NO_STANDABLE_DESTINATION`, `ARRIVAL_UNVERIFIED`) keep
  their meaning. The plan budget itself is unchanged.
- **Navigation manager.** A `NO_STANDABLE_GOAL` answer is normalised with an
  operator-readable message ("the target is inside terrain or foliage") and no
  longer burns the retry ladder on a coordinate that no plan can make legal.
- **Woodcutting.** When the cells beside a trunk are foliage, the controller
  falls back to the nearest legal stance around the canopy and chops from there
  instead of failing the tree.

### Tests

- New `tests/single-bot-roster.test.js` guards the shipped one-bot runtime end
  to end (runtime, dashboard state, fleet command fan-out, `RealBot` guard).
- New `tests/navigation-goal-stance.test.js` covers the planner fast-fail, the
  manager code mapping and the woodcutting canopy fallback.
- Multi-bot behaviour keeps its existing assertions; those tests now opt into
  the explicit five-bot roster in `tests/support/fleet.js`.

## [6.3.0] — 2026-11-22

**Bug-fix release.** Baseline `6.2.0` (which itself stays on the `6.2.0` entry
below). This release ships the verified-completion hardening rounds: an action
only counts as done when the world agrees. No public contract changes — every
Express route, CLI command, result code, dashboard control and configuration key
behaves exactly as in `6.2.0`.

### Fixed

- Mining counts a dig only when the target block is actually gone. An adapter
  that answers `digBlock({ok:true})` without removing the block now returns
  `DIG_UNVERIFIED`; `mineOre()`, `mineBlocks()`, `branchMine()` and
  `_digStairStep()` no longer increment mined counts, record ore deposits or
  satisfy quotas for a block that is still in the world.
- A cancellation observed during the safe-shaft fallback no longer falls
  through into an internal branch mine. `branchMine()` still clears the stop
  latch for a new operator command, but the internal fallback is guarded by the
  current cancellation state.
- The survival-base phase verifies its vegetation clearing. A failed dig, or one
  that left the plant standing, is reported per cell (`could not clear …`,
  `… is still present after the dig`) instead of collapsing into a blanket "not
  placed" later.
- Farm preparation verifies the vegetation above every plot cell, drops only the
  cells it could not clear, and refuses the plot with a coded error when none
  are clear.
- Site preparation statistics are truthful: `cleared`, `excavated` and
  `levelled` are raised only after the world confirms the removal, and an
  unconfirmed dig counts as a failure.

### Tests

`tests/mining-scan.test.js` (22) and `tests/verified-completion.test.js` (5)
cover the new behaviour; every new regression was confirmed to fail on the
previous build. Full suite: **799/799**.

### Compatibility

No route, command, parameter, result shape, status code or dashboard control
changed. The only new result value is the existing mining error code
`DIG_UNVERIFIED` (an addition inside the established `{ok, code, error}`
convention).

## [6.2.0] — 2026-11-22

**Bug-fix release.** Baseline `6.1.0` (tag `v6.1.0` stays on `9bc9d02`). This
release fixes the remaining mining event-loop starvation tracked as
`BUG-27-10`; it does not change mining policy, targets, safety rules or the
public command/dashboard contracts.

### Added

- Player follow/escort now switches to a real boat when the watched player is
  on water. The bot docks within placement reach, places and verifies a hull on
  an observed water block, boards that exact entity, paddles with
  collision-aware waypoints and steps ashore when the player reaches land.
  Destroyed, beached, missing or unconfirmed boats are reported and fall back
  to walking instead of leaving movement pressed into terrain. `players boat
  [status|on|off] [bot|all]` reports or toggles the capability; the Players page
  shows a Boat follow stat and per-watch phase, and the Fleet detail shows the
  live vehicle. Simulated bots start with two oak boats; with none held the
  watch crafts one from five planks or mills matching logs into planks first.
  Empty hulls are broken and their items recovered on landing, stop or disable.
- Mining scans now use `ExposedScanSession`: bounded work slices, preserved
  scan position across yields, resumable exposed-face checks, bounded top-N
  candidates and truthful `pending` / `completed` / `truncated` / `cancelled` /
  `failed` states. `findOresAsync()` and `caveScanAsync()` are used by the
  mining actions and the `find` command.
- A truncated mining scan now also resumes **across controller calls**, not
  only across yields inside one call. The controller keeps one bounded cursor
  keyed by bot position, connection generation, dimension, radius, minimum Y,
  limit, home and target names, with a 60 s TTL. `mineNearby()` and
  `mineOresDeep()` reuse it; moving the bot, changing the target, completion,
  cancellation and `stop()` invalidate it. A resumed scan gets a fresh per-run
  budget instead of inheriting the exhausted previous budget.
- Every mining scan slice has a hard **64-read** cap in addition to the 2 ms
  clock check. The cap protects against frozen/coarse clocks and fast-read
  pathological cases. `mineBlocks()` (stone/dirt/obsidian/tool bootstrap) uses
  the same cooperative seam as ore scans, so a truncated block scan no longer
  restarts the cube on the next retry.
- Hazard evaluation is cooperative: `checkSafetyAsync()` reads the nine
  neighbours in the same order but yields when the 2 ms slice is exceeded.
  `mineOre()`, `mineBlocks()`, `branchMine()` and the safe staircase await it;
  `checkSafety()` remains for synchronous callers and tests.
- Scan summaries expose `resumed`, `resumeDiscarded`, `runDurationMs` and
  `maxReadsPerSlice` without retaining block objects or history.
- Mining now verifies the block is actually gone after every dig. A
  `digBlock({ok:true})` that leaves the block in the world returns
  `DIG_UNVERIFIED` and does not increment mined counts, record an ore deposit or
  satisfy a quota. The check adds one read per successful dig, not a scan.
- A stop observed during the safe-shaft fallback no longer falls through into
  an internal branch mine. `branchMine()` deliberately clears the stop latch
  when an operator starts a new branch, so `mineBlocks()` now guards the
  internal fallback with the current cancellation state.
- Clearing work now verifies removal instead of trusting the adapter. The
  survival-base phase reports a vegetation dig that failed or left the block
  standing as a per-cell reason (`could not clear …` / `… is still present
  after the dig`) instead of failing later with a blanket "not placed".
  `farming` drops only the plot cells whose vegetation it could not verify and
  refuses the plot when none are clear.
- Site preparation no longer inflates its own statistics: `cleared`,
  `excavated` and `levelled` counts are raised only after the world confirms the
  block is gone, and an unconfirmed dig is counted as a failure. This keeps the
  builder/site report totals truthful for plugin or mock adapters.
- Mining status and the Mining page expose the last scan's state, slice count,
  yields, block reads, maximum slice and truncation/cancellation. The Mining
  page also shows fleet-wide slice/yield/read totals, the worst uninterrupted
  slice and stale-target rejections. The values are bounded summaries, not
  retained block objects.
- A new regression suite (`tests/mining-scan.test.js`) proves slice bounds,
  resumption without restart, cancellation, budget truncation, a deterministic
  heartbeat between slices, five concurrent scans, stale-target rejection and
  connection-generation rejection. Round 77 adds a hard-read-cap test that
  fails on the previous build, monotonic resume progress, controller cursor
  reuse/invalidation and cooperative hazard reads.
- Storage deposits now prove a real transfer: each accepted item must leave the
  bot's inventory and appear in the opened container. `DEPOSIT_UNVERIFIED`
  results never register storage, resume a task or count as deposited items;
  unreachable and unopenable containers have their own codes. See
  `V6_ROUND_74_REPORT.md`.
- Farming keeps a bounded `farm_registry` team fact (id, origin, dimension,
  crop, cells, boundary, workers, state and timestamps) so multiple farms
  survive reconnects and are visible on the Farming page. Planting into
  existing farmland is registered too, and `PAUSED` / `TRAVELLING_TO_FARM` /
  `SELECTING_FARM` states make interruptions explicit.
- `findBlocks()` can return a bounded diagnostic object (indexed vs fallback,
  truncation reason, visited count and duration); the Inventory page reports
  the last nearby-storage scan and the Sleep page reports free beds.
- Sleep tries every real bed in range, skips teammate reservations, revalidates
  a held reservation and places a new bed when all visible beds are busy.
- Live World dashboard rebuilt from real `/api/world` block data, with WebGL2 →
  WebGL1 → 2D fallback, orbit/zoom/pan/presets/overlays/follow, bot/entity/block
  picking, SSE deltas plus a 5 s poll, and cancellable coalesced scans.
  Verified with DOM-free harnesses and a local HTTP harness, not a browser engine.

### Fixed

- `findExposed()`/`findOres()` could perform a large synchronous scan without
  ever returning to the event loop; `findOres()` also defaulted to an
  unbounded scan when no budget was supplied. Mining now uses a cooperative
  scan, and the synchronous compatibility wrappers clamp a zero budget to a
  bounded value. See `V6_ROUND_75_REPORT.md`.
- Mine scans did not revalidate a candidate after a yield. A block that
  disappeared, a reservation that changed, a disconnected bot, a replaced
  connection generation or a dimension change is now rejected before mining or
  moving. `mineOre()` also rechecks after pathfinding, after equipping and
  immediately before the dig; `mineBlocks()` rechecks after its yield and after
  movement.
- `find cave` and mining candidate scans ran their whole volume synchronously
  in a command handler. Both now yield between bounded slices; cave scans abort
  if the connection generation or dimension changes. The read-only `find`
  command preserves its historical complete scan (2 ms slices) and is not
  suppressed by a previous `mine stop`.
- A container that acknowledged a deposit without moving items was reported as
  verified success; the old check was `contents >= before - after`, which is
  true when both sides are unchanged.
- A farmer planting into already-tilled farmland returned `lastPlot:null` and
  created no farm identity even though crops were planted.
- A mid-plant operator stop was overwritten by `IDLE`, and a restored farm
  record could carry no state because state was initialised after restore.
- A free second bed was ignored when the nearest bed was reserved; a stale
  reservation could send a bot to a broken bed.
- Inventory overflow now starts at **four free slots or 90% used**, not at the
  last slot. Nearby storage discovery accepts single/double chests, trapped
  chests, barrels and shulker boxes, skips full or busy candidates, records
  the real container, capacity and every attempt, and uses a time-budgeted
  scanner instead of a private triple loop; the Inventory card reports that
  scan budget. Container leases carry a
  per-acquisition token so a stale connection cannot release a replacement
  lease, and a disconnect sweep hands its leases to waiting bots immediately. Excavation uses the same pressure predicate. See
  `V6_ROUND_73_REPORT.md`.
- Farming has an explicit state (`SCANNING`, `PLANTING`, `MAINTENANCE`,
  `WAITING_FOR_GROWTH`, `IDLE`, `FAILED`) and restores the prepared plot and
  boundary from team memory after a reconnect. The Farming page shows the state,
  anchor, boundary and restored badge; the Team page has a Storage logistics
  card for per-bot pressure and the real container used.
- The deterministic planner can jump a bounded one- or two-block gap when the
  take-off has headroom, the gap is clear and the landing is standable. Parkour
  is reported in route diagnostics and enabled for Mineflayer via
  `NAV_ALLOW_PARKOUR`.
- Farm work now stays on the farm. A surface farmer with a nearby plot no longer
  walks home on an empty or immature harvest, `plantCrops` checks local soil and
  standing crops before any home trip, and a new plot is extended beside the
  existing farm instead of beside `home`. The Farming page shows the remembered
  plot anchor and explains the stay-at-farm policy. See `V6_ROUND_72_REPORT.md`.
- The Inventory page now has an **Overflow storage** card showing the nearby
  double-chest policy, run/drop counts and the last overflow result (nearby or
  home storage, items moved, verification, resume and error). The backend
  exposes a bounded overflow summary on every inventory status row.
- A full bot now checks for a real double chest within eight blocks of its
  work-site position and deposits surplus there before walking home. A missing
  or unusable nearby chest falls back to the existing home double-chest
  creation, and the bot returns to its saved work position afterwards.
- Concurrent container transfers from two bots are now serialised by a
  process-wide lease keyed by block position, with FIFO waiting, a retryable
  `CONTAINER_BUSY` timeout, expiry handoff and release even when `close()`
  throws. This covers deposits, withdrawals, surplus deposits and bed retrieval.
- An operator command no longer runs beside an autonomous step or safety pass
  that ignored cancellation; after the grace window it returns `BOT_BUSY`
  instead of creating two movement owners on one bot.
- Disconnecting a bot now releases its team-combat target lock and flank
  bearing, and releasing the last participant clears the phantom focus target.
- Shared world scans no longer cancel a peer when one waiter detaches; the
  scan is aborted only when the last waiter leaves.
- Live World no longer calls `getBoundingClientRect()` every animation frame.
- Dashboard fallback polling no longer stacks `/api/state` and `/api/logs`
  requests when the backend is slower than the interval.
- Teamwork reconciliation releases an assignment when its claim is no longer
  held, instead of leaving a connected bot permanently busy.
- A disconnect no longer rewrites completed task attribution.
- Tree/bed-style scans visit the near ring before the budget can expire, and the
  6 ms budget now starts after the scan order is built.
- An objective whose tasks are all optional no longer remains `ACTIVE` after its
  last task fails; cancelling the last open task closes it as `CANCELLED` without
  counting a planner failure. The objective board exposes
  `blockedReason`/`failure` so the dashboard can explain the terminal row
  instead of showing a bare `FAILED`.
- Farm plot leases are released after planting (or an aborted preparation)
  instead of blocking teammates for the ten-minute TTL and accumulating across
  repeated `farm all plant` runs.
- Expired animal-feed cooldowns are pruned, so the per-process cooldown map no
  longer grows with every animal ever fed.
- A resolved emergency now releases its rescuer for ordinary work, restores the
  responder's real role, and emits `RESCUE_RELEASED` instead of leaving the team
  permanently one worker short.
- A rescue whose only responder disconnects or dies while the victim is still in
  danger is re-planned with a healthy replacement instead of being stuck on the
  original `dispatchedAt` marker.
- A victim that disconnects during an emergency no longer keeps it ACTIVE
  indefinitely; after the telemetry TTL it resolves as `UNCONFIRMED` and frees
  the rescuer for ordinary work.
- A rejected equal-priority movement request no longer deletes the running
  move's fleet congestion claim, so another bot cannot be sent to its stance.
- A superseded move's cleanup releases only its own fleet claim, not the
  replacement operator/emergency claim.
- A thrown container deposit or withdrawal now closes the window instead of
  leaking inventory listeners and server-side open-container state.
- A disconnected bot publishes role `IDLE` instead of retaining its old
  `MINER`/`RESCUER` role through a reconnect.
- A `FISH` task can no longer bypass the command's cast limit; the fishing
  controller enforces its own 1–3 bound.
- The resource ledger's inactive-reservation trim is no longer off by one, so a
  full active set plus reserve/release churn cannot grow the array without
  bound.
- Fleet relocation now tests the stance it actually chose instead of always
  searching its neighbours, and the fleet claim follows the stance handed to
  the executor. A relocation that is not standable falls back to the requested
  stance with `relocated: false` instead of advertising an unused cell.
- A reconnect that restores both `connected` and `spawned` emits one
  `BOT_CONNECTED`, not two.
- A verified bed spawn anchor is now retained as a `SPAWN` team-memory
  observation instead of being rejected as an unknown type.
- Storage discovery skips registered rows whose block is no longer a container,
  so a broken nearby chest cannot hide a live chest farther away.
- Releasing a disconnected bot's reservations now applies the ledger retention
  cap instead of leaving every released row until unrelated activity trims it.
- Re-claiming a task after its lease expired now renews the lease instead of
  returning `already` with an expiry the next sweep immediately releases.
- A late progress report can no longer rewrite the units or target of a
  completed, failed or cancelled task.
- Expiring a contended lock now removes its wait-table entry, so unique lock
  names cannot accumulate waiter state for the process lifetime.
- Live World rejects a snapshot when the selected bot disconnects, loses its
  position or stops being ready during the yielding terrain scan, instead of
  returning stale terrain as a live frame.
- Team rescue and allocation scoring now receive the coordinator's real
  `currentTaskId`, so an already-busy bot no longer wins an otherwise equal
  rescue race.
- The allocator's repeated-task-type variety penalty now works: the coordinator
  keeps a bounded per-bot history of released/completed task types and exposes
  it to scoring and the dashboard.
- Furnace placement uses the bot's current position when no home is configured,
  instead of discarding the fallback and reporting no free site near home.

### Verification

- Full suite **726/726**; see `V6_ROUND_71_REPORT.md` for the current gates,
  `V6_ROUND_70_REPORT.md` and `V6_ROUND_69_REPORT.md` for earlier rounds.
- No live Paper server and no browser engine were available. Dashboard evidence
  remains local HTTP plus DOM-free module harness.

## [6.1.0] — 2026-11-22

**Bug-fix release. No new gameplay system is introduced.**

### Fixed

- **Excavation stop ownership**: stopping a site now cancels every non-terminal
  region, releases its task lock and spatial region, clears the matching bot
  assignments and clears the active-excavation fact. Previously a stop before
  workers began left all four tasks `ACTIVE` with four locks and four regions.
- **Excavation control scope**: pause, resume and stop now affect only the
  requested excavation instead of every executor in the manager.
- **Excavation task ownership**: a stale, unclaimed, terminal or foreign-owned
  task is refused at the execution boundary before it can dig.
- **Excavation completion evidence**: losing the claim during a long run can no
  longer be reported as a successful completion; the new owner keeps the task.
- **Paused excavation**: a paused worker no longer navigates or carves its
  access staircase before waiting.
- **Verifier failure**: a thrown block read now retries the task and clears the
  stale assignment instead of leaving it `ACTIVE` forever.
- **Movement ownership**: a second independent task can no longer silently
  replace an equal-priority task path. The same owner may refresh follow/escort
  movement, and operator/emergency priorities retain pre-emption.
- **Multiple live excavations**: starting a second site while one is active is
  refused with `EXCAVATION_ACTIVE` instead of overwriting per-bot assignments.
- **Wrong-dimension verification**: a plan records its world and completion
  verification prefers a bot in that dimension; work and verification are refused
  when only a bot in another dimension is attached.
- **Disconnect reassignment scope**: reassignment now targets the excavation being
  repaired instead of whichever site happens to be newest.
- **Incomplete-site restart**: a finished `INCOMPLETE` verification report no
  longer blocks every later start; only live sites refuse a second start.
- **Five-bot documentation truth**: README, `.mc-auth.example.json`, terminal
  banner, package metadata and build identity now agree on the five configured
  usernames and the V6.1 version.

### Verification

- Full suite: **649/649** (see the release notes for the final measured run).
- `npm run validate`: secrets, lint, tests, schematics and 10/10 consistency.
- Command manifest 13/13; command audit 48/49 with zero failures.
- Deploy check 19/19 against a live local simulator.
- Live local HTTP: excavation preview → start → stop changed four `ACTIVE`
  tasks with four locks into four `CANCELLED` tasks with zero locks.

### Known limits

- No live Paper server was reachable; live Minecraft behaviour is unverified.
- No browser engine is installed; browser E2E was not executed.
- Multi-excavation execution remains intentionally refused until the V7.0
  coordinator can assign more than one task per bot.
- `BUG-27-10` (live event-loop blocks under real server load) remains OPEN.

## [6.0.0] — baseline

The existing V6 baseline: five coordinated bots, deterministic no-AI runtime,
construction, excavation, survival, combat, farming, woodcutting, schematics and
the website-first command centre.
