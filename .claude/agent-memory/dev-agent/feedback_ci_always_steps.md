---
name: ci-always-step-prerequisites
description: CI steps with if: always() must not depend on earlier steps that only run on success; summaries must not say "passed" for failures outside counted tests
metadata:
  type: feedback
---

QA's review of spec 13 (2026-12-23, QA-CI13-1/2) found two bugs of the same kind in my CI work. First, an `if: always()` upload/summary relied on a clean-up step that had no `if:` and came after the installs. A failed install or a cancelled run skipped the clean-up, and the always() steps shipped the tracked sample reports. Second, the summary said "all passed" while the job was red: a Jest file that never ran, a Playwright global-setup error, or a Cucumber BeforeAll failure (JSON `[]`).

**Why:** always() steps run in exactly the states where the steps before them did not run, so whatever they read must be prepared by steps that also always run.

**How to apply:** for every always() step, check each step before it that it depends on: move it right after checkout and/or give it `if: always()`. For any result verdict, treat errors outside the counted tests and failed steps as failures, not as "passed". QA's checks for both are in `qa/backend-tests/unit/ciArtifactsReview.test.js`. See [[qa-reports-tracked-artifacts]].
