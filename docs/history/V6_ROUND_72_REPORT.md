# Chickenbots V6.1 — Round 72 report

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `1f259cb` (Round 71 documentation)
**Fix commit:** `358b7c9` — keep farm work anchored to the farm
**Version:** `6.1.0` unchanged; `v6.1.0` remains at `9bc9d02`
**Scope:** post-release hardening, not a release claim

## Evidence boundary

Unit tests and deterministic simulation were available. No live Paper/Aternos
server was available. The regression tests use the mock world and a deterministic
`MockBot`; they prove the controller no longer issues the home-ward paths on the
covered paths, not that a live pathfinder will always find a route.

## Reported defect

The user reported that **the bots keep leaving the farm**. Three independent
paths sent a surface farmer home:

| # | Sev | Component | Symptom / reproduction | Root cause | Fix | Regression |
|---|-----|-----------|------------------------|------------|-----|------------|
| 72.1 | P2 | `BotActions` surface relocation | A bot at `(80,65,80)` with `home` at `(0,65,0)` receives `FARM_CROP`; the harvest scan finds nothing and `plantCrops` plants nothing. The fallback walks the bot home even though it is standing on the surface farm. | `_relocateForSurfaceWork()` treated any surface position more than 64 blocks horizontally from home as "not back yet" and issued `goTo(home)`. The check did not distinguish a working farm from a bot that needed to return from underground. | Only relocate when the bot is actually below the surface band (`y < home.y - 6`). A surface farmer is already at the surface; an empty or immature harvest is now a stay-in-place outcome. | `tests/farming.test.js` — `an empty surface farm scan does not send the farmer home from a far plot`; fails on `1f259cb` after the bot moves to `home`. |
| 72.2 | P2 | `FarmingController.plantCrops` | A bot on a farm 40 blocks from home calls `plantCrops`; it walks home and prepares a new plot there instead of planting the farmland under its feet. A bot that has moved away from a plot it already prepared also starts a new farm instead of returning. | When `distance(home, bot) > max(8, radius/2)`, `plantCrops` unconditionally walked home before checking for an existing plot. | Bound a 12-block local scan for already-tilled farmland or standing crops first. If either exists, the farm origin is the bot's current position. If not, return to the remembered `lastPlot` and use it. Only a bot with no local plot evidence and no remembered plot falls back to the old home trip. | `tests/farming.test.js` — `a farmer standing on a far plot plants locally instead of walking home` (fails on `1f259cb` because the bot walks home and the far cell stays empty) and `a farmer away from home returns to the remembered plot instead of starting a new farm` (fails because the old code prepares a plot near home). |
| 72.3 | P2 | `FarmingController._flatPlot` | A planted, immature far plot is full. `plantCrops` decides to extend it, but the new plot is tilled beside home and the bot walks back to the base. | `_flatPlot` anchored its candidate rings at `this.home`, not the `origin` passed by `_preparePlot`. The calling code had already chosen the farm origin. | Anchor new-plot candidates at the farm origin (falling back to home only when no origin exists). An extension is now searched and built beside the existing farm. | `tests/farming.test.js` — `a full far plot is extended next to the farm, not next to home`; fails on `1f259cb` because the bot prepares the extension near `home`. |
| 72.4 | P3 | Dashboard Farming page | The page listed crops and harvested plots but did not explain where the bot is anchored or that farm work no longer sends it home. | No page copy or anchor row existed for the new behaviour. | Show the remembered `plot.origin` as the farm anchor and add a **Farm stay policy** callout describing local planting, empty harvests and the underground-only return. | `tests/dashboard-modules.test.js` — `the farming page explains the stay-at-farm policy and shows the plot anchor`; fails on `1f259cb` because neither the copy nor the anchor field exists. |

## Behaviour details

- **Empty harvest is not a reason to leave.** `harvestAll` still returns
  `ok:false` with `idle:true` when no mature crop exists; that contract was not
  changed. The `FARM_CROP` task now leaves the bot at the farm and stays pending.
- **Local evidence wins over distance.** The local scan is bounded to 12 blocks
  and 25 ms, matching the existing farm-scan budget. It runs only when the bot is
  farther than `max(8, radius/2)` from home.
- **Extensions follow the plot.** `_flatPlot` now receives the chosen farm
  origin, so a full immature plot is extended around that plot instead of around
  home.
- **Underground return is preserved.** A bot below `home.y - 6` still returns
  to the surface/home. This report does not change recovery, mining or
  woodcutting relocation.
- **No new dashboard API field.** The page reads the existing `plot.origin`
  published by `FarmingController.status()`; the new anchor row and policy
  callout are derived from that real status rather than a page-local guess.
- **Scope limit.** A bot with seeds, no local farmland and no remembered plot,
  standing on barren ground far from home, still walks home to establish its
  first plot. That is establishment, not abandonment of an existing farm.

## Gates

| Gate | Result |
|------|--------|
| Targeted farming and dashboard tests | **31/31** |
| Pre-fix control (`git archive 1f259cb`, updated tests) | **26/31**, failing 72.1–72.4 (five new assertions) |
| `npm run lint` | PASSED (229 files) |
| `npm test` | **731/731** |
| `npm run validate` | PASSED; tests **731/731**, consistency **11/11**, secrets/lint/schematics PASS |
| `npm run deploy:check` | **13/13** |
| `node scripts/command-audit.js` | **48/49** command/help audit; **0 failures** (1 deliberate `stop` skip) |
| `npm run perf:status` | p50 **2 ms**, p95 **9 ms**, max **9 ms** vs 50 ms target; pass |
| `npm run check:secrets` | PASSED (304 tracked files) |
| `git diff --check` | clean |
| Deterministic dashboard smoke | `/healthz` ok; `/api/state` ok with `no-store`, 5 bots, 5 farming rows and 49 commands; `/api/world` 200; build `6.1.0+358b7c9` |

### Simulation smoke details

`node src/index.js --simulate --host 127.0.0.1 --port 3199 --allow-insecure`
started five simulated bots. `/api/state` returned `Cache-Control: no-store`,
all five farming rows, the real `plot` field (null before a plot is prepared)
and the existing farm statistics. The process was stopped with SIGTERM after
the checks; no server was left running.

## Remaining observations

- No live Paper/Aternos test was possible. A live check should confirm the
  pathfinder is not invoked on an empty/immature farm and that an extension
  lands beside the existing plot.
- `BUG-27-10` (live event-loop blocking) remains OPEN.
- Browser E2E, live two-bot chest/farm acceptance, exclusive combat-target
  leasing and six moderate `minecraft-protocol` advisories remain open.
