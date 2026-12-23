# Chickenbots V6.1 — bug-fix release

**Version:** `6.1.0`  
**Release date:** 2026-11-22  
**Baseline:** V6.0.0 at `8f8b6df`  
**Product:** five coordinated Minecraft bots, deterministic no-AI runtime,
website-first control centre.

V6.1 is a reliability release. It does not introduce a new gameplay system. It
closes ownership, cleanup, navigation and documentation defects that could make
existing features lie about success or leave the team blocked.

## What was fixed

| ID | Area | User-visible failure | Correction |
|---|---|---|---|
| 60.1 | Excavation stop | Stop left 4 ACTIVE tasks, 4 locks, 4 regions and 4 claims; the fleet stayed blocked | Cancel every non-terminal region and release its ownership |
| 60.2 | Excavation control | Pausing/stopping one site also controlled another site's workers | Scope controls per excavation |
| 60.3 | Task ownership | A stale or foreign-owned task could still dig | Refuse terminal/unclaimed/foreign tasks at execution |
| 60.4 | Completion truth | Lost claim still returned `ok: true` and broadcast success | Re-check ownership; reject the stale completion |
| 60.5 | Paused work | Paused bot navigated and carved before waiting | Wait before setup and before the layer walk |
| 60.6 | Verifier failure | A thrown block read wedged the task ACTIVE | Retry failure and clear the assignment |
| 61.1 | Multiple sites | A second active excavation silently overwrote per-bot assignments | Refuse with `EXCAVATION_ACTIVE` until the first is stopped |
| 61.2 | Movement ownership | A second task at equal priority silently stole an active task path | Block a different owner at task/routine priority; allow own refresh and operator/emergency pre-emption |
| 61.3 | Excavation verification | Verification read the site through the first attached bot, even from another dimension | Record the plan world; prefer a matching source/worker/supervisor; refuse wrong-dimension work and verification |
| 61.4 | Disconnect reassignment | Reassignment re-resolved the newest site rather than the one being repaired | Pass the excavation id explicitly through the repair path |
| 61.5 | Incomplete-site restart | A finished INCOMPLETE report would block every future start | Only live ACTIVE/PAUSED/VERIFYING sites refuse a second start |
| 60.7 | Documentation | README and credential example still described ten bots/ten accounts | Publish the five configured names and the V6.1 version everywhere |

Earlier reliability fixes consolidated in this release include crop ownership
and lease cleanup (`58.1`–`58.8`), objective retry ownership (`59.1`), worn-armour
truth (`59.2`), authoritative join-queue reset (`59.3`), disconnect lease cleanup
(`59.4`), excavation verification (`59.5`) and crafting-table route failure
(`59.6`).

## Verification evidence

| Level | Result |
|---|---|
| Static inspection | Version/metadata audit, diff check, secret scan, no TODO markers, README roster equality |
| Unit/integration | **649/649 tests passed**; 21 excavation regressions, 40 connection-lifecycle tests |
| Deterministic simulation | Five bots, stop/ownership/verifier/paused-work probes |
| Local HTTP/API | Preview → start → stop: 4 ACTIVE/4 locks → 4 CANCELLED/0 locks; deploy check 19/19 |
| Browser interaction | **NOT EXECUTED** — no browser engine in the sandbox |
| Live Minecraft | **NOT VERIFIED** — `EmpiSMP.aternos.me:32990` unreachable |

## Version consistency

The release version is `6.1.0` in:

- `package.json` and the root entries of `package-lock.json`;
- the terminal banner and usage text (`src/index.js`, `src/cli.js`,
  `src/branding.js`);
- README title and current-release line;
- this release note and `CHANGELOG.md`;
- the dashboard `/api/build` document and `X-Chickenbots-Build` header, which
  derive from package metadata at process start.

## Upgrade notes

- No configuration key changed.
- No command was removed or renamed.
- No dependency was added, removed or upgraded for this release.
- `.mc-auth.example.json` now contains only the five active usernames. If an
  operator copied the old example, extra keys are ignored but should be removed
  rather than reused for inactive accounts.
- A second `excavate start` while a site is active now returns
  `EXCAVATION_ACTIVE`; stop the active site first.

## Known limitations

- `BUG-27-10` live event-loop blocking remains OPEN; simulator measurements are
  not a substitute for a live load test.
- Fleet-wide combat-target leasing and container serialisation remain V7.0
  candidates, not V6.1 features.
- Multi-excavation work is deliberately refused until per-bot multi-assignment
  exists.
- No claim is made for browser E2E or live Paper acceptance.

## Release gate

V6.1 is released only after the repository passes:

```bash
npm test
npm run lint
npm run check:secrets
npm run validate
npm run test:manifest
npm run commands:audit
npm run deploy:check
```

and after the tag `v6.1.0` is created on the verified commit.
