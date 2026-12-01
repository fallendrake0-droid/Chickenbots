# V6 Round 73 — slot pressure, real containers, farm state, parkour and dashboard truth

**Branch:** `arena/de11bd2d-chickenbots`
**Starting head:** `86c9b9bb20b9f098b8c30a0f8886fbdf0c620e5b`
**Version:** `6.1.0` unchanged — post-release hardening, not a release claim.
**Evidence boundary:** unit tests and deterministic MockWorld simulation, plus local static/HTTP checks. No live Paper/Aternos server, no real chest, no browser engine and no live parkour jump were available. Nothing in this report is a live-server claim.

## Implemented and unit-tested

| # | Sev | Area | Real symptom | Fix | Regression evidence |
|---|-----|------|--------------|-----|---------------------|
| 73.1 | P2 | Inventory pressure | A bot only offloaded when `free === 0`; one more mined block could leave no slot for the drop and the task stalled. | `InventoryManager.pressure()` measures **slots**, not distinct item names, and trips at **4 free slots or 90% used**. `shouldOffload()` is the shared predicate. The task loop uses it before a resource action and interpolates the real reason into `makeRoomAtHome`. | `tests/inventory-pressure.test.js` — 30/36 used is calm, 32/36 trips with reason `low-free-slots`; a `BotActions.step` offloads at 32/36 and keeps the task claim. |
| 73.2 | P2 | Nearby storage discovery | Discovery only found adjacent **chests**. A barrel, shulker box, trapped chest or single chest next to a full bot was ignored. | `_nearbyContainers()` returns every container name in `CONTAINER_BLOCKS`, with capacity (54 for a real double chest, 27 otherwise), `double` and `distance`; candidates are tried in order and a full/busy one is skipped. `_chestsNear()` now uses the shared time-budgeted `findBlocks` scanner instead of a private triple loop, so a live overflow scan cannot freeze the client ticks. `overflow.strategy` is now `nearby-container` and lists the real container names. | `tests/home-storage.test.js` (nearby strategy) and `tests/inventory-pressure.test.js` — barrel and shulker deposits move real items; a full chest is skipped. |
| 73.3 | P3 | Transfer diagnostics | A failed surplus deposit returned `ok:false` without saying whether the container was full or nothing was accepted; the next candidate looked identical to a bug. | `_depositSurplusAt()` returns `error: 'container is full'` or `'no surplus item was accepted'`; `nearbyAttempts[]` records every candidate with `moved` and `error`. | The same pressure suite asserts `nearbyAttempts` on the **success** path and the error on a rejected container. |
| 73.4 | P2 | Container leases | Release was checked by position and owner name only. A stale `finally` from an earlier connection with the same bot name could release the **new** connection's lease. | Each acquisition gets a per-connection `token`; `release(position, owner, token)` refuses a mismatched token with `LEASE_OWNER_MISMATCH` and leaves the live lease held. `_withContainerLease` and bed retrieval pass the token. | `tests/inventory-storage.test.js` — a stale token is refused and the lease remains until the real token releases it; the existing two-bot serialisation, timeout and throwing-close tests still pass. |
| 73.5 | P2 | Farm state and persistence | The controller had no explicit farming state and re-derived the farm from the live scan after a restart, so the dashboard could not distinguish waiting for growth from planting and a reconnected farmer could found a second plot. | `farmState`/`lastFarmAction` with `_setFarmState()`; `status().state`, `status().activeFarm` (with `restored`, `preparedAt` and boundary) and `status().lastFarmAction`; the prepared plot is written to `farm_plot` and restored in the constructor with a bounded anchor and boundary. `harvestAll`, `plantCrops`, `maintain` and `tick` set `SCANNING`/`PLANTING`/`MAINTENANCE`/`WAITING_FOR_GROWTH`/`IDLE`/`FAILED`. | `tests/farming.test.js` — a plot prepared by one controller is restored by a **far-away** replacement bot from team memory, with `restored:true`, the same origin and a real boundary; all 26 farming tests pass. The dashboard test also asserts the restored badge. |
| 73.6 | P2 | Excavation overflow | Region excavation still waited for `isInventoryFull()`, so it could dig itself into a no-slot state outside the action task loop. | `ExcavationManager.setInventoryCheck()` and `ExcavationExecutor._shouldOffload()` call the shared pressure predicate, with the adapter's `isInventoryFull()` as the compatibility fallback. Runtime wires the check per bot. | `tests/inventory-pressure.test.js` — the executor offloads on pressure while its adapter reports not-full, and still honours the legacy signal when no check is supplied. |
| 73.7 | P2 | Parkour / pathfinding | The deterministic A* had walk, diagonal, step-up, drop and climb only; a one-block gap was a hard wall even with a safe landing. `movementPolicy()` hardcoded `allowParkour:false`. | Bounded cardinal **jump edges** (1–2 empty cells, optional +1 rise): take-off headroom, every gap body cell clear, landing standable and headroom verified; jump counts and costs are reported. Config `NAV_ALLOW_PARKOUR` (default on) feeds `movementPolicy` and Mineflayer movements. | `tests/parkour.test.js` — a one-block gap routes with `terrain.jump === 1`, a two-block sprint gap works, a ceiling blocks the jump, no safe landing yields `no-path`, and `allowJump:false` disables the edge. |
| 73.8 | P3 | Dashboard truth | Inventory copy still promised a nearby **double chest** and the Farming page showed only the old anchor, not the controller state, boundary or restored farm. | Inventory summary exposes `pressure`; the page shows free slots, the 4-slot/90% trigger, all real container names, the actual nearby container and its capacity. The Farming card shows `state`, `activeFarm.origin`, the X/Z boundary and the restore policy. Navigation shows the parkour setting and jump count. | `tests/dashboard-status.test.js`, `tests/dashboard-modules.test.js` (10 dashboard module tests) and `tests/dashboard-build.test.js` all pass. |

## Validation evidence

- `npm test`: **746/746 pass**, 0 failures (previous round 731; 15 new tests).
- `npm run validate`: **PASSED**; consistency **11/11**; 37/37 dashboard navigation pages; 153 source files clean of grounded success placeholders.
- `npm run deploy:check`: **13/13**.
- Command audit: **48/49 executed or help-audited, 0 failures** (`stop` remains intentionally skipped).
- `scripts/bench-status.js --duration 4`: p50 **2 ms**, p95 **5 ms**, max **5 ms**, target 50 ms — local simulation only.
- `node --check` clean on every edited backend module; browser modules checked as ES modules.

## Not verified / open

- No live Paper/Aternos run, no real double chest/barrel/shulker transfer, no live disconnect-reconnect lease test.
- No browser-engine E2E; dashboard evidence is module/static and local HTTP only.
- Parkour is verified in the deterministic planner. The live Mineflayer pathfinder now enables parkour by default, but its server behaviour and anti-cheat acceptance were **not** exercised.
- `BUG-27-10` (reported live event-loop block) remains unreproduced; the simulation numbers above are not live latency.
- Six moderate `minecraft-protocol` advisories remain untriaged.
- Exclusive combat-target leasing and Paper/Aternos acceptance remain open.
