# Chickenbots V6.4 release notes

**Version:** `6.4.0`
**Type:** deployment release (single bot, new server default, navigation goal-stance fix)
**Baseline:** `6.3.0`
**Branch:** `arena/59ad9c3f-chickenbots`

## What changed

This release does three things and nothing else: it ships **one bot** instead of
five, it points the default configuration at the **Aternos server**, and it stops
the planner from spending its whole budget on a destination that has no standable
cell. Mining policy, safety rules, work zones, combat authorisation, command
syntax, result codes and dashboard routes are unchanged.

### One bot

- `BOT_NAMES` in `src/config.js` is the single frozen account `________`.
  `config.team.names` is derived from it, the runtime builds exactly that list,
  and `RealBot` still refuses any name outside the roster.
- The four former accounts are never created, never joined and never mentioned
  by the gates: `deploy:check`, `validate`, the `server-default` self-check, the
  README/credential consistency test and `.mc-auth.example.json` all describe one
  account.
- Fleet behaviour stays testable and deployable. `createRuntime({ botNames })`
  and `new RealBot({ roster })` take an explicit roster; team memory, the player
  directory, teammate refusal, PvP targets, `bot all`/fleet fan-out, task fan-out
  and dashboard bot actions all validate against the configured roster rather
  than a literal five-name list. `tests/support/fleet.js` is the single place the
  suite opts into five bots.

```
roster (fixed):  ________
server:          BGC1-d99X.aternos.me:25565   (MC_VERSION=auto)
```

### Server default

`MC_HOST` defaults to `BGC1-d99X.aternos.me` and `MC_PORT` to `25565`
(`MC_VERSION=auto`). Aternos usually shows the allocated port in its panel; if it
differs, set `MC_PORT` in `.env` — nothing else changes. Offline-mode
authentication is assumed (`MC_AUTH=offline`, `MC_AUTH_PROFILE=none`); set the
profile only if the server runs AuthMe.

### Navigation: a goal with no standable cell

- `PlanSession` answers `goal-not-standable` with code `NO_STANDABLE_GOAL` after
  one bounded stance scan. Before: the search expanded the loaded envelope until
  the shared 700 ms plan budget ran out and reported a timeout for a coordinate
  that was never reachable. Measured on the canopy fixture: 513 ms and 2 080
  expansions before, 2 ms and 0 expansions now. **The 700 ms budget is
  unchanged.**
- Unloaded goal areas still report `DESTINATION_UNLOADED` and keep the staged
  world-loading walk. `PATH_NOT_FOUND`, `PATH_PLAN_TIMEOUT`,
  `NO_STANDABLE_DESTINATION` and `ARRIVAL_UNVERIFIED` keep their meaning.
- `NavigationManager` names the new code with an operator-readable message and
  does not retry a coordinate that no plan can make legal.
- Woodcutting a trunk wrapped in foliage now falls back to the nearest legal
  stance around the canopy instead of failing the tree.

## Verification

- `npm test` — 806 tests, 806 pass.
- `npm run lint` — 238 files clean.
- `npm run validate` — secret check, lint, tests, schematics and consistency pass.
- `npm run deploy:check` — 13/13 (roster gate asserts the single account).
- `npm run commands:audit` — 48/49 commands executed or help-audited, 0 failures.

No live Minecraft server was contacted during this release; the live path
(`npm start` against `BGC1-d99X.aternos.me`) is unverified from this build.
