# V7 Live World — build and hardening report

**Status:** complete for the simulator-backed dashboard scope below. The work is
on `arena/de11bd2d-chickenbots`, on top of the 6.1.0 bug-fix release. No V7
release version has been claimed.

**Evidence tiers used in this report**

- **M1 — unit/contract:** Node tests against the real snapshot producer,
  geometry builders and HTTP route, without a browser engine.
- **H1 — local HTTP harness:** the running dashboard at
  `http://127.0.0.1:4180`, serving the simulator world.
- **D1 — DOM-free browser harness:** browser ES modules loaded into a data-URL
  ESM graph with a fake canvas/context; exercises page rendering, the 2D
  fallback, picking and follow release, not layout or GPU drawing.
- **Not used:** a real browser engine, screenshots, a live Paper server or a
  network round trip to Minecraft.

## A. Scope and outcome

The Live World page is now a real-data 3D terrain view with a 2D fallback, not a
decorative heightmap. The page:

- reads `/api/world`, which returns only blocks observed in loaded chunks;
- draws both surface heightfields and voxel/cave windows;
- supports orbit, zoom, pan, presets, fit/centre, fullscreen and follow;
- selects bots, entities and picked blocks, with an inspector for each;
- exposes overlay toggles for names, mobs, health, tasks, chunk borders and
  grid;
- keeps reading telemetry while hidden requests and stale generations are
  discarded.

## B. Real block data path (M1, H1)

`src/dashboard/worldView.js` produces the snapshot from the selected bot's
loaded prismarine chunk data. Surface mode emits one column per loaded X/Z
column; voxel mode emits only exposed blocks with a six-bit face mask. A
missing chunk is reported, never painted as air; an unknown block is not
turned into a surface. Palette entries carry the block name and colour.

Live H1 sample (simulator, bot `________`):

```text
GET /api/world?bot=________&mode=voxel&radius=6&height=12
200, source=simulation, mode=voxel, blocks=418, exposed faces=583, chunks=2
```

The earlier surface smoke returned 625 columns, 6 228 block lookups and
4 chunks at radius 12/height 24. `/api/world` also returns `columns`, `blocks`,
`palette`, `chunks[]`, `coverage`, `scan{durationMs,blockLookups,yields,faces,truncated}`,
dimension bounds, fleet/entity state and independent `revision`,
`fleetRevision`, `terrainRevision` and `worldRevision`.

M1 covers radius/height clamping, empty/unloaded chunks, null blocks, exposed
faces only, block-read budgets, entity classification, dimension bounds,
revision invalidation, pre-aborted requests, concurrent scan coalescing, the
HTTP error codes and the SSE world delta.

## C. Renderer and shared geometry (M1, D1)

- `viewer3d.js` now imports CPU geometry from `viewerGeometry.js`. The duplicated
  inline vertex/terrain code was deleted; a module test fails if it returns.
- `buildTerrainGeometry` groups vertices by Minecraft chunk, keeps absolute Y,
  and draws a side skirt only down to the neighbouring column top (or `baseY`)
  so loaded terrain has no invented walls and no holes at chunk joins.
- `buildEntityGeometry` emits bot bodies, the selected-bot marker and one body
  per observed entity.
- Renderer path is WebGL2 → WebGL1 → 2D. The WebGL context handlers are named
  and disposed; a lost context falls back without throwing.
- The 2D fallback paints every real surface column and the real voxel blocks,
  labels the bot and entity dots, and does not fabricate terrain. It cannot
  project blocks, so terrain picking is explicitly unavailable there.
- The compass needle follows the reported camera yaw
  (`--world-compass-rotation`), rather than a fixed orientation.

D1 verifies the fallback: no WebGL contexts are supplied, `createWorldViewer`
returns `mode === 'fallback'`, all real snapshot columns are painted, the bot
is labelled, a click reports a bot selection and a drag reports follow release.

## D. Interaction and overlays (D1, M1)

- Pointer drag orbits, Shift-drag/middle-drag pans, wheel/pinch zooms.
- Clicking picks bots first (30 px), then entities (24 px), then terrain
  (22 px). A pick is only made from snapshot entries.
