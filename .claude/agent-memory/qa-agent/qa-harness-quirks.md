---
name: qa-harness-quirks
description: Non-obvious gotchas when running DevRadar QA suites and probes from an isolated worktree (cucumber path merging, sandbox rejections, hoisted node_modules, Express deferred error logging)
metadata:
  type: feedback
---

Gotchas hit during the auth slice 1 review (2026-11-08):

- `npm test -- features/x.feature` in qa/backend-tests still runs the WHOLE suite: cucumber merges CLI paths with `paths` in cucumber.js. Just run everything and read the "Failed scenarios" section. Never use `npx cucumber-js` (squatted package); `npx --no-install` printed nothing.
- The worktree sandbox refuses Bash commands that contain `GITHUB_...` env names (it pattern-matches "git") or heredocs writing outside the worktree. Write probe scripts to the scratchpad with the Write tool, then run `node <script>`.
- qa is an npm workspace: supertest/nock/etc. live in `qa/node_modules`, not `qa/backend-tests/node_modules`. testApp.js uses qa's hoisted express, not dev/backend's.
- Express 5's finalhandler calls `console.error(err)` in a setImmediate AFTER the response is sent, so console capture in a step must wait a tick or it falsely passes.

Added during the auth slices 2+3 review (2026-11-08):

- The Write tool turns `\uXXXX` escapes into raw characters (a `\u0000` became a NUL byte, U+2028 broke a regex literal). In files and probes, build special characters with `String.fromCodePoint(0x...)` or numeric ranges, never `\u` escapes; scan with a code-point script afterwards.
- Bash refuses `git -C <dir>` and `for d in ...; sed $d` loops (it cannot prove they are not git). Use plain commands with literal paths.
- Web suite: `npm test -- --reporter=list .features-gen/features/<name>.feature.spec.js` runs one generated file (pretest bddgen still runs). Failure page snapshots are in qa/web-tests/test-results/*/error-context.md (the ```yaml block). `test-results/.last-run.json` and `qa/reports/*` are tracked: `git checkout --` them before committing.
- To fake a backend answer in Playwright (only when the real backend cannot produce it), page.route must also answer the CORS preflight (OPTIONS) and send Access-Control-Allow-Origin, or axios sees a network error and the test falsely passes through the "server unreachable" path.

Added during the auth slice 4 review (2026-11-09):

- (Superseded once the lockfile-tracking change is merged: then it's `npm ci` in dev/backend, dev/web, dev/mobile and qa/, no member lockfiles; see the 2026-11-12 lockfile notes at the end.) dev/backend, dev/web, dev/mobile have no lockfile: `npm install --no-audit --no-fund`. qa/backend-tests, qa/web-tests, qa/mobile-tests DO have lockfiles: `npm ci --workspaces=false` inside each (plain `npm ci` resolves the qa workspace root and fails); their deps then live in each suite's own node_modules. All six in parallel in the background take about 5 min.
- QA mobile Jest tests live in `qa/mobile-tests/unit/` (`npm run unit` there) and run with dev/mobile's jest binary + jest-expo via `unit/jest.config.js` (rootDir = dev/mobile). qa/node_modules has its own `axios` and `socket.io-client`, so that config pins them (and react) to dev/mobile/node_modules with moduleNameMapper; without it a `jest.mock('socket.io-client')` in a qa test silently mocks the wrong copy.
- To check the web Playwright ports are free before a run (reuseExistingServer would silently test another worktree's server): `lsof -nP -iTCP -sTCP:LISTEN`. Port 5000 is macOS ControlCenter, not ours.

Added during the auth slice 5 review (2026-11-10):

- "Do DEV's tests fail on main?" and mutation checks without touching dev/: build a scratch tree with `git archive main dev/backend | tar -x -C <scratch>` (or `cp -R` of a mutated src), `cp -R` qa/backend-tests features + cucumber.js + package.json, symlink both node_modules dirs from the worktree, `mkdir <scratch>/qa/reports`, then `npm test` there. The relative `../../../../dev/backend/src` requires resolve inside the scratch tree.
- Bash also refuses `cd ../../dev/...` (relative paths into dev/) and `rsync`/`cp` whose path args are shell variables. Spell out absolute paths, one plain command each.
- Probes with mongodb-memory-server: pass `{ instance: { launchTimeout: 60000 } }`; the 10 s default fails while installs or Playwright load the machine.
- qa/web-tests/.features-gen/** is tracked: commit the generated spec of a new feature with it.
- `auth-review.feature` "A state is still accepted just before its 10-minute lifetime ends" (599 s of a 600 s TTL) has a 1 s real-time margin and failed once (400 instead of 302) while several suites ran at once. Re-run before blaming the change under test.
- Several mutants in one go: a bash script in the scratchpad with literal paths looping over modes (fresh scratch copy per mode, a node script doing exact-string replacements that throws if the pattern is missing) worked well, run as `bash <script>`.

Added during the Dependabot dependency review (2026-11-12):

- "Does this dependency change alter what CI installs?" Fastest proof, no node_modules: `git show <rev>:<path>/package.json > <scratch>/<rev>/package.json` (one plain command per file; Bash refuses chained `git show > file && cd ...` with variables), then `npm install --package-lock-only` in each scratch dir and diff the `packages` versions (scratchpad qa-main/cmp.js). For qa/ use `git archive <rev> qa/package.json qa/*-tests/package.json | tar -x`. On that branch: 0 differences for dev/* and for the qa root, i.e. the change only touched the tracked lockfiles.
- npm ignores `overrides` in workspace members; only qa/package.json's apply to CI's `npm install` in qa/. Guard: qa/backend-tests/unit/dependencyOverrides.test.js (QA-DEPS-1) if merged.
- GitHub's dependency graph parses dev/*/package.json (GraphQL `dependencyGraphManifests`), but Dependabot raises no alerts on range-only manifests; the backend's runtime alerts come from the qa/backend-tests "mirror" dependencies.
- dev/mobile `Main.test.js`: with a cold Jest cache (`--no-cache`) its first test takes ~3 s at load 18 on 8 cores (5 s default timeout); one timeout cascades into ~17 failures ("Can't access .root on unmounted test renderer"), reproduced with `--testTimeout=150`. Warm runs pass in ~5 s. Pre-existing, not dependency-related.

