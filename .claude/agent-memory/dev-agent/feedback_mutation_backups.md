---
name: mutation-backup-timing
description: For self-mutation checks, back up the file right before each mutation (or undo with Edit); restoring an older scratchpad copy silently drops edits made after it
metadata:
  type: feedback
---

Self-mutation runs (drop a guard, run the new scenarios, restore) are a standard part of the lead's hand-off. In the claim-guard item (2026-11-20) a scratchpad backup of `devOwnership.js` taken before a later comment fix was copied back after a further mutation, which reverted that fix unnoticed until a grep.

**Why:** a stale backup restore looks like a clean revert, and the committed file would not be the one the suites ran against.

A sed mutation that inserts `// MUTATION n` mid-line comments out the rest of the line (the closing `);`), so the "mutant" is a syntax error, not a behaviour change (profile-busy item, 2026-11-22): put the marker at the end of the line (`s/^\(.*\);$/... \1); \/\/ MUTATION 1/`).

A node mutation runner using `source.replace(from, to)` (multi-instance PR1, 2026-11-27) silently altered the mutants: `$$` in the replacement string becomes `$` (`'$$NOW'` turned into the field path `'$NOW'`) and `$'` inserts the text after the match. One mutant "survived" only because of that. Pass a function: `source.replace(from, () => to)`.

**How to apply:** undo each mutation with an Edit of the exact mutated line (marked `// MUTATION n`), or re-copy the backup right before every mutation. Afterwards `diff` the file against the backup and `grep -c MUTATION`, and make sure the last full suite ran on the final code. See [[worktree-bash-compound-commands]].

What worked well (graceful shutdown PR6, 2026-12-16): a scratchpad node runner with a mutant table `{file, from, to, scenario names, jest file}` that reads the file just before each mutant, checks `from` occurs exactly once, runs only the named scenarios (a generated scratch cucumber config with `name: [...]`) plus the unit file, restores in `finally` and asserts the restore byte-for-byte. 14 mutants in about 25 min in the background; docs could be edited meanwhile, but never a file still on the mutant list.
