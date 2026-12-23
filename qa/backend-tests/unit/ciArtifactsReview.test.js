// QA review of spec 13 (CI artifacts and job summaries, dev/docs/13-ci-artifacts-spec.md), branch
// ci/pr-artifacts. Each test reproduces one finding (QA-CI13-n) and passes once it is fixed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const YAML = require('yaml');

const REPO = path.join(__dirname, '..', '..', '..');
const SCRIPT = path.join(REPO, 'qa', 'scripts', 'ci-summary.js');
const { summarize } = require(SCRIPT);

const load = (file) => YAML.parse(fs.readFileSync(path.join(REPO, '.github', 'workflows', file), 'utf8'));
const isUpload = (s) => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact@');
const isCheckout = (s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@');
const isClear = (s) => typeof s.run === 'string' && /rm -rf qa\/reports\b/.test(s.run);

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ci13-review-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
const writeJson = (name, value) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};

// QA-CI13-1. qa/reports/ tracks old sample reports (web.json, web-html/index.html,
// backend-report.html, from 2026-08-25). The "Start with an empty reports folder" step has no
// `if:`, so when any earlier step fails or the run is cancelled during the installs (a newer push,
// cancel-in-progress), it is skipped, while the upload and the summary (`if: always()`) still run:
// the artifact holds the August sample as this run's report, and the web summary reads its
// web.json and says "Tests: all passed" (2 passed) for a run where no test ran.
describe('QA-CI13-1: the reports folder is emptied even when an earlier step failed or the run was cancelled', () => {
  const jobs = [];
  for (const file of ['pr.yml', 'regression.yml']) {
    for (const [id, job] of Object.entries(load(file).jobs)) {
      if ((job.steps || []).some(isUpload)) jobs.push([file, id, job.steps]);
    }
  }

  test('every job that uploads an artifact has the clean step', () => {
    expect(jobs.length).toBe(6);
    for (const [, , steps] of jobs) expect(steps.some(isClear)).toBe(true);
  });

  test.each(jobs)('%s %s: no step that can fail or be cancelled runs before it, unless it runs always()', (file, id, steps) => {
    const clear = steps.findIndex(isClear);
    const before = steps.slice(0, clear).filter((s) => !isCheckout(s)).map((s) => s.name || s.uses);
    const runsAlways = /\balways\(\)/.test(String(steps[clear].if || ''));
    if (!runsAlways) expect(before).toEqual([]);
  });
});

// QA-CI13-2. The verdict line only adds up the per-test "failed" counts, so a run that failed
// outside a counted test says "Tests: **all passed**" in a red job: a Jest test file that failed
// to run (syntax/import error, or no test in it: numFailedTests 0, numFailedTestSuites > 0,
// success false; it is even listed under "Failing tests"), Playwright errors outside any test
// (global setup, web server, global timeout: stats all 0, errors[] set), and a Cucumber run whose
// BeforeAll failed (mongod did not start: the JSON is `[]`, the suite step failed). The report
// shapes below are what Jest 29, Playwright 1.65 and Cucumber 13 wrote in those cases (2026-12-23).
describe('QA-CI13-2: the verdict never says "all passed" for a run that failed outside a counted test', () => {
  const args = (kind, file, ...extra) => ['--title', 'Job', '--artifact', 'a', '--report', kind, file, 'Report', ...extra];

  test('Jest: a test file that failed to run (no failed test in it)', () => {
    const file = writeJson('jest.json', {
      numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
      numFailedTestSuites: 2, numRuntimeErrorTestSuites: 2, success: false, startTime: 1000,
      testResults: [
        { name: '/w/proj/empty.test.js', status: 'failed', endTime: 1500, assertionResults: [] },
        { name: '/w/proj/ok.test.js', status: 'passed', endTime: 1600, assertionResults: [{ fullName: 'ok', title: 'ok', status: 'passed' }] },
        { name: '/w/proj/broken.test.js', status: 'failed', endTime: 1700, assertionResults: [] },
      ],
    });
    const md = summarize(args('jest', file), {});
    expect(md).toContain('broken.test.js (test file failed to run)');
    expect(md).not.toContain('**all passed**');
  });

  test('Playwright: an error outside any test (global setup failed, no test ran)', () => {
    const file = writeJson('web.json', {
      config: {}, suites: [],
      errors: [{ message: 'Error: backend failed to start' }],
      stats: { startTime: '2026-12-23T19:40:47.763Z', duration: 17.4, expected: 0, skipped: 0, unexpected: 0, flaky: 0 },
    });
    const md = summarize(args('playwright', file), {});
    expect(md).not.toContain('**all passed**');
  });

  test('Cucumber: BeforeAll failed, so the JSON is [] and the suite step failed', () => {
    const file = writeJson('backend.json', []);
    const md = summarize(args('cucumber', file, '--step', 'Functional + integration suite', 'failure'), {});
    expect(md).not.toContain('**all passed**');
  });
});

// QA-CI13-3 (pre-existing, not a regression). `npm run test:all` / `bash run-all-tests.sh` runs
// Playwright with `--reporter=json`: that replaces the config's reporters (the rule the new
// playwright.config.js comment states), so the JSON goes to stdout and no web-html/ is written,
// and `mv web-tests/test-results/*.json` finds nothing. merge-report.js then reads a missing or
// stale reports/web.json (the tracked August sample when run without the pretest rimraf) and
// links a web-html/index.html from another run. Same defect D2 fixed in test:ci.
test('QA-CI13-3: run-all-tests.sh lets playwright.config.js write web.json and web-html (no --reporter)', () => {
  const script = fs.readFileSync(path.join(REPO, 'qa', 'run-all-tests.sh'), 'utf8');
  const playwrightLines = script.split('\n').filter((l) => /playwright test/.test(l));
  expect(playwrightLines.length).toBeGreaterThan(0);
  for (const line of playwrightLines) expect(line).not.toMatch(/--reporter/);
});

// QA-CI13-4. The usage error says the --report label is optional ("<kind> <path> [label]"), but
// the parser always takes three values: a --report without a label followed by another argument
// swallows that argument as its label, and the job gets "could not write the summary" instead.
test('QA-CI13-4: a --report without a label does not swallow the next argument', () => {
  const file = writeJson('backend.json', []);
  const md = summarize(['--title', 'Job', '--artifact', 'a', '--report', 'cucumber', file, '--step', 'Suite', 'success'], {});
  expect(md).toContain('| Suite | success |');
});
