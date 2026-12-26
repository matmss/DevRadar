# 13 - CI artifacts and reports on every PR (spec)

Status: delivered (PR #124, `594aa92`, 2026-12-23; section 8 PR comment: PR #130, `234e1dc`, 2026-12-24, and PR #137, `ad6ba06`, 2026-12-25). Decided 2026-12-23. Author: PO. Date: 2026-12-23. User decisions in section 5, DEV decisions in section 7.
Type: CI/QA configuration only. No app code (`dev/backend`, `dev/web`, `dev/mobile`) changes.

## 1. Problem and goal

A reviewer opening a PR cannot easily see why a check failed or what the tests covered. Only two of the four required jobs upload anything:
- `backend-report` uploads `qa/reports/backend.json`. It is machine-readable only, with no HTML.
- `web-report` uploads `qa/reports/web-html` and `qa/reports/web.json`. Playwright traces go to `test-results/`, which is not uploaded. There is no `screenshot` setting, so there are no failure screenshots.
- Backend unit (Jest), Web unit (Vitest) and Mobile unit (Jest) upload nothing.

**Goal:** every PR's CI run publishes each job's test reports and failure evidence as GitHub Actions artifacts. A reviewer can find them from the PR in two clicks or fewer. The four required check names stay unchanged.

**Background:** the Artifacts section sits at the bottom of a workflow run's Summary page. An artifact is a downloadable zip. GitHub does not render HTML inside it, so the reviewer downloads, unzips and opens `index.html` locally. A job summary (`$GITHUB_STEP_SUMMARY`) is rendered inline on the run page, so it carries the at-a-glance result.

## 2. User stories and acceptance criteria

**Story A - Reviewer sees evidence for every job**
As a reviewer, I want each required job to publish its report, so that I can inspect a failure without re-running locally.

- AC-1: Given any PR run, when a job finishes passed, failed or timed out, then it has uploaded one artifact (`if: always()`).
- AC-2: Given a run cancelled by a newer push, when the job was already running, then the upload step still runs best-effort. The upload may be missing and the job must not fail because of it (`if-no-files-found: ignore`).
- AC-3: Given the Backend job, then its artifact `backend-report` contains the Cucumber JSON (`backend.json`), a Cucumber HTML report, and the Jest unit results as JUnit XML.
- AC-4: Given the Web unit job, then artifact `web-unit-report` contains Vitest JUnit XML. A coverage report is out of scope unless the user asks.
- AC-5: Given the Mobile unit job, then artifact `mobile-unit-report` contains Jest JUnit XML.
- AC-6: Given the Web functional job, then artifact `web-report` contains the Playwright HTML report, `web.json`, and the failure evidence from Story B.

**Story B - Failure evidence for browser tests**
As a reviewer, I want screenshots and traces of failed web scenarios, so that I can see what the browser showed.

- AC-7: Given a Playwright scenario fails, when the job uploads, then the artifact contains a screenshot of the failing page (`screenshot: 'only-on-failure'`).
- AC-8: Given a scenario fails, then its trace (`trace: 'retain-on-failure'`, already set) is inside the uploaded artifact. This means the Playwright output dir (`test-results/`) is added to the uploaded paths.
- AC-9: Given all scenarios pass, then no screenshots or traces are uploaded, so the artifact stays small.
- AC-10: Video is off (user decision 2, section 5).

**Story C - Findable from the PR**
As a reviewer, I want to reach the results from the PR without hunting, so that review is quick.

- AC-11: Given a finished job, then it writes a job summary containing: job name, pass/fail/skip counts, duration if available, and the exact artifact name with a note "download from the Artifacts section at the bottom of this run page".
- AC-12: Given a failed test, then the summary lists up to 20 failing test names (truncated with a "+N more" line).
- AC-13: Given the PR checks list, when the reviewer clicks Details on any of the four required checks, then they land on the run page showing the summaries and the Artifacts section.
- AC-14: No PR comment is posted by the four test jobs (user decision 3, section 5). Those jobs keep `permissions: contents: read`. Superseded in part on 2026-12-24: one separate job comments, see section 8.
- AC-15: Given a Dependabot or fork PR (read-only token), then all uploads and summaries still work. Uploading artifacts needs no extra token permission.

**Story D - Stable, predictable naming**
- AC-16: Artifact names are exactly `backend-report`, `web-unit-report`, `mobile-unit-report` and `web-report`. They are one per job, with no run-number or SHA suffix, because the run page already scopes them.
- AC-17: Names do not collide with `web-regression-report` from `regression.yml`.
- AC-18: The four required check names ("Backend (unit + functional + integration)", "Web unit (Vitest)", "Mobile unit (Jest, jest-expo)", "Web (functional, real backend + real Mongo)") are unchanged. A branch-protection check must stay green after the change.

**Story E - Safe and bounded**
- AC-19: Retention is 14 days for every PR artifact (the current value). The repo default and plan limits are noted in the DEV notes. A shorter value never exceeds them.
- AC-20: Each artifact is under 50 MB on a normal passing run and under 200 MB when many scenarios fail. If a trace set exceeds this, the upload keeps screenshots and drops traces for the largest scenarios rather than failing.
- AC-21: Artifacts must contain no real secrets. The only tokens allowed are the per-run test-only JWTs and fixtures the harness generates. These live in traces and `backend.json` and are worthless after the run. No `.env` file, no `MONGO_URI` of real infrastructure, and no GitHub token appear in any artifact. DEV verifies this by grepping the uploaded folders in a dry run.
- AC-22: Upload steps use only paths under `qa/reports/` and the Playwright output dir. They never upload the whole workspace or `node_modules`.
- AC-23: A failed upload step never turns a green job red (`continue-on-error` on the upload only).

**Story F - Regression workflow parity (small)**
- AC-24: `regression.yml` keeps `web-regression-report` and adds the same failure evidence (screenshots and traces). Its retention stays at 30 days. A backend regression report is added too (user decision 4, section 5), kept 30 days.

## 3. Out of scope
- Mobile E2E (Detox/Maestro) in CI. It needs a simulator and does not run in CI. Their local screenshots and logs stay local.
- Hosting HTML reports on GitHub Pages or any external service.
- Posting or updating a PR comment (user decision 3, section 5).
- Code coverage thresholds or coverage gates.
- Changing which tests run, test content, or required-check names.
- Any change to application code.
- Release workflow (`release.yml`) artifacts.

## 4. Risks
- **Size and cost:** traces and video can be large. Mitigation: failure-only capture (AC-9) and the size limits in AC-20.
- **Secrets in traces/logs:** traces record network bodies and headers. These are test-only tokens (AC-21), but a future change could leak a real value. Mitigation: the grep dry run, plus a note in the QA process doc.
- **Artifact not downloadable inline:** the HTML reports need a download. This is why the job summary (AC-11, AC-12) carries the key facts.
- **Cancelled runs:** an artifact may be missing after cancellation (AC-2). This is expected.
- **Storage quota:** many PRs, including Dependabot batches, fill the quota quickly. 14 days is the guard. Lower it if quota warnings appear.
- **Summary parsing:** counts come from the JSON/JUnit files. If a runner crashes before writing, the summary must say "no report produced" rather than fail.
- **Duplicate names:** `upload-artifact` v4+ fails on a duplicate name within a run. Names are unique per job, so a matrix or retry job needs a suffix.

## 5. User decisions (2026-12-23)
1. **Retention for PR artifacts:** 14 days. Regression artifacts stay at 30 days.
2. **Video for failed web scenarios:** no video. Playwright keeps `screenshot: 'only-on-failure'` and the existing `trace: 'retain-on-failure'`, and the Playwright output dir (`test-results/`) is uploaded with the reports.
3. **PR comment:** none. Job summary only (`$GITHUB_STEP_SUMMARY`: counts, up to 20 failing test names, the artifact name and where to find it). Jobs keep `permissions: contents: read`.
4. **Backend report in the regression workflow:** yes. `regression.yml` also uploads the backend report, and its web report gets the same screenshots and traces as the PR one.

## 6. Notes for DEV (the "how" is yours)
Files likely touched, all CI/QA config:
- `.github/workflows/pr.yml`
- `.github/workflows/regression.yml`
- `qa/web-tests/playwright.config.js`
- `qa/backend-tests/package.json` (the `test:ci` format flags)
- The Jest/Vitest reporter config in the QA and dev unit setups
- `qa/docs/04-qa-process.md`, one short section on where artifacts are and how to read them
## 7. DEV decisions (2026-12-23)
- **D1, `if: always()`, not `!cancelled()`,** on the trim, upload and summary steps. AC-2 asks for a best-effort upload when a newer push cancels the run, and only `always()` runs a step after cancellation. Each of these steps also has `continue-on-error: true` (AC-23).
- **D2, a bug found on the way: the PR `web-report` held old, committed sample reports.** `qa/web-tests` `test:ci` passed `--reporter=html,json`. That replaced the config's reporters, so the JSON went to stdout and the HTML to `qa/web-tests/playwright-report/`. The upload then took the tracked `qa/reports/web-html/index.html` and `web.json` from an August run (the three latest PR `web-report` artifacts, 2026-12-21, were each exactly 196378 bytes). Fixes: `test:ci` passes no `--reporter` (the config's `html` and `json` write to `qa/reports/`, plus a new `list` terminal reporter), and every job runs `rm -rf qa/reports && mkdir -p qa/reports` before its tests, so a committed sample file is never uploaded as this run's result. The tracked samples stay in git. Removing them is a separate cleanup.
- **D3, Jest results are Jest's built-in JSON (`--json --outputFile`), not JUnit XML (deviates from AC-3 and AC-5).** `jest-junit` is not installed in `qa/` or `dev/mobile`. Adding it means a new devDependency in two install roots for a format nobody reads but the summary. The JSON has the same facts: every test's status and failure messages. Vitest has a built-in `junit` reporter, so Web unit uploads JUnit XML (AC-4). The flags are in the workflow steps, so no `dev/*/package.json` changes.
- **D4, the Cucumber HTML needs no script change.** Cucumber adds the formats of the `cucumber.js` profile (`progress-bar`, `html:../reports/backend-report.html`) to the command line's. So `test:ci` (`json:../reports/backend.json`) already writes `backend-report.html`, the file name `merge-report.js` links to. The regression job adds `--format json:../reports/backend.json` on its command line.
- **D5, summary script `qa/scripts/ci-summary.js`.** It is dependency-free and always exits 0. It reads Cucumber JSON, Playwright JSON, Jest JSON and JUnit XML. It runs after the upload step and takes that step's `outcome` and `artifact-url` output through `env:`, never `${{ }}` inside `run:` (QA-CI-2). With a URL, the artifact name is a direct download link, one click from the run page. With no URL, it gives the Artifacts-section text. If the upload failed, it says so. `--step` rows show steps that write no report (build, lint) or explain a missing one (skipped). It prints test names only, never error messages or step text, because those can quote request data (AC-21). It caps names at 300 characters and lists at most 20 failing names per job, then "+N more". A missing or unparseable file gives "no report produced", without quoting the file. `regression.yml` writes the same summaries.
- **D6, size guard `qa/scripts/ci-trim-evidence.js`, budget 150 MB raw (AC-20).** Over the budget, it deletes traces (`.zip`), largest first, in `test-results/` first (the HTML report keeps a copy of every trace in `data/`), then in the HTML report. Screenshots and reports are never deleted, and it logs a `::warning::`. Measured locally on 2026-12-23 by forcing all 56 web scenarios to fail: `test-results/` 12 MB (56 traces of about 0.3 MB, 57 screenshots, 56 `error-context.md`), `web-html/` 14 MB, `web.json` 0.35 MB, 25.3 MB in all. So the guard only matters if the suite grows about sixfold. A passing run: `web-html/` 0.6 MB, `web.json` 0.16 MB, `test-results/` empty (AC-9). Backend: `backend-report.html` 23 MB, `backend.json` 7.6 MB, `backend-unit.json` 0.3 MB (HTML and JSON compress well in the zip).
- **D7, retention (AC-19).** The repository is public. Its artifact and log retention setting is 90 days (`maximum_allowed_days` 90, read 2026-12-23), so 14 and 30 days are within it. GitHub does not bill artifact storage for public repositories. If quota warnings ever appear, lower `retention-days`.
- **D8, artifact layout.** Paths are only under `qa/reports/` and `qa/web-tests/test-results/` (AC-22). Hidden files such as `test-results/.last-run.json` are left out (upload-artifact's default). In the web artifacts the common root is `qa/`, so the zip has `reports/web-html/`, `reports/web.json` and `web-tests/test-results/`. The other artifacts hold their files at the top level. `qa/web-tests/test-results/` is now gitignored (only its old `.last-run.json` stays tracked).
- **D9, tests run on every PR.** `qa/backend-tests/unit/` (the Backend job's Jest run) has `ciSummary.test.js` (fixtures in `unit/fixtures/ci-summary/`, with fake tokens that must not reach the summary), `ciTrimEvidence.test.js` and `ciArtifacts.test.js`. The last one checks the workflows: one uniquely named artifact per job, `always()`, `continue-on-error`, `if-no-files-found: ignore`, retention, paths, the clean reports folder, the summary reading only uploaded files, the four required job names, and the Playwright `screenshot`/`trace`/`video` settings.
- **D10, the AC-21 dry run (2026-12-23).** A copy of every file the jobs would upload was scanned after a fully passing backend run and an all-failing web run, with all 112 trace zips unzipped. Findings: no `.env` file exists in any checkout, and none is uploaded. No GitHub token (`ghp_`/`gho_`/`ghs_`/`github_pat_`), private key or `ACTIONS_RUNTIME_TOKEN` was found. Every `mongodb://` URI is a scenario fixture (`127.0.0.1`, `example.com`, `.invalid`, `.test`). All 53 JWTs found verify against the committed test secrets `test-jwt-secret-for-{web,backend}-scenarios-only`. The reports do hold the runner's absolute checkout paths (locally the home directory, in CI `/home/runner/work/...`).

### QA review fixes (2026-12-23, QA's tests in `qa/backend-tests/unit/ciArtifactsReview.test.js`)
- **QA-CI13-1 (Medium), the reports folder was not always emptied.** The "Start with an empty reports folder" step had no `if:` and ran after the installs. When an install failed or the run was cancelled, the step was skipped while the `always()` upload and summary still ran. They then shipped and summarized the tracked August samples (the web summary said "all passed", 2 passed). Fix: in all six jobs the step now runs right after checkout, with `if: always()`.
- **QA-CI13-2 (Medium), "all passed" in a red job.** The verdict only added up the failed tests. A Jest file that failed to run, a Playwright error outside any test (global setup, web server) and a Cucumber `BeforeAll` failure (JSON `[]`) all said "all passed". Fix: the parsers count errors outside the counted tests. These are a Jest test file that failed to run, Jest `success: false` with no failed test, and Playwright's top-level `errors[]`. The verdict, `verdict()` in `ci-summary.js`, reads as follows:
  - "**N failed**" when tests failed, with the errors, failed or cancelled steps and missing reports in brackets.
  - "**failed**" when there was an error outside the tests or a `--step` failed.
  - "**incomplete**" when a report is missing or a step was cancelled.
  - "**no tests ran**" when the reports hold no test.
  - "**all passed**" only otherwise. The Cucumber `[]` case is caught by its suite step's `failure`.
- **QA-CI13-3 (Low, already on main before this branch), `run-all-tests.sh` ran Playwright with `--reporter=json`.** That replaced the config's reporters, so `npm run test:all` wrote no `web.json` or `web-html/`. `merge-report.js` then read a stale or missing file. Fix: no `--reporter`, and the `mv web-tests/test-results/*.json` line is gone. The config writes `reports/web.json` and `reports/web-html/`, which `merge-report.js` reads and links.
- **QA-CI13-4 (Low), the `--report` label swallowed the next option.** The label is optional, as the usage text says. It is taken only when the next argument is not an option.
- **A `regression.yml` ref older than this spec.** A dispatch `ref` or release.yml's tag can check out a tree without `qa/scripts/`. Its summary step then writes "Summary script not in this checkout (the tested ref predates spec 13)" and exits 0, and its trim step logs that nothing was trimmed. The upload still takes whatever that ref's suites wrote. `pr.yml` always tests the PR's merge with main, so it always has the scripts. `ciArtifacts.test.js` runs both regression jobs' script steps in an empty directory.

## 8. PR comment with artifact links (user decision 2026-12-24)

GitHub lists artifacts only on the workflow run page, never on the pull request, so the user reversed decision 3 (no PR comment) and AC-14 now covers the four test jobs only. A fifth `pr.yml` job, `pr-comment` ("PR comment (artifact links)", not a required check), runs after the four jobs whatever they did (`always()`) and posts one comment on the PR, then updates that same comment on every later run:

- One row per job: check name, result (passed, failed, cancelled, skipped), and a link to its artifact with the size, or "not uploaded" / "expired". The newest artifact of a name wins after a re-run, and the comment names the attempt. It also gives the run link, the head commit, the retention (14 days) and a pointer to `qa/docs/04-qa-process.md` section 11. No test names or error messages: those stay in the job summaries.
- The comment starts with `<!-- devradar-ci-artifacts -->`; the job updates the first `github-actions[bot]` comment that starts with it.
- **Permissions:** the workflow stays `contents: read`. Only this job has `actions: read` (to list the artifacts) and `pull-requests: write` (to comment). It runs no `npm ci` and no PR dependencies: it sparse-checks out `qa/scripts/` without keeping credentials, `qa/scripts/ci-pr-comment.js` (dependency-free) builds the body with no token in its environment, and only the list and post steps get `GH_TOKEN`.
- **Skipped** for fork PRs and when `github.actor` is `dependabot[bot]`: both get a read-only token. Those PRs keep the job summaries and the run page's Artifacts list.
- **Only for the PR's current head:** before posting, the job reads the PR's head commit; a run for an older commit (cancelled by a newer push, or re-run later) still reaches the job through `always()` but leaves the comment to the newer commit's run.
- **Best effort:** every step after checkout has `continue-on-error: true`, and the job is not a required check, so it never blocks a merge. If listing the artifacts fails, the comment still posts with "not uploaded" rows.
- Tests: `qa/backend-tests/unit/ciPrComment.test.js` (the body, the CLI, the job's rules); `workflowHygiene.test.js` QA-CI-1 allows exactly this grant besides the release job's.
- Not verified until it runs on GitHub: the comment's rendering, the update on a second push, a cancelled run, a Dependabot PR (expected: job skipped).
