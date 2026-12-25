---
name: source-text-checks
description: Some QA/DEV unit tests read other files' source by path (e.g. QA-E2E-5 reads the Detox emulator helpers); moving code between files breaks them or makes them pass vacuously
metadata:
  type: project
---

`qa/mobile-tests/unit/e2eLaunchBuildReview.test.js` (QA-E2E-5) greps the Detox steps' source for the emulator settings they change and restore; `dev/tests/mobile/config.test.js` reads android/ios native files the same way. In spec 14 PR 1 (2026-12-24) the emulator helpers moved from `e2e/map-search.steps.js` to `e2e/support/app.js`: one QA-E2E-5 check failed, and the other kept passing because it found no changes to check (vacuous). The fix was to point both reads at `e2e/support/app.js`, assertions unchanged.

**Why:** a source-text check whose target file no longer holds the code can stay green while checking nothing.

**How to apply:** before moving code between files, grep `qa/*/unit`, `dev/tests` and the feature steps for the old file name. After the move, check that each such test still finds what it looks for (run its regexes on the new file), not only that it passes. Say so in the report, since it touches a QA-owned test. See [[mobile-jest-navigation]].
