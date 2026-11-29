# Chickenbots V7.0 feature backlog

**Status:** F1–F7 are planning only. The Live World dashboard view is
implemented on the working branch and documented in
`V7_LIVE_WORLD_REPORT.md`; it is not a V6.1 claim and is not released. V6.1 is a
bug-fix release; this backlog remains the input to V7.0 after the V6.1 release
gate passes.

The backlog is deliberately separate from `BUG_LEDGER.md`. A bug fix must have a
root cause and regression test. A feature below needs a design, explicit
website/API/terminal surfaces, teamwork rules, failure modes and performance
budget before coding starts.

## F1 — Fleet-wide combat target lease

**Purpose:** prevent two bots from spending damage on the same target without
coordination, and make focus fire auditable.

**Current state:** `TeamCombatCoordinator.plan()` assigns roles and a focus target
and writes per-focus `locks`; there is no damage-credit lease or duplicate-hit
suppression across the attack calls of two bots.

**Behaviour:**

- claim `target:<entityId>` with bot name, role, token and expiry before an attack;
- one primary attacker per target, with explicit flanker/ranged exceptions;
- release on target death, despawn, range loss, disconnect, mode change or TTL;
- expose claim owner, remaining TTL and duplicate hits in `/api/state` and the
  Combat page;
- never block threat response because a stale claim exists.

**Dependencies:** `src/combat/team.js`, `src/actions/combat.js`,
`src/runtime.js`, resource/task-board style TTL semantics.

**Testing:** two bots target one zombie; primary attacks, secondary holds or
switches; death releases; disconnect releases; stale TTL recovers; duplicate-hit
counter is zero in deterministic simulation.

**Performance/security:** O(bots) per tick, no polling loop, no PvP expansion,
explicit authorisation remains mandatory.

## F2 — Per-bot multi-task assignments and multi-excavation execution

**Purpose:** allow a site to remain open while a second site is prepared, and
give a bot a queue of independent tasks with explicit priorities.

**Current state:** the team coordinator has one assignment slot per bot; V6.1
intentionally refuses a second active excavation with `EXCAVATION_ACTIVE`.

**Behaviour:**

- assignment table keyed by `(bot, task)` with priority, lease and pause state;
- objective pause/resume independent of other objectives;
- excavation manager can hold more than one active site;
- stop one site without touching another;
- dashboard shows every assignment and its owner;
- one bot never runs two movement owners at once.

**Dependencies:** `TeamCoordinator`, `TaskBoard`, `ExcavationManager`,
`MotionArbiter`, objective lifecycle.

**Testing:** two sites, disjoint workers, overlapping worker request, stop one,
pause one, disconnect one worker, restart runtime and reconstruct assignments.

**Performance:** bounded assignment table, no O(n²) scan per tick.

## F3 — Container and warehouse serialisation

**Purpose:** stop two bots opening the same chest/shulker and duplicating or
losing items during deposit/withdraw.

**Current state:** resources and crops have leases; container access is not a
first-class fleet lease.

**Behaviour:**

- claim `container:<x,y,z>` while a bot has a window open;
- queue or defer a second bot with `CONTAINER_BUSY`;
- re-verify contents after acquiring the window;
- release on window close, throw, disconnect and TTL;
- surface queue length and owner in Storage.

**Dependencies:** inventory, construction storage, task board.

**Testing:** simultaneous deposit/withdraw, throw during transfer, disconnect,
stale window, full chest.

## F4 — Vertical and cave navigation acceptance

**Purpose:** turn cave/vertical route support into an explicitly verified
capability rather than an incidental pathfinder behaviour.

**Current state:** the navigation planner supports bounded routes and recovery;
caves, water/lava, doors, ladders and ceiling clearance still need a live server
acceptance matrix.

**Behaviour:**

- deterministic route fixtures for cave mouth, narrow passage, ladder, water,
  lava edge, door, one-block step and ceiling trap;
- bounded replans and cancellation on each;
- explicit failure codes instead of silent stuck states;
- live acceptance script that records block-by-block progress.

**Dependencies:** pathfinder, `src/navigation/*`, simulation world fixtures.

**Testing:** fixture suite plus a real server run; live evidence labelled
separately.

## F5 — Live acceptance and browser E2E harness

**Purpose:** close the evidence gaps that V6.1 can only label as NOT EXECUTED.

**Behaviour:**

- scripted Paper/vanilla server acceptance run for join, dig, place, sleep,
  farm, build stage and excavation stop;
- browser test that loads every dashboard page, presses each control and checks
  the API response;
- evidence artifact stored outside Git (large logs/screenshots);
- release notes consume the artifact rather than hand-written claims.

**Dependencies:** CI runner with Java and a browser; explicit server credentials
provided by an operator, never committed.

## F6 — Threat intelligence and authorised arena scenarios

**Purpose:** richer player-threat response without weakening the explicit PvP
authorisation boundary.

**Behaviour:**

- per-player threat history from observed actions only;
- configurable guard radius and escalation policy;
- arena scenarios with pre-declared consent;
- audit log for every PvP decision.

**Security:** disabled by default, no anti-cheat bypass, no unsolicited PvP.

## F7 — Performance evidence for live load

**Purpose:** close `BUG-27-10` with measurements from a real server, not a
simulator.

**Behaviour:**

- tick-loop budget and long-task detector in production;
- chunk-query cache metrics;
- overload shedding with visible degradation state;
- compare simulator and live p50/p95/max latency.

**Dependencies:** runtime event loop instrumentation, live acceptance harness.

## Release order

1. Finish and verify V6.1 (current).
2. V6.2/V6.3 bug-fix releases as the ledger requires.
3. Design review for F1–F3.
4. Implement F1 (combat lease) and F2 (multi-assignment) behind tests.
5. Only then V7.0 feature release.
