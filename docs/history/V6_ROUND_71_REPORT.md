# Chickenbots V6.1 — Round 71 report

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `4a52d43` (Round 70 docs)
**Fix commits:** `8c921d1` — nearby double-chest overflow; `e697330` — Inventory page overflow card
**Version:** `6.1.0` unchanged; `v6.1.0` remains at `9bc9d02`
**Scope:** post-release hardening, not a release claim

## Evidence boundary

Unit tests and deterministic simulation were available. No live Paper/Aternos
server and no real chest were available. The nearby-chest search is cooperative
and can only see chest blocks exposed by the bot's world adapter. A live test is
still required to confirm block adjacency, double-chest formation and reach on
the real server.

## Fixed defect

| # | Sev | Component | Reproduction | Root cause | Fix | Regression |
|---|-----|-----------|--------------|------------|-----|------------|
| 71.1 | P3 | Inventory overflow | A full bot at `(20,65,20)` with a real double chest at `(18/19,65,20)` ignores the nearby pair, walks to `home` at `(0,65,0)` and crafts/places another double chest. The work-site chest is never used. | `makeRoomAtHome()` searched for double chests only around `home`. The resource-task loop calls it while the bot is still at the work site, so it always paid the trip home first. | Before the home path, search a bounded 8-block radius around the bot's current position for an adjacent chest pair. If a verified transfer moves surplus, register it as `warehouse:nearby`, return the bot to the saved work position and report `nearbyChest:true`. If no pair exists or nothing moves, keep the existing home double-chest creation (and single-chest fallback). A nearby chest can now also be used when no home is configured. | `tests/home-storage.test.js` — the new test stores cobblestone/dirt in the nearby pair, keeps tools, places nothing at home, verifies chest contents and returns to the work site. On `4a52d43` it fails because `nearbyChest` is absent. |
| 71.2 | P3 | Dashboard Inventory page | The Inventory page shows stacks, items, food, blocks and the ledger, but not the overflow policy or the last overflow result. A user cannot tell whether a full bot used a nearby double chest, fell back home, moved nothing or failed. | The inventory status had no bounded overflow summary, and the page had no card for it, so the website did not reflect the new backend behaviour. | Add a bounded `overflow` object to `InventoryManager.snapshot()` (strategy, radius, run/drop counts, last result). Add an **Overflow storage** card to the Inventory page showing the policy, storage kind, items moved, verification, resume state and error. | `tests/dashboard-status.test.js` — warmed snapshot exposes the policy for all five bots. `tests/dashboard-modules.test.js` — the Inventory page renders the card and last-result fields. Both fail on `4a52d43`. |

## Behaviour details

- The nearby search is bounded to `NEARBY_STORAGE_RADIUS = 8` blocks and the
  existing ±3 block vertical band.
- Only a real transfer with `moved > 0` and verified contents is accepted.
  A full, empty or unreachable nearby chest falls through to the home path
  instead of losing the overflow trip.
- The nearby storage is recorded in the resource ledger with id prefix
  `warehouse:nearby` and label `nearby overflow`; it also becomes the manager's
  current `homeStorage` reference, so later material withdrawals can use it.
- The bot resumes at its saved work site after the deposit, preserving the
  existing task assignment behaviour.
- Container opens still use the process-wide `ContainerLease` added in Round 70.
- The Inventory page's **Overflow storage** card reads the bounded summary from
  `/api/state`; it does not serialise live item maps or window contents on each
  poll. It shows `NEARBY`, `HOME` or `FALLBACK`, the last moved/verified counts,
  whether the bot resumed, and the error when the trip failed.

## Gates

| Gate | Result |
|------|--------|
| Targeted overflow/dashboard tests | **25/25** |
| Pre-fix control (`git archive 4a52d43`, updated tests) | **22/25**, failing 71.1 and 71.2 |
| `npm run lint` | PASSED (229 files) |
| `npm test` | **726/726** |
| `npm run validate` | PASSED; tests **726/726**, consistency **11/11**, secrets/lint/schematics PASS |
| `npm run deploy:check` | **13/13** |
| `node scripts/command-audit.js` | **48/49** command/help audit; **0 failures** (1 deliberate `stop` skip) |
| `npm run perf:status` | p50 **2 ms**, p95 **8 ms**, max **8 ms** vs 50 ms target; pass |
| `npm run check:secrets` | PASSED (303 tracked files) |
| `git diff --check` | clean |
| Deterministic dashboard smoke | `/healthz` ok, 5/5 simulated bots; `/api/state` ok with `no-store`; `/api/world` ok, 81 columns, `no-store`; `/api/commands` 49 commands plus manifest |

### Simulation smoke details

`node src/index.js --simulate --host 127.0.0.1 --port 3199` started five
simulated bots. The running process reported build
`6.1.0+dfa0fb3.39b1fea32a67.074713c29803` because the overflow and website
changes were not yet committed at the time of the smoke. `/api/state` returned
five inventory rows, each with `overflow.strategy: nearby-double-chest` and
`overflow.nearbyRadius: 8`, and sampled 151 event-loop delays: p50 **20.2 ms**,
p99 **20.5 ms**, max **26.5 ms**. The served `gameplay.js` contains the
**Overflow storage** card and `nearbyRadius`; `/inventory` serves the SPA shell.
The dashboard was stopped with SIGTERM after the checks.

## Website update

The Inventory page (`#/inventory`) now has an **Overflow storage** card next to
the inventory grid. It states the nearby-double-chest policy, shows the real
8-block radius from the backend, and reports the last overflow run: nearby vs
home storage, moved items, verification, resume state and any error. The card
is driven by `InventoryManager.snapshot().overflow`; the backend deliberately
omits live item maps from that summary. A warmed `/api/state` snapshot exposes
the same policy for every bot, and the frontend data-contract test fails if the
card or fields disappear.

## Remaining open work

- `BUG-27-10`: live event-loop blocking remains open; simulation does not
  reproduce the reported live blocks.
- Live two-bot chest acceptance: verify the nearby pair really forms a double
  chest, both halves are reachable, and the transfer survives server latency.
- Browser end-to-end acceptance and real-server (Paper/Aternos) acceptance
  remain unperformed.
- Exclusive combat-target leasing remains a design question, not a confirmed
  defect.
- Six moderate `minecraft-protocol` advisories remain untriaged.

## Repository state

- Branch: `arena/de11bd2d-chickenbots`
- Starting head: `4a52d43`
- Fix commits: `8c921d1`, `e697330`
- Documentation commit: separate, following the fix
- Tag: `v6.1.0` at `9bc9d02` (unchanged)
- Version: `6.1.0` (unchanged)
