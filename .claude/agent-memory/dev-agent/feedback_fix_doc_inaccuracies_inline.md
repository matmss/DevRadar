---
name: fix-doc-inaccuracies-inline
description: In docs PRs, inaccuracies found in CLAUDE.md/README/architecture or code comments get fixed in the same PR, not parked as follow-ups
metadata:
  type: feedback
---

When a docs-only PR turns up stale or wrong text elsewhere (CLAUDE.md, README.md,
dev/docs/00-architecture.md, a `.js` comment), the decision on PR4 (2026-12-15) was to fix it in
that PR (comment-only `.js` edits allowed) and record the scope change in the spec's
corrections section, rather than listing it as out of scope.

**Why:** the user preferred one accurate set of docs over a follow-up list; QA review of PR4
confirmed the findings and the user widened AC-16 to include them.

**How to apply:** still report such findings first if the task says "links only", but propose
fixing them in the same PR; keep code changes out (comments only) and say so in the PR body.
