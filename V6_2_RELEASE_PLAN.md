# V6.2 release plan — decision record

**Status:** executed — V6.2.0 bug-fix identity applied in Round 75
**Recorded:** 2026-11-22 (Round 63)
**Branch:** `arena/de11bd2d-chickenbots`

> Historical decision record. The branch identity is now `6.2.0` for the
> BUG-27-10 event-loop bug-fix release; the original tag `v6.1.0` is unchanged.

## Current identity and tag state

- At the time of this record, `package.json`, API build identity, terminal
  banner, README and `CHANGELOG.md` agreed on `6.1.0`. They now agree on
  `6.2.0`; this record is retained as history.
- Tag `v6.1.0` points at `9bc9d02`, the V6.1 release commit.
- Post-release rounds after `v6.1.0` are **post-release work** and are
  intentionally untagged. No displayed version claims otherwise.

## Decision

1. **Do not retag or move `v6.1.0`.** It is an immutable release tag.
2. Keep the branch at build identity `6.1.0` while V6.2 is being accumulated.
   Post-6.1 fixes are listed under `[Unreleased]` in `CHANGELOG.md`; that section
   does not claim a release.
3. Cut **V6.2.0** as a bug-fix-only release after this hardening batch is
   audited. V6.2 must not introduce gameplay systems, new dashboard pages or
   architecture changes; those belong to V7.0 and `V7_FEATURE_BACKLOG.md`.
   Parity cards on existing pages for post-6.1 status data are part of the
   bug-fix batch, provided the page has a data-contract test.
4. The release commit is the only commit tagged `v6.2.0`. Verify with
   `git tag --points-at HEAD` before and after pushing.

## Candidate V6.2 contents

- Round 62: shared world-scan cancellation, Live World frame layout, fallback
  polling, assignment reconciliation, disconnect attribution, near-ring scan
  order and scan-budget start (7 fixes).
- Round 63: objective terminal-state invariant, farming plot/animal lease
  cleanup, stale rescue release and rescue responder reassignment
  (`63.1`–`63.5`).
- Round 64: emergency expiry for disconnected victims and fleet-claim ownership
  when a movement request loses arbitration (`64.1`–`64.2`).
- Round 65: fleet-claim release identity, container-window cleanup on thrown
  transfers, disconnected-role publication and a fishing task cast bound
  (`65.1`–`65.4`).
- Round 66: bounded reservation retention, fleet-relocation goal/claim
  agreement and single reconnect announcement (`66.1`–`66.3`).
- Round 67: persisted spawn observations, live-container storage discovery and
  retention on owner release (`67.1`–`67.3`).
- Round 68: lease renewal on re-claim, terminal progress protection and lock
  waiter cleanup (`68.1`–`68.3`).
- Round 69: mid-scan Live World disconnect reporting, real `currentTaskId` for
  rescue/allocation scoring, bounded task-type variety history and furnace
  placement from the bot position (`69.1`–`69.4`).
- Round 70: process-wide container-transfer leases, `BOT_BUSY` instead of
  overlapping an uncancellable step, and combat target/focus cleanup on
  disconnect (`70.1`–`70.3`).
- Round 71: full bots use a real nearby work-site double chest before walking
  home, with the home overflow path retained as fallback (`71.1`).
- Round 72: surface farmers stay anchored to the existing plot; empty/immature
  harvests, local planting and plot extensions no longer trigger a home trip,
  and the Farming page shows the plot anchor and stay policy (`72.1`–`72.4`).
- Round 75: bounded cooperative mining scans; Mining page aggregates fleet
  slice/yield/read health and stale-target rejections (`75.1`–`75.6`).
- Round 76 (operator-requested): boat-following player watch. A bounded
  `navigation/boat.js` phase module, additive adapter primitives, the
  `players boat` command and Players/Fleet status parity (`76.1`–`76.5`). This
  is a capability inside the existing player-watch contract, not a new page.
- Any further V6.x bug fixes accepted before the release gate.
- Live World dashboard work already committed after `v6.1.0` must be described
  honestly in the release notes; it is dashboard integration work, not live
  gameplay verification.

## Release checklist

1. Confirm the branch is `arena/de11bd2d-chickenbots` and the tree is clean.
2. Re-read the diff and confirm every change is a bug fix or documentation.
3. For every user-visible backend/API change, update the corresponding
   website page and add a render/data-contract test. The website is part of the
   delivered system, not an optional follow-up.
4. Run `npm run validate` (expect all tests, consistency, secrets, lint,
   schematics).
5. Run `npm run deploy:check`; confirm every check passes.
6. Run `node scripts/command-audit.js`; confirm zero failures.
7. Bump the version in `package.json`, `package-lock.json`, README, terminal
   banner/build identity, `CHANGELOG.md` and a new `V6_2_RELEASE_NOTES.md`.
8. Add the release date and the measured gate results to the changelog.
9. Run the full gate again on the release commit.
10. Commit the release metadata separately from the bug fixes.
11. Create tag `v6.2.0` on that release commit, push the branch and the tag, and
    verify `git tag --points-at HEAD` equals `v6.2.0`.
12. Report honestly if a push, tag or release could not be completed.

## Not in scope

- V7.0 gameplay systems, new website sections, new coordination modes and
  architecture changes.
- Moving or deleting the existing `v6.1.0` tag.
- Claiming live Paper or browser acceptance from MockBot/MockWorld, unit tests,
  local HTTP or DOM-free harnesses.
