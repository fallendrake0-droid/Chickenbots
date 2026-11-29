# Changelog

All notable changes to Chickenbots are recorded here. The version in this file,
`package.json`, the README and the release notes is authoritative for the build
identity exposed by the dashboard and terminal.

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