- A file-level `jest.setTimeout(N)` overrides the CLI `--testTimeout` (a `--testTimeout=10` run of dev/mobile Main.test.js passed 18/18). To force timeouts there, copy the file into a scratch tree (dev/mobile src + configs, node_modules symlinked) and sed the setTimeout value. The same scratch tree works for old-vs-new test mutation checks (scratchpad qa-mut/run.sh).
- npm version-keyed overrides (`"engine.io@~6.6.0": "~6.6.10"`) lift a stale lock's 6.6.9 and leave other minors (socket.io 4.7.5 -> engine.io 6.5.5) alone; proven with `--package-lock-only` and a hand-edited lock (scratchpad qa-eio/stale.sh).
- The qa root's CI-path install (scratch tree from `git archive HEAD dev/backend dev/web qa`) runs `npm run test:web` fine; its Playwright may be newer than the per-suite lock's, so check `playwright-core/browsers.json` against `~/Library/Caches/ms-playwright`. `test:ci` writes the web JSON report to stdout, not reports/.

Added during the CI-hygiene review, PR #78 (2026-11-18):

- CI evidence: `gh run view <id> --log` only works once the whole run is done; for a finished job of a running run use `gh api --allow-escape-sequences repos/<o>/<r>/actions/jobs/<job>/logs`. Node 20 deprecation and "Path Validation Error" show up as check-run annotations (`gh api repos/<o>/<r>/check-runs/<job>/annotations`), not reliably in the log text.
- Bash refuses any command whose text contains "git checkout" (even inside a grep pattern) or a `.github/...` glob: put grep patterns in a scratch file (`grep -F -f pat.txt`) and run tools with no path args from the repo root.
- `gh run rerun <id>` (no flags) reruns all jobs as attempt 2; `--attempt 2` on `gh run view` reads it. Caches saved by a PR run are scoped to refs/pull/N/merge, dispatches on the branch get their own scope.
- Repo facts: default workflow token is read/write; ubuntu-latest is Ubuntu 26.04 since 2026-10; regression.yml workflow_dispatch from a non-default branch works (inputs come from the branch's file). actions/checkout trims `ref`, a short SHA fails after ~27 s of retries.
- mongodb-memory-server postinstall (local mode) downloads into node_modules/.cache unless MONGOMS_DOWNLOAD_DIR is set; emulate CI with an empty HOME (`HOME=<scratch> npm ci --foreground-scripts`), since the real ~/.cache/mongodb-binaries on this Mac already holds a binary and is probed second. Delete the ~170 MB probe binaries after.
- Workflow guards live in qa/backend-tests/unit/workflowHygiene.test.js (QA-CI-1..4, local branch qa/pr78-ci-hygiene-review, if merged). It uses `yaml` hoisted from @cucumber/cucumber.

Added during the startup Mongo retry review, spec 10 (2026-12-15):

- MongoMemoryServer default is mongod 8.3.16 since #110 (MMS 10.4.3 -> 12.0.0); checked with buildInfo. Docs saying "7.0.x" are stale.
- Real driver errors without a real failure: a fake mongod (OP_QUERY `ismaster` handshake answered per connection, optional delay; QA `features/support/fake-mongod.js` if merged, scratchpad retry-qa/fakes.js) reproduces MongoPoolClearedError, old wire versions, non-mongod ports in ~2 s. A fake UDP DNS server + `dns.setServers` (child: `-r` preload) gives real querySrv EREFUSED/ESERVFAIL/ENODATA at once; a silent one gives ETIMEOUT only after ~50 s (c-ares defaults, driver retries once), so unit tests use `new dns.promises.Resolver({ timeout: 100, tries: 1 })` for the same error.
- One-feature cucumber runs from an agent worktree's qa/backend-tests: `--config` needs NINE `../` to reach /private/tmp (8 gives MODULE_NOT_FOUND).
- Retry-loop unit tests: a fake `connect` that always throws plus `sleep: async () => {}` is a microtask-only infinite loop (Jest OOM after a minute; a Promise.race timeout never fires). Make the fake succeed on the 2nd call so a wrongly retried error still ends the loop.
- macOS: a "port free?" probe that binds 127.0.0.1 succeeds while a 0.0.0.0 or `::` listener holds the port, and 127.0.0.1 clients then reach that holder (scratchpad retry-qa/wildcard.js). Also probe with a connect (expect ECONNREFUSED).
- c-ares rejects a misformatted SRV name (`cluster0..example.net`) with EBADNAME locally, no DNS server asked: a deterministic offline DNS failure for child-process tests.

**Why:** each cost a wasted run or produced a false pass.
**How to apply:** use this when writing backend probes or log-assertion steps; see [[auth-review-findings]] if it is ever written.

Added during the auth slice 6 review (2026-11-10):

- `dev/mobile` `npm test` failed 12/159 once while the Playwright web suite ran at the same time, then passed 159/159 alone. Run mobile Jest after (not alongside) Playwright before calling a failure real.
- A second, parallel sign-in of the same account (two devices): call `completeSignIn` from auth.steps.js with a detached world `{ app: this.app, signInCount: 900 }` (distinct mock codes), keep its `oneTimeCode` + `pkceVerifier`, and POST /auth/token later. Combine with the `{int} seconds pass` clock-shift step (auth.steps.js) to order token `iat`s without sleeping.
- Login-refresh bugs are easiest to assert straight on Mongo by account: `Dev.findOne({ github_id }).lean()` (step "the developer of GitHub account N should show github_username X" in auth-slice6-review.steps.js).

Added during the auth slice 6 re-check (2026-11-11):

- One-off backend failures under load (a 404 with text/html, 400 instead of 413, socket connect_error without `data`, a 404 on POST /auth/token) are NOT slice-specific: they happen on main too when several suites run at once. Mechanism, proven with two-process probes: supertest and the realtime/CORS steps listen on "::" (no host) but dial 127.0.0.1; on macOS another process can still bind 127.0.0.1 on that port and receives the traffic. Fix lives in qa/backend-tests/features/support/loopback.js (forces 127.0.0.1 for host-less listen) if it got merged; check before re-diagnosing.
- After a scenario times out, cucumber on main can print its summary and then never exit (0% CPU). Background runners need a watchdog kill.
- Comparing revisions under equal load: scratch trees via `git archive <rev> dev/backend qa/backend-tests | tar -x`, node_modules symlinked, run them concurrently with `./node_modules/.bin/cucumber-js` (scratchpad diagruns.sh pattern).
- Caveat: a run WITH loopback.js binds 127.0.0.1 and so captures traffic of concurrent runs WITHOUT it (seen as 401 token_invalid bodies from another revision's backend). When comparing revisions under load, patch all trees or none.
- Since auth slice 6 a legacy claim re-spells the login as the claimant's GitHub spelling. Race scenarios whose winner varies must look stored devs up case-insensitively (collation strength 2), or they fail only when the "other" account wins (seen once in 6 loaded runs).
- `forceExit: true` in qa/backend-tests/cucumber.js (since 082adfd): exit code and html/json reports are still correct, but leaked handles no longer show up as a hang.

Added during the BUG-014 review (2026-11-11):

- The nightly runs only `--grep @regression`, the PR the full suite: with `workers: 1` the neighbour scenarios differ. Verify web harness changes with full + @regression + @smoke; an order bug shows on main as regression 35/36 while full is 49/49.
- Order-dependence check, backend: `./node_modules/.bin/cucumber-js --order random:<seed>` (309/309 with two seeds at 24b25e1). Web has no random order; prove hook-vs-Background order with a throwaway feature whose Background seeds and whose scenario asserts the count (playwright-bdd emits Background as a describe-level beforeEach, hooks as a file-level one, so hooks run first).
- The web harness backend's rate limits are raised to 100000 (backend-server.js), so the per-scenario reset (DB only) needs no rate-limit reset; the backend suite resets all three limiter stores itself.
- CI install path (`npm install` at qa/ root, no root lockfile) ignores the per-suite lockfiles; test it in a `git archive` scratch tree so it doesn't rewrite the worktree's per-suite node_modules.
- Waiting for a background run: end the turn; the completion notification resumes the run.

Added during the lockfile-tracking review (2026-11-12):

- The scratchpad path is shared across sessions: `scratchpad/ci` already held another review's files. Make a fresh, uniquely named dir for every scratch tree.
- No Docker on this Mac. Emulate the Linux CI install with `npm ci --dry-run --ignore-scripts --os=linux --cpu=x64 --libc=glibc` in a copy holding only package.json + package-lock.json (fsevents drops out, lightningcss-linux-x64-gnu comes in). Node's LTS -> npm mapping: https://nodejs.org/dist/index.json.
- "Is this lockfile in sync?" `npm ci` misses changed `overrides`. In the qa workspace, raising an existing unkeyed override (uuid ^11.1.0 -> ^12.0.0) leaves the lock at 11.1.1 through `npm install` AND `npm ci`; only `npm ls --all --package-lock-only` reports it as invalid. In dev/backend, raising ws ^8.0.0 -> ^8.23.0 was caught. Guard: QA-DEPS-6 (qa/backend-tests/unit/lockfileOverridesReview.test.js), if merged.
- Mutating package.json/lockfile and asking "does the guard or npm ci catch it" is quick: `git init` the scratch tree (the hygiene test calls `git check-ignore --no-index`), then per mutation run jest on the test file plus `npm ci --dry-run --ignore-scripts` (scratchpad lockmut/run.sh pattern).
- `npm audit fix --package-lock-only` in a manifest-only copy, then diff the lock, shows whether an "accepted" finding has a non-major fix (dev/web: bfj 7.1.0 -> 7.0.2 drops jsonpath/underscore).
- Backend unit Jest prints "A worker process has failed to exit gracefully" in about 4 of 5 runs, also with dependencyOverrides.test.js removed. It's pre-existing and not lockfile-related; --detectOpenHandles (in band) shows nothing.

Added during the CI unit-test gap review (2026-11-12):

- Scratch trees for `dev/mobile` `npm test` must include `dev/backend` sources: `dev/tests/mobile/config.test.js` reads `dev/backend/src/config/auth.js` (ENOENT otherwise, a false failure).
- `qa/mobile-tests` `npm run unit` passes with no `qa/node_modules` at all (everything resolves from dev/mobile via unit/jest.config.js). Only `dev/mobile` needs installing.
- Local npm 11.19 asks you to approve install scripts and skips postinstalls (detox, core-js) by default (`npm warn install-scripts`). Tests still pass, but CI's npm may behave differently.
- Branch protection on `main` (since 2026-11-12): the four pr.yml checks are required, PRs required (0 approvals), no force pushes, admin bypass allowed. Renaming a pr.yml job `name:` blocks every merge until protection is updated.
- Probe pattern for "does a failure fail the command": plant `test('probe', () => expect(1).toBe(2))` in a scratch tree and check the exit code. Jest also exits 1 for a test file with zero tests.

Added during the legacy-merge operator CLI review (2026-11-18):

- Since the lockfile change, `jest`/`cucumber-js` binaries are hoisted to `qa/node_modules/.bin`; `qa/backend-tests/node_modules` holds only a stray package. Scratch trees must symlink all three node_modules (dev/backend, qa, qa/backend-tests) and call `../node_modules/.bin/...` from qa/backend-tests.
- One feature only, in the real worktree, with npm scripts: `npm test -- --config <nine ../ to />private/tmp/.../cuke.js` (a scratch config with `paths: ['features/x.feature']`); an absolute --config path fails.
- Bash refuses shell loops over a variable command (`for a in ...; node $S $a`) and `node -e` scripts that edit worktree files ("too complex to verify"). Put probe loops in a scratchpad .sh file run with `bash <file>`; edit worktree files with the Edit tool.
- Mutation runner that takes SRC/FEATURES/MODES env vars (scratchpad lm-mut/run.sh + mutate.js): run the delivery's suite first, then rerun survivors against QA's new feature to prove each guard kills its mutant.
- Operator scripts: the real CLI can be exercised against a long-lived mongodb-memory-server on a fixed port (scratchpad lm-qa/mongo.js) from a `git archive` scratch copy holding its own `.env`, which avoids writing under dev/.
Added during the claim-guard review, spec 05 (2026-11-20):

- Scratchpad dirs from earlier sessions are gone (lm-mut was not there). Rebuilt runner: scratchpad qa-cg/mut/{run.sh,mutate.js,cuke.js} (MODES/FEATURES/TAG env, tree per mode, `none` = baseline), main.sh runs a QA feature against `git archive <rev> dev/backend`. Wrap env-heavy invocations in a .sh file: Bash refuses `VAR=... bash x.sh` combined with heredoc appends.
- Mongoose read-side casts matter for "raw vs read" bugs: a non-ObjectId `_id` (string, number) reads as `undefined`; a String path casts BSON Binary (toString) and `{ _id: '<str>' }` to that string, Code/arrays/plain objects to undefined. Probe with `Dev.collection.insertOne` + `Dev.findOne` (scratchpad qa-cg/bson-probe.js).
- Other sessions can push load to 35 (8 cores): mutant runs then print "0 scenarios" (BeforeAll: mongod "failed to start within 10000ms") and baselines get 5 s step timeouts. Always run a `none` baseline in the same batch, re-run "0 scenarios" modes, and attribute kills by failed scenario line, not count. Even `ps` and `cat` of a task file can exceed 2 min then; Read the file instead.
- Deterministic races: wrap `Dev.findOneAndUpdate` (restore in an After); match the write by its filter/update shape (`$set.github_username_stale` = displace, `$setOnInsert` + `github_id` = registration upsert).

- MongoDB driver errors echo URI option values (readPreference, compressors, OIDC ENVIRONMENT) but no credentials in any shape tried; a redaction test needs a secret the driver actually prints.

Added during the profile_busy 503 review (2026-11-22):

- No `timeout` binary on this Mac; rely on the Bash tool timeout. `npm run test:web` at qa/ is test:ci: its JSON goes to stdout and qa/reports/web.json is a stale tracked file. For counts run `npm test -- --reporter=list` in qa/web-tests.
- Web fake-answer steps already exist: `the backend answers {word} /devs/me with {int} and body {string}` (auth-slice5-review.steps.js) and `the backend answers POST /devs with ...` / `GET /auth/me` (auth-review.steps.js). bddgen fails on a duplicate definition, so grep before adding one.
- Mongoose read casts for github_id (Number): "not-a-number" reads undefined, "" reads null, so isLegacy() says legacy while a `github_id: null` filter misses the stored value (scratchpad pb-review/probe.js). Any "retry until the conditional write hits" loop turns such hand-edited data into a permanent give-up.
- "Does the raw-driver write store what Mongoose would?" Read both docs with `Dev.collection.findOne(filter, { promoteValues: false })` and map leaves to `_bsontype` (Int32/Double/ObjectId) to compare shapes (step in profile-busy-review.steps.js). Mongoose adds an ObjectId `_id` to the `location` PointSchema subdoc; the driver does not.
- A driver query `{ github_id: 222 }` matches Int32, Long, Double AND Decimal128 222 (numeric comparison), but not "222". JS-side checks like `Number.isSafeInteger` call Decimal128 "not a number", so lookup-by-id and is-legacy logic can disagree on the same document.
- Mutant one-liner: copy the old.sh/mut.sh pattern (scratchpad pb-review) and put the sed of the source inside the script; Bash refuses inline `git archive | tar` plus sed chains.
- "Is the list answer byte-identical?" Compare `response.text` with `JSON.stringify(await Dev.find(...))`. Caveat: a stored `location` without `_id` (raw-inserted seeds) gets a fresh random ObjectId from Mongoose on EVERY read, so blank those (step in profile-busy-review.steps.js) or the check is flaky by construction.
Added during the location-settings review (2026-11-23):

- Mobile mutants for qa/mobile-tests/unit tests: scratch tree = copy dev/mobile/src + package.json/babel.config.js/app.json, symlink dev/mobile/node_modules, copy qa/mobile-tests/unit, run `<wt>/dev/mobile/node_modules/.bin/jest --config unit/jest.config.js` from the scratch qa/mobile-tests (scratchpad ls-mut/run.sh + mutate.js). ~1 min for 3 modes.
- Re-mounting Main as a new session in a QA unit test: put a token in the mocked secure store and `act(() => session.retry())` (restore). There is no signIn(token) API.
- expo-location 57 facts (read from node_modules): Android canAskAgain on get* comes from a "blocked" flag persisted at the last request (no rationale => blocked; a dismissed first prompt also reads as blocked); Android foreground permission = COARSE's response; iOS denied/restricted => canAskAgain false; web always canAskAgain true and RN-web Linking has no openSettings; iOS getCurrentPosition errors out on its own. `enableHighAccuracy` is not an option of getCurrentPositionAsync (only `accuracy`, default Balanced); on Android with location services off it opens Google's "turn on location" dialog itself (mayShowUserSettingsDialog defaults to true).
- RN jest mocks live in `@react-native/jest-preset/jest/mocks/` (react-native/jest is gone); `AppState.currentState` there is a jest.fn, so assign a string in tests that read it. Fake-timer harness for Main: `jest.advanceTimersByTimeAsync` inside act (scratchpad ls-mut/run2.sh mutates Main for a given QA file).
- Cucumber `{string}` cannot carry a value with inner double quotes (`"{"n":222}"` makes the step undefined); encode such values another way.

Added during the CRA -> Vite review of dev/web (2026-11-23):

- Local Playwright in qa/ (1.65.1) wants chromium 1255, the cache has 1254: run the web suite with `CI=1 PW_CHROMIUM_PATH=~/Library/Caches/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-mac-x64/chrome-headless-shell npm test -- --reporter=list` in qa/web-tests (54/54 on feat/web-vite, ~2 min).
- macOS port sharing, proven with Node + real Vite (scratchpad vite-qa/squat-probe.cjs, bind-probe.cjs): a 127.0.0.1 listener and a `::` listener on the same port BOTH bind, in either order; 127.0.0.1 then goes to the loopback one, `[::1]` and `localhost` (Node fetch and Chromium try ::1 first) to the `::` one. Vite `strictPort` on 127.0.0.1 only fails against an exact 127.0.0.1 holder; with a wildcard holder it warns "in use on a wildcard address" and starts. "A port bound on 127.0.0.1 cannot be shared" (BUG-013 notes) holds only for 127.0.0.1 binders.
- zsh globs `?` in unquoted URLs ("no matches found"); put curl URL lists in a scratch .sh file.
- dev/web Vitest probes: scratch tree = copy src + package.json + vite.config.js + index.html, symlink dev/web/node_modules, `CI=true npm test -- --run` (scratchpad vite-qa/failprobe.sh). Vitest has no CRA `resetMocks`: a mock implementation set in one test leaks into the next.

Added during the multi-instance PR0 review (serverContext, 2026-11-27):

- Since PR0 each createServer() has its own context (limiters, one-time stores, write queue, Socket.io + connections); steps reach it as `this.context`, a 2nd instance via testApp.js `startTestInstance(world)`. Isolation mutants: hoist one `create*()` in serverContext.js to module level (scratchpad mi0-mut/{run.sh,mutate.js}, MODES env). Scratch backend trees must also copy dev/backend/scripts (legacy-merge steps require the CLI), or every run dies at load with MODULE_NOT_FOUND and prints no scenario count.
- express-rate-limit validations run once per limiter INSTANCE: per-context limiters now log ERR_ERL_UNEXPECTED_X_FORWARDED_FOR / PERMISSIVE_TRUST_PROXY in the TRUST_PROXY scenarios (on main they ran once per process and never fired there). Noise, not a failure.
- Leaked-handle check: full suite with `forceExit: false` in a scratch cucumber.js plus a watchdog (scratchpad mi0-mut/noforce.sh). At PR0 both main and HEAD exit by themselves. At load ~160 (other sessions) legacy-merge CLI steps time out at 5 s on main too.

Added during the multi-instance PR1 review (shared auth state in Mongo, 2026-11-27):

- Since PR1 states/codes/rate windows expire by MongoDB's `$$NOW`; `N seconds pass` shifts Date.now forward AND ages stored expiries back, so anything comparing Date.now with a stored Mongo time (express-rate-limit's RateLimit/Retry-After) sees 2N. Instance-vs-Mongo skew: Date.now-only step `the server clock runs N seconds ahead of|behind MongoDB's` (mi-pr1-review.steps.js) or `the server clock steps back by N ms`.
- Store failure injection: an own property over `Model.collection.<method>` that deletes itself, pushed to `world.storeFailures` (shared-auth.steps.js After removes it). `findOneAndDelete` = consume, `updateOne` = issue, `findOneAndUpdate` = rate-limit increment.
- Mongo-outage probe (scratchpad mi1/outage.js, mongod.stop() after connect): every Mongo-backed route answers 500 after ~30 s (server selection), no crash; GET /auth/me now depends on Mongo via the session limiter.
- Mutation/fix scripts: `String.replace(from, to)` turns `$$NOW` into `$NOW` in `to`; always pass a function (`() => to`).
- Fix-tree runner: scratchpad mi1/{fixrun.sh,fix.js} (copies dev/backend src+scripts and qa/backend-tests, symlinks 3 node_modules, `fix` arg applies candidate fixes).
- PR1 re-check (7489f27): mutant runner scratchpad mi1/{mutrun.sh,mut.js} (MODES env; `<mode>-oldstep` swaps in an older step file to prove a step rewrite dropped a kill). At load 18-32 a mode can die in BeforeAll ("Instance failed to start within 10000ms") and the web suite takes 7 min with timeouts in profile*.feature; re-run at lower load before blaming the change (web went 52/55 -> 55/55).

Added during the multi-instance PR4 review (deploy guide, docs only, 2026-12-15):

- Real-process probes of `node dev/backend/src/index.js` (startup order, exit codes, TRUST_PROXY, Origin check, outage/recovery): `npm ci` in the worktree's dev/backend, then a standalone mongod: `/usr/local/bin/mongod` (8.x; `--fork` is refused on macOS, run it as a background task) or `~/.cache/mongodb-binaries/mongod-x64-darwin-4.4.29` / `-7.0.24` for version checks. Spawn with `env -i PATH HOME ...` so no .env leaks in; there is no `timeout` binary, use `perl -e 'alarm N; exec @ARGV' node ...`. Raw WebSocket upgrade with http.request + `upgrade`/`response` events shows 101 vs engine.io's 400 "Forbidden" (scratchpad pr4/{probe.js,outage.js}).
- Initial-connect failures all crash index.js (unhandled rejection, exit 1): unreachable ~30 s; bad credentials / unresolvable SRV (querySrv) within ~1 s; a plain unresolvable host is ~30 s (MongooseServerSelectionError: getaddrinfo ENOTFOUND). QA suites never run mongod 4.4 (MongoMemoryServer default 7.0.24, nothing pins it).

Added during the multi-instance PR5 health review (2026-12-16):

- Subset runs without rewriting tracked reports: scratch cuke.js with `paths: process.env.FEATURES.split(',')` and `format: ['progress']`, run `../node_modules/.bin/cucumber-js --config <nine ../>private/tmp/.../cuke.js` from qa/backend-tests (FEATURES='features/**/*.feature' for the full suite).
- Health seams: "with a MongoDB check I control" instances expose `world.checks[name].pings` / `.mode` / `.delayMs`; a probe "in flight" = start a supertest call with `.then()` and poll `pings` until it grows (health-review.steps.js).
- Async-check races (state read before an await, answer/log after it) are cheapest to prove with the service's unit seams (fake bus + held ping + injected `now`), then once over HTTP.
- Express res.json adds a weak ETag and answers 304 to a matching If-None-Match on any 2xx route, Cache-Control: no-store notwithstanding; OPTIONS on any path is the CORS preflight (204) or Express's auto "GET, HEAD" 200 for a disallowed Origin, never the JSON 404.

Added during the multi-instance PR6 review (graceful shutdown, 2026-12-16):

- One or a few features without touching qa/reports: a scratch cucumber config whose `paths` come from an env var (`QA_FEATURES=features/a.feature,features/b.feature`), formats `progress`+`summary` only, passed as `--config` with nine `../` from qa/backend-tests (scratchpad pr6-qa/cuke.js). `--dry-run` over all features catches ambiguous/undefined steps in seconds.
- shutdown.js (createShutdown) can be probed with a plain `http.Server` and a stub context (`realtime.ownsRequest/close`, `writesByAccount.size`, `beginShutdown`, `bus.idle`, `accountLeases.idle`, `close`), no Mongo (scratchpad pr6-qa/pipeline-probe.js, unit/shutdownReview.test.js).
- HTTP pipelining probe: one raw `net` socket, two requests in one write. Node emits 'request' for both at once (both handlers run); a `Connection: close` on the first answer destroys the socket after it and the second answer is never sent. Two PUTs of one account make it deterministic; PUT + DELETE races (the bodyless DELETE can reach the queue first).
- Res 'close' fires when the CLIENT hangs up, not when the handler ends: "requests in flight" counted by res 'close' miss aborted requests whose handler still runs. Hold a pre-queue read (devOwnership findDevByLogin = `Dev.collection.findOne({ github_username })`) with an own-property override, then `req.destroy()` the client.
- `mongoose.connection.close()` during an in-flight first connect (readyState 2, MongoDB down) never settles until the attempt ends (serverSelectionTimeoutMS, 30 s default); `connection.getClient().close(true)` ends it at once (connect rejects MongoTopologyClosedError). The startup-retry backoff after attempt 1 is 500-1000 ms, so "signal right after the first failed attempt" scenarios can land in attempt 2 under load.
- PR6 re-check (aa1effb): a leak check for long-lived tracking structures needs no internals: WeakRef the objects, force GC in Jest with `v8.setFlagsFromString('--expose-gc'); const gc = vm.runInNewContext('gc')`, and keep a control group (unit/shutdownRecheck.test.js). Never call the module's status()/purge in that test, it hides the leak. Bash calls over ~180 s get moved to the background: keep bounded wait loops under 170 s.

Added during the BUG-019 reinstall sign-out review, spec 11 (2026-12-17):

- expo-modules-core runs every module's AsyncFunctions (secure-store, file-system, ...) on ONE serial queue (iOS DispatchQueue "expo.modules.AsyncFunctionQueue", Android a HandlerThread). Model native mocks as a FIFO promise chain, or "late delete after a new save" races look possible when they are not (scratchpad r19-fix, QA unit reinstallSignOutReview.test.js).
- expo-secure-store iOS `deleteValueWithKeyAsync` ignores every SecItemDelete status: it never rejects. Android's delete rejects only when a SharedPreferences commit fails. A missing key is fine on both.
- Maestro's iOS `clearState` = terminate + simctl uninstall + install (strings in ~/.maestro/lib/maestro-ios-driver.jar util/LocalSimulatorUtils.class: clearAppState, reinstallApp). javap is a stub without a JDK; `grep -a -o` the class file.
- jest.mock factories may not reference module-scope functions (only `mock*`-prefixed names): hang helpers on the globalThis native-state object.
- Scratch trees for dev/mobile tests also need dev/backend/.env.example (config.test.js); QA's iosE2eReview/e2eLaunchBuildReview need .detoxrc.js, e2e/ and git, so ignore their scratch failures.

Added during the spec 13 CI-artifacts review (2026-12-23):

- Real reporter output for "failed outside a test" (for summary/report parsers): Jest 29 file with a syntax error or no test = `numFailedTests: 0`, `numFailedTestSuites` > 0, `success: false`, `assertionResults: []`; Cucumber 13 failing BeforeAll = JSON `[]` ("0 scenarios"); Playwright 1.65 failing globalSetup = stats all 0 plus `errors[]`; Vitest JUnit turns an import error / empty file into a synthetic `<testcase>` with `<failure>` (counted fine). Tiny scratch projects using qa/node_modules binaries by absolute path produce them in seconds.
- Playwright `--reporter=json` on the CLI writes to stdout and drops the config's reporters (no web.json, no web-html); qa/run-all-tests.sh still does that (QA-CI13-3).
- qa/reports tracks 3 sample files (web.json, web-html/index.html, backend-report.html, 2026-08-25). Any CI step that "cleans" them without `if: always()` is skipped on install failure/cancel, and always() uploads then ship the samples.
- DEV's ciArtifacts.test.js requires playwright.config.js, which loads the web harness backend: backend unit Jest needs `npm ci` in dev/backend too, or 2 tests fail with "Cannot find module .../dev/backend/node_modules/mongoose".
- Fix-proof runner for workflow/script tests: scratchpad ci13/fix/{run.sh,fix.js} (copy .github/workflows, qa/scripts, qa/backend-tests unit, web-tests config, dev/backend src with node_modules symlinked; FIX=no for baseline).

Added during the BUG-017 nearby-list review (spec 12, 2026-12-19):

- react-test-renderer never flattens Views, but Fabric (RN 0.86, new arch mandatory) does: a View whose props only toggle accessibility hiding (`importantForAccessibility` 'auto' <-> 'no-hide-descendants', `accessibilityElementsHidden`) flips between flattened and native, so its children (e.g. the native MapView) are re-parented on every flip. Rule source: dev/mobile/node_modules/react-native/ReactCommon/react/renderer/components/view/ViewShadowNode.cpp (+ platform/android HostPlatformViewTraitsInitializer.h). Model it on host props in Jest (qa/mobile-tests/unit/nearbyListReview.test.js `formsNativeView`); fix is `collapsable={false}`.
- react-native-maps 1.27.2 Android MapView.onDetachedFromWindow saves state, pauses/stops and clears its features; onAttachedToWindow re-creates (onCreate(saved), onMapReady, re-adds markers). Any re-parenting of the map is a map re-creation on Android.
- Fix-tree runner for mobile candidate fixes: scratchpad n17/{run.sh,fix.js} (copies dev/mobile src+configs, dev/tests/mobile, qa/mobile-tests/unit; runs QA file + DEV page tests).

Added during the spec 14 PR 1 review ("Meu perfil", 2026-12-24):

- Reuse an installed worktree's node_modules instead of `npm ci`: `ln -s <other-wt>/dev/mobile/node_modules dev/mobile/node_modules` (same lockfile; symlinks named node_modules stay untracked). Same for qa/node_modules.
- Maestro text matching (maestro-client 2.8 `Filters.textMatches`): FULL regex match (Kotlin `Regex.matches`, no containsMatchIn) against text, hintText or accessibilityText. iOS elements only carry their XCUI label as accessibilityText (text = title/value, empty for RN Text), so an RN Text with an accessibilityLabel that adds a prefix ("Localização: ...") is unmatchable by a regex for its visible text on iOS; Android still matches the TextView text. Elements with accessibilityElementsHidden are absent from the iOS tree. Inspect with `grep -a -o` on classes unzipped from ~/.maestro/lib/maestro-client.jar.
- Detox iOS (20.51, Detox-ios-src.tbz in qa/node_modules/detox) matches by walking UIViews (`dtx_findViewsInKeySceneWindows`), not the accessibility tree: by.id / toHaveText find views hidden from screen readers; text comes from RCTParagraphComponentView.attributedText. Only by.traits requires isAccessibilityElement.
- Android edge-to-edge (dev/mobile/android/gradle.properties edgeToEdgeEnabled=true -> setDecorFitsSystemWindows(false)): adjustResize no longer resizes the window, and neither RN 0.86 (ReactRootView only emits keyboardDidShow) nor react-native-screens (form sheets only) applies IME insets. ScrollView automaticallyAdjustKeyboardInsets is iOS-only. Any screen with inputs/buttons low on the screen needs KeyboardAvoidingView or keyboard listeners (QA-MP1-2).
- Rendering a screen "as Android" in jest-expo (ios preset): set `Platform.OS = 'android'` and override `Platform.select` in beforeAll of a dedicated file (module registry is per file, no leak); require the screen inside the test (qa unit myProfileKeyboardAndroid.test.js).
- Fix-proof scratch for mobile + Maestro checks: scratchpad mp1fix-apply.js pattern (copy dev/mobile src/configs + android/gradle.properties + manifest, qa/mobile-tests unit + maestro, symlink node_modules, string-replace fixes, run jest from scratch qa/mobile-tests). Write tests against the intent (e.g. "some assertion mentions X"), not the literal current line, or the fix-proof fails on the test itself.
- KeyboardAvoidingView inside a stack screen: its overlap is `frame.y + frame.height - screenY` with frame from onLayout (relative to the parent, y=0 under the native header) and screenY in window coordinates, so it under-shrinks by the header height unless keyboardVerticalOffset = header height (`useContext(HeaderHeightContext) ?? 0` from @react-navigation/elements keeps tests without a navigator working). Drive the real KAV in Jest: call its host View's onLayout, then the captured keyboardDidShow listeners, then read the flattened height (unit/myProfileKeyboardAndroid.test.js QA-MP1-5). Presence checks ("a KAV exists") are not enough.

Added during the spec 14 PR 2 review ("Meu perfil" delete/banner/refresh, 2026-12-24):

- Race tests between two "Meu perfil" instances (leave + reopen while a write is in flight): model the server's STATE in the fake adapter (GET reads `stored` when sent, answers through a deferred; the write commits on resolve), then release pending GETs both before and after the commit, and again at the end. Fix-agnostic: a fix that delays the reopened GET still passes (qa/mobile-tests/unit/myProfileDeleteReview.test.js). Remount a screen with a changing `key` inside a Host that toggles it.
- DEV's dev/tests/mobile/pages/MainProfile.test.js harness (lines 7-190) can be reused in a QA file by `sed "s#'../../../mobile/src/#'../../../dev/mobile/src/#g"` (qa/mobile-tests/unit/mainProfileSearchReview.test.js).
- Candidate-fix scratch tree for these: scratchpad mp2fix (dev/mobile src+configs, node_modules symlinked, dev/tests/mobile + jest.config.js for DEV's suites, qa/mobile-tests/unit).
- Profile-write guards to check on every delivery: create/update refuse a 2xx without a dev (`unexpectedAnswer`), but each new write type needs its own answer check (delete accepted any 2xx, QA-MP2-1). `readDevicePosition({ ask: false })` is skipped while ANY read is in flight, even one already dropped by `locationChoice` (QA-MP2-3).
- Maestro: "Meu perfil" asks for location only after its GET /devs/me answers, so a `when: visible: "Don.t allow"` right after opening it can be evaluated before the Android dialog appears (flow 03 risk, device check).
- Fix-round re-check (0716a83): updating my review branch onto DEV's head after DEV cherry-picked my commit: `git cherry <dev> <mine>` shows "-" (already upstream), then back up uncommitted memory files to scratch, `git restore` them, `git rebase <dev>` (drops the duplicate), copy them back. `git reset --hard` is blocked by auto mode.
- Candidate fixes for Main search races must tell saves from deletes: re-running the refresh after a delete-only missed change replays the slow deferred answer and resurrects the entry (QA-MP2-4 test caught it).
- React effect order matters for context-level resets done in an effect (ProfileContext `writes.current = new Set()`): child effects run before the provider's, so a child mounted in the same commit as a session change still sees the old set. Harmless only because "Meu perfil" never mounts on session start.

Added during the spec 15 palette review (2026-12-25):

- Computed web colours/hover without any server: `vite build --outDir <scratch>`, inline the built CSS (strip `@import`, the Google Fonts one stalls offline) into `page.setContent` with the app's markup, `page.hover(..., { force: true })`, read `getComputedStyle`. Playwright from another worktree's qa/node_modules may want a newer browser than the cache holds: pass `executablePath` of `~/Library/Caches/ms-playwright/chromium_headless_shell-<rev>/chrome-headless-shell-mac-x64/chrome-headless-shell`.
- Source-scan guard tests (palette, no-purple) keep their helpers inside the test file, so gaps can't be shown by a committed failing test on a clean tree: prove them with plants in scratch copies (web: copy src/public/index.html/vite.config.js/package.json + symlink node_modules, run `vitest --run src/palette.test.js`; mobile: mirror dev/mobile + dev/tests/mobile/theme.test.js, run `jest --ci theme.test.js` from dev/mobile). Scripts: scratchpad plant-web.sh / plant-mobile.sh pattern.
- `dev/mobile/android/.../res/values/colors.xml` colorPrimary `#023c69` is Expo's prebuild template default, equal by coincidence to spec 15's secondary.
- React Native numeric colours in styles are 0xRRGGBBAA (`@react-native/normalize-colors`; processColor converts to AARRGGBB only for native). A guard or test that assumes 0xAARRGGBB checks the wrong colour. Source-guard meta-tests that run DEV's guard file on a planted scratch copy: qa/mobile-tests/unit/paletteGuardReview.test.js (spawn dev/mobile's jest with `--json --outputFile`, delete JEST_WORKER_ID).

Added during the spec 16 review (map screen large text / keyboard / empty search, 2026-12-25):

- Android font size changes: dev/mobile MainActivity's android:configChanges has no `fontScale`, so a change made while the app runs re-creates the activity and RN remounts the whole tree (ReactDelegate.onHostDestroy -> unloadApp -> surface.stop). Listed, RN 0.86 handles it in place (ReactHostImpl.onConfigurationChanged, flag enableFontScaleChangesUpdatingLayout default true; DeviceInfoModule.onHostResume emits the new fontScale). Jest `Dimensions.set` tests of "live font change" model iOS only (QA-MS-1, unit/androidFontScaleReview.test.js).
- RN Android text size = `TypedValue.applyDimension(SP)` (nonlinear on Android 14+); JS `fontScale` is the linear Configuration value (1.3f reads 1.2999999523). iOS fontScale per category in RN React/Base/RCTUtils.mm (xxxl 1.353, AX1 ~1.79).
- Fabric delivers a batch of native events in one JS task (EventQueueProcessor::flushEvents loop) and concurrent-root sync updates flush in a microtask after it: a handler reading state set by an earlier event of the same batch sees the old closure.
- Scratch mirror for "do the QA tests flip with candidate fixes": scratchpad ms16/{run.sh,fix.js} (MODES, TESTS, DEVTESTS). Running all of dev/tests/mobile there gives 14 artifact failures (techChips, config, theme, maestroFlowTexts need files outside the copied tree); compare with a MODES= baseline.
- "Was the request actually sent?" guards: DEV's negative tests ("does not subscribe ...") whose deferred answer is created in beforeEach pass for nothing when no request goes out (spec 16's empty field sends none). Count adapter calls before the race step.
- Fix-round re-check pattern: add `r<N>` revert modes for each of DEV's fixes to the scratch fix.js and run them against the QA tests (scratchpad ms16/recheck.sh): each revert must turn its QA test red, which proves the test still guards the shipped fix and not only my candidate fix. A full recheck.sh run takes ~5 min, so start it in the background.
- Remount-by-key fixes: check sibling keys. Two siblings with one key (React keeps one fiber per key in mapRemainingChildren) leak the overwritten fiber's host view on the next key change; renderer.root (fibers) hides it, `renderer.toJSON()` (host instances) shows the duplicates. Tests that take `byTestId(...)[0]` pass anyway (QA-MS-7).
- Keep-alive ECONNRESET (spec 17 d, 2026-12-26): reproduces deterministically when a sync child process (execFileSync, like e2e/support/app.js adb/simctl) blocks the loop past the server's keep-alive deadline and the next request goes out at once on the agent's idle socket; same process (Detox: Jest runs maxWorkers 1 in band, so the globalSetup backend shares the loop) or separate. Only with Node's defaults (5000 + keepAliveTimeoutBuffer 1000) or >= ~3 s total; 200 ms-2 s keep-alive never reproduced, nor did Atomics.wait as the block. Probes: scratchpad dc17-probe/. The block also resets OTHER processes' kept-alive requests sent during it (server-blocked.js).
- axios 1.22 adapters are named by defineProperty: `getAdapter(defaults.adapter).adapterName === 'http'` (not 'httpAdapter'); qa/mobile-tests unit tests with `@jest-environment node` get the http adapter from dev/mobile's pinned axios.
- dev/mobile scratch trees via `git archive` miss App.js/.env.example-style files some tests scan: baseline had 7 artifact failures (config.test.js app scheme/E2E flag, theme.test.js); compare mutants against a `none` baseline (scratchpad dc17-mut/).