- `pickTerrain` reports the block name, world position, local position and
  visible-face count (voxel) or the heightfield column. The page inspector says
  the value came from the current snapshot and discards a picked block when
  `terrainRevision` changes or the observation generation is replaced.
- Follow is ownership-aware: any manual orbit, pan or ≥5 px drag releases it
  and calls `onFollowChange(false)`, so the page button cannot keep claiming
  follow. The button reflects the renderer's state with `aria-pressed`.
- Overlay defaults are names/mobs/health/chunk-borders on, tasks/grid off;
  changes persist. Pick lists are populated even when their overlay is hidden.
- Inspector rows come from the backend only. Missing bot telemetry is shown as
  unavailable rather than guessed.

## E. Server behaviour (M1, H1)

- `/api/world` is async, `Cache-Control: no-store`, aborts on request close,
  coalesces concurrent identical scans and has an explicit per-IP rate limit
  (`WORLD_RATE_LIMITED`).
- Error codes include `NO_BOT`, `BOT_NOT_FOUND`, `BOT_OFFLINE`,
  `BOT_NOT_READY`, `NO_POSITION`, `BAD_MODE`, `WORLD_BUSY`, `ABORTED` and
  `WORLD_VIEW_FAILED`.
- `/api/events` emits `state` and a bounded `world` delta every 2 s; state and
  world failures are isolated. The page treats the delta as a hint and keeps a
  5 s fallback poll, a 1.6 s SSE minimum interval and abortable generations.
- The browser asset test confirms no `localhost`/`127.0.0.1` calls from client
  code; the client uses relative URLs.

## F. Performance soak (H1)

`scripts/bench-world-view.js` ran a sequential 600 s soak against the live
dashboard, rotating surface radius 20/32 and voxel radius 20. It deliberately
does not overlap requests, matching the page's polling path.

```text
requests=119  ok=119  failures=0  statuses={200:119}
latencyMs     p50=53.0  p95=100.0  p99=126.1  max=149.6
scanMs        p50=49.0  p95=95.0   p99=119.0  max=145.0
truncated=0   cached=0   clientEventLoopMaxMs=38.1
clientHeapMb  start=4.9  end=5.8  max=5.8
```

The dashboard process (`src/index.js --simulate --port 4180`) was the same
process before and after the soak: RSS ~157 MB before, 163 084 kB after, 11
threads. `clientHeapMb` is the Node harness's heap, **not** a browser heap
measurement.

## G. Verification gates (final working tree)

| Gate | Result |
| --- | --- |
| `npm test` | **688/688 pass** (baseline 675; +13 net) |
| `npm run test:world` | **44/44 pass** (`world-view`, `world-view-fuzz`, `dashboard-math`, `world-page`) |
| `npm run lint` | **PASS — 226 files** |
| `npm run validate` | **PASS** (tests, lint, schematics, consistency 11/11) |
| `npm run deploy:check` | **13/13 pass** |
| `npm run check:secrets` | **PASS — 289 tracked files** |
| Static assets over HTTP | `viewer3d.js` 39 001 B, `viewerGeometry.js` 7 002 B, `pages/world.js` 52 091 B, all 200 |

World test coverage includes the real surface/voxel data path, chunk grouping,
negative coordinates, face-mask geometry, camera math, presets and frustum,
the HTTP error codes, the SSE delta, rate limiting, malformed input fuzzing,
DOM-free page rendering, the 2D fallback, click selection and follow release.
Round 62 added two concurrency regressions: cancelling one coalesced request
must not abort its peer, and cancelling every waiter must release the scan slot.

## H. Known limits and non-claims

- No browser engine or screenshot verification was performed. D1 proves module
  linking and JavaScript behaviour with stubs, not visual layout or GPU output.
- No live Paper server was contacted. All measurements are simulator mode and
  cannot be presented as live-server performance.
- The soak is a single-client polling workload; it does not prove behaviour
  under many simultaneous operators, world edits or 4+ concurrent scans
  (`WORLD_BUSY` is covered by contract tests, not a stress run).
- `BUG-27-10` (live event-loop blocking), the combat target lease and other V7
  backlog items remain open and are not claimed by this report.
- Block picking is a snapshot operation. If the server's terrain revision
  changes, the page intentionally drops the picked block rather than showing a
  stale block.
