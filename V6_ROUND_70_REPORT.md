# Chickenbots V6.1 — Round 70 report

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `52ec6f5` (Round 69 docs)
**Fix commit:** `10b07dd` — `fix: serialise container transfers and release combat targets`
**Version:** `6.1.0` unchanged; `v6.1.0` remains at `9bc9d02`
**Scope:** post-release hardening, not a release claim

## Evidence boundary

Unit tests, failure injection, deterministic simulation and local HTTP checks
were available. No live Paper/Aternos server, no real chest/container and no
real browser engine were available. Nothing in this report is live-server or
browser acceptance. The container lease is cooperative and process-local; it
cannot stop a separate process or a player from opening the same chest.

## Fixed defects

| # | Sev | Component | Reproduction | Root cause | Fix | Regression |
|---|-----|-----------|--------------|------------|-----|------------|
| 70.1 | P2 | Inventory / container transfers | Two `InventoryManager`s for the same chest both pass `openContainer`; failure injection records two active windows (`2 !== 1`). A transfer that throws and a `close()` that also throws must not pin the chest until the lease TTL. | Deposits, withdrawals, surplus deposits and bed retrieval had no cross-manager serialisation. The bed path also ran its `finally` contents unconditionally, even if `openContainer` had failed. | New process-wide `ContainerLease` keyed by floored block position: FIFO waiters, 15 s acquire timeout, 30 s holder TTL, expiry handoff, and retryable `CONTAINER_BUSY` / explicit `INVALID_CONTAINER`. `deposit()`, `withdraw()`, `_depositSurplusAt()` and `ensureBedFromStorage()` acquire before opening. Release always runs in `finally`, with a nested `finally` around a failed `close()`. | `tests/inventory-storage.test.js` — two managers never overlap (`active.max === 1`), both windows close and no lease remains; a waiter times out with `CONTAINER_BUSY` instead of opening; a throwing `close()` still releases the lease. The concurrency test fails on `52ec6f5` with `active.max === 2`. |
| 70.2 | P2 | Operator command scheduling | A never-settling autonomous step or safety pass ignores cancellation. After the 3 s grace timer the operator command executes anyway; pre-fix test observes the command ran (`true !== false`). | `runExclusive()` raced the cancel-settle promise against a grace timer that always completed, then never checked which won. | Race against a boolean grace result. If the old work is still pending, return `BOT_BUSY` before calling the command. The grace is configurable (`commandCancelGraceMs`, default 3000 ms) for deterministic tests; the lock is still released and the next FIFO waiter woken. | `tests/runtime-safety.test.js` — a stuck `botSteps` promise leaves `ran === false`, returns `BOT_BUSY`, and releases the lock. |
| 70.3 | P3 | Team combat target bookkeeping | A disconnected bot remains listed in `combatTeam.locks`; when the last participant is released, `combatTeam.focus` still advertises a target nobody is engaging. | `_releaseBotLeases()` released resource and bed leases but not the combat coordinator. `releaseBot()` deleted empty lock rows but left `focus` / `focusSince`. | Call `combatTeam.releaseBot(name)` from the shared disconnect/state-sync-failure helper; clear `focus` and `focusSince` when the last lock row is removed. | `tests/combat.test.js` — releasing the last participant clears the focus. `tests/runtime-safety.test.js` — disconnect releases `combat:________` with resources and bed. Both fail on `52ec6f5`. |

## Additional audit work

### Container lease design

The lease is keyed by `floor(x),floor(y),floor(z)` so two coordinates that name
the same block row cannot open separate leases. Reentrancy is allowed only for
the same owner. Waiters are FIFO and bounded at 32; a holder TTL hands the chest
to the oldest live waiter if a process dies or a transfer hangs. `status()`
sweeps expired entries and reports `held` plus counters. The TTL timer is
`unref()`'d; waiter timers are not, because the caller is awaiting that promise
and Node must not exit before it resolves. This was a real test failure during
development: `unref()`'ing the waiter timer produced
`cancelledByParent` / "Promise resolution is still pending".

### BUG-27-10 (live event-loop blocking)

A 31 s deterministic simulation collected 1517 event-loop delay samples:
p99 **24.4 ms**, max **90.1 ms**, mean 20.4 ms. A second, shorter run after the
dashboard was serving requests reported p99 **23.4 ms**, max **26.5 ms** and a
0.3 ms state snapshot. The reported live 1.16 s / 1.43 s block was **not
reproduced** in simulation, so no speculative blocking fix was made. This item
remains open and still requires a live server trace.

### Combat focus policy

The coordinator deliberately shares one focus target (focus fire); that is not
a defect and was not changed. This round only fixed stale participant and focus
bookkeeping after disconnect/release. Per-target exclusive reservations with
TTL/handover remain a V6.2 design candidate, not a verified V6.1 bug.

## Gates

| Gate | Result |
|------|--------|
| Targeted inventory/runtime/combat tests | **62/62** |
| Pre-fix control (`git archive 52ec6f5`, updated tests, new lease module present) | **58/62**, failing exactly the container concurrency, stuck-command and two combat-cleanup tests |
| `npm run lint` | PASSED (229 files) |
| `npm test` | **723/723** |
| `npm run validate` | PASSED; tests **723/723**, consistency **11/11**, secrets/lint/schematics PASS |
| `npm run deploy:check` | **13/13** |
| `node scripts/command-audit.js` | **48/49** command/help audit; **0 failures** (1 deliberate `stop` skip) |
| `npm run perf:status` | p50 **2 ms**, p95 **5 ms**, max **5 ms** vs 50 ms target; pass |
| `npm run check:secrets` | PASSED (302 tracked files once the new lease module was staged) |
| `git diff --check` | clean |
| Deterministic dashboard smoke | `/healthz` ok; `/api/state` ok with 5/5 bots and `Cache-Control: no-store, max-age=0`; `/api/world` ok, mode `surface`, 81 columns, `no-store`; `/api/commands` 49 commands plus manifest |

### Simulation smoke details

`node src/index.js --simulate --host 127.0.0.1 --port 3199` started five
simulated bots. The running process reported build
`6.1.0+52ec6f5.933386634bd8.94d9b7257cc1` because the new source changes were
not yet committed; the package identity stayed `6.1.0`. `/api/state` exposed
`eventLoop` samples and the combat team with `focus:null` and no locks while
idle. The dashboard was stopped with SIGTERM after the checks.

## Remaining open work

- **BUG-27-10:** live event-loop blocking remains open; simulation did not
  reproduce the reported 1.16 s / 1.43 s blocks.
- Exclusive combat-target leasing (as opposed to the current deliberate shared
  focus) is still a design candidate, not a confirmed defect.
- Browser end-to-end acceptance and real-server (Paper/Aternos) acceptance
  remain unperformed.
- A live two-bot chest conflict was not available; the lease is verified by
  injected adapters and deterministic scheduling only.
- Six moderate `minecraft-protocol` advisories remain untriaged.

## Repository state

- Branch: `arena/de11bd2d-chickenbots`
- Starting head: `52ec6f5`
- Fix commit: `10b07dd`
- Documentation commit: separate, following this report
- Tag: `v6.1.0` at `9bc9d02` (unchanged)
- Version: `6.1.0` (unchanged)
