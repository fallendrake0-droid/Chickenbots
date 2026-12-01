# Chickenbots V6.1 — Round 71 report

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `4a52d43` (Round 70 docs)
**Fix commit:** `8c921d1` — `fix: use a nearby double chest when inventory is full`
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

## Gates

| Gate | Result |
|------|--------|
| Targeted home-storage tests | **8/8** |
| Pre-fix control (`git archive 4a52d43`, updated test) | **7/8**, failing 71.1 |
| `npm run lint` | PASSED (229 files) |
| `npm test` | **724/724** |
| `npm run validate` | PASSED; tests **724/724**, consistency **11/11**, secrets/lint/schematics PASS |
| `npm run deploy:check` | **13/13** |
| `node scripts/command-audit.js` | **48/49** command/help audit; **0 failures** (1 deliberate `stop` skip) |
| `npm run perf:status` | p50 **2 ms**, p95 **3 ms**, max **3 ms** vs 50 ms target; pass |
| `npm run check:secrets` | PASSED (303 tracked files once this round's report was staged) |
| `git diff --check` | clean |
| Deterministic dashboard smoke | `/healthz` ok, 5/5 simulated bots; `/api/state` ok with `no-store`; `/api/world` ok, 81 columns, `no-store`; `/api/commands` 49 commands plus manifest |

### Simulation smoke details

`node src/index.js --simulate --host 127.0.0.1 --port 3199` started five
simulated bots. The running process reported build
`6.1.0+4a52d43.933386634bd8.9d860bcec780` because the overflow change was not
yet committed at the time of the smoke. `/api/state` sampled 235 event-loop
delays: p50 **20.1 ms**, p99 **20.8 ms**, max **24.2 ms**. The dashboard was
stopped with SIGTERM after the checks.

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
- Fix commit: `8c921d1`
- Documentation commit: separate, following the fix
- Tag: `v6.1.0` at `9bc9d02` (unchanged)
- Version: `6.1.0` (unchanged)
