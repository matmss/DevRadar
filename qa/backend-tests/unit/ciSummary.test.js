// qa/scripts/ci-summary.js: the job summary every PR job writes (spec 13, AC-11/AC-12, risk
// "summary parsing"). Fixtures in fixtures/ci-summary/ mirror the real reporters' shapes (Cucumber
// JSON, Playwright JSON, Jest --json, Vitest JUnit), trimmed to the fields the script reads, plus
// fake secrets in error messages that the summary must never print.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'ci-summary.js');
const FIXTURES = path.join(__dirname, 'fixtures', 'ci-summary');
const { summarize, parseCucumber, parsePlaywright, parseJest, parseJunit, escapeMarkdown, countEvidence, MAX_FAILURES } = require(SCRIPT);

const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const at = (name) => path.join(FIXTURES, name);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ci-summary-'));
}

/** Runs the script as CI does; returns its exit status, stdout and the summary file's text. */
function runCli(args, { summaryFile = true } = {}) {
  const dir = tmpDir();
  try {
    const summary = path.join(dir, 'summary.md');
    const env = { ...process.env, GITHUB_STEP_SUMMARY: summaryFile ? summary : '' };
    if (!summaryFile) delete env.GITHUB_STEP_SUMMARY;
    const res = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
    const text = fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '';
    return { status: res.status, stdout: res.stdout, summary: text };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('parsers', () => {
  test('Cucumber: failed, undefined and failed-hook scenarios fail; all-skipped is skipped', () => {
    const r = parseCucumber(fixture('cucumber.json'));
    expect(r).toMatchObject({ passed: 1, failed: 3, skipped: 1 });
    expect(r.failures).toEqual([
      'Search › A dev outside the radius is not found (features/search.feature:10)',
      'Search › Work in progress (features/search.feature:15)',
      'Health › A failing Before hook | with <html> in its name (features/health.feature:7)',
    ]);
    // nanoseconds: 2 + 500 + 1000 + 1 + 1 + 250 + 1 ms
    expect(r.durationMs).toBe(1755);
  });

  test('Playwright: counts come from stats, failing specs are named without the file suite', () => {
    const r = parsePlaywright(fixture('playwright.json'));
    expect(r).toMatchObject({ passed: 1, failed: 1, skipped: 1, flaky: 1, durationMs: 95500.5 });
    expect(r.failures).toEqual([
      'Register a developer from the web app › Registering shows the new developer (features/registration.feature.spec.js:20)',
    ]);
    expect(r.notes).toEqual([]);
  });

  test('Playwright: errors outside any test become a note', () => {
    const report = JSON.parse(fixture('playwright.json'));
    report.errors = [{ message: 'webServer exited early' }];
    const r = parsePlaywright(JSON.stringify(report));
    expect(r.notes).toEqual([expect.stringContaining('1 error(s) outside any test')]);
    expect(r.notes.join('')).not.toContain('webServer exited early');
  });

  test('Jest: pending + todo are skipped, a test file that failed to run is listed', () => {
    const r = parseJest(fixture('jest.json'));
    expect(r).toMatchObject({ passed: 3, failed: 1, skipped: 2, durationMs: 2000 });
    expect(r.failures).toEqual(['devList removes on delete', 'broken.test.js (test file failed to run)']);
  });

  test('JUnit (Vitest): failure and skipped elements, XML entities decoded', () => {
    const r = parseJunit(fixture('junit.xml'));
    expect(r).toMatchObject({ passed: 2, failed: 1, skipped: 1, durationMs: 2500 });
    expect(r.failures).toEqual(['DevForm > shows <Excluir> (src/components/DevForm/DevForm.test.jsx)']);
  });

  test.each([
    ['cucumber', parseCucumber, '{}'],
    ['playwright', parsePlaywright, '[]'],
    ['jest', parseJest, '{"numPassedTests": 1}'],
    ['junit', parseJunit, '<html></html>'],
  ])('%s: a file of another shape throws', (kind, parse, text) => {
    expect(() => parse(text)).toThrow();
  });
});

describe('summary Markdown', () => {
  const args = (...reports) => ['--title', 'Backend (unit + functional + integration)', '--artifact', 'backend-report',
    '--retention-days', '14', ...reports.flatMap((r) => ['--report', ...r])];

  test('has the job name, a row per report, the failing tests and the artifact note', () => {
    const md = summarize(args(['jest', at('jest.json'), 'Unit (Jest)'], ['cucumber', at('cucumber.json'), 'Functional (Cucumber)']), {});
    expect(md).toContain('## Backend (unit + functional + integration)');
    expect(md).toContain('Tests: **4 failed**');
    expect(md).toContain('| Unit (Jest) | 3 | 1 | 2 | 2 s |');
    expect(md).toContain('| Functional (Cucumber) | 1 | 3 | 1 | 2 s |');
    expect(md).toContain('- devList removes on delete');
    expect(md).toContain('- Search › Work in progress (features/search.feature:15)');
    expect(md).toContain('Artifact: `backend-report` (kept 14 days): download from the Artifacts section at the bottom of this run page');
    expect(md).not.toContain('| Step |');
  });

  test('the upload step outcome and artifact URL decide the artifact line', () => {
    const base = args(['jest', at('jest.json'), 'Unit']);
    const url = 'https://github.com/o/r/actions/runs/42/artifacts/7';
    expect(summarize([...base, '--upload-outcome', 'success', '--artifact-url', url], {}))
      .toContain(`Artifact: [\`backend-report\`](${url}) (kept 14 days), also in the Artifacts section at the bottom of this run page.`);
    expect(summarize([...base, '--upload-outcome', 'success', '--artifact-url', ''], {}))
      .toContain('(none if no report file was produced)');
    expect(summarize([...base, '--upload-outcome', 'failure', '--artifact-url', ''], {}))
      .toContain('Artifact `backend-report`: the upload step failed (see its log)');
    expect(summarize([...base, '--upload-outcome', 'skipped'], {}))
      .toContain('Artifact `backend-report`: not uploaded (upload step skipped).');
    // Only an https URL becomes a link.
    expect(summarize([...base, '--artifact-url', 'javascript:alert(1)'], {})).not.toContain('](javascript');
  });

  test('--step rows show the outcome of steps that write no test report', () => {
    const md = summarize([...args(['junit', at('junit.xml'), 'Vitest']),
      '--step', 'Build web client (vite build)', 'success', '--step', 'Lint web client (eslint)', 'failure', '--step', 'Never ran', ''], {});
    expect(md).toContain('| Vitest | 2 | 1 | 1 | 3 s |');
    expect(md).toContain('| Step | Outcome |');
    expect(md).toContain('| Build web client (vite build) | success |');
    expect(md).toContain('| Lint web client (eslint) | failure |');
    expect(md).toContain('| Never ran | did not run |');
  });

  test('links the run page when the GitHub run variables are set', () => {
    const md = summarize(args(['jest', at('jest.json'), 'Unit']), {
      GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '42',
    });
    expect(md).toContain('[this run page](https://github.com/o/r/actions/runs/42)');
  });

  test('test files are shown relative to GITHUB_WORKSPACE', () => {
    const report = JSON.parse(fixture('jest.json'));
    report.testResults[2].name = '/w/repo/dev/tests/mobile/broken.test.js';
    const dir = tmpDir();
    try {
      fs.writeFileSync(path.join(dir, 'jest.json'), JSON.stringify(report));
      const md = summarize(args(['jest', path.join(dir, 'jest.json'), 'Unit']), { GITHUB_WORKSPACE: '/w/repo' });
      expect(md).toContain('- dev/tests/mobile/broken.test.js (test file failed to run)');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('all passed', () => {
    const report = JSON.parse(fixture('playwright.json'));
    report.stats = { duration: 1000, expected: 4, unexpected: 0, flaky: 0, skipped: 0 };
    report.suites = [];
    const dir = tmpDir();
    try {
      fs.writeFileSync(path.join(dir, 'web.json'), JSON.stringify(report));
      const md = summarize(args(['playwright', path.join(dir, 'web.json'), 'Web']), {});
      expect(md).toContain('Tests: **all passed**');
      expect(md).not.toContain('Failing tests');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a missing or unreadable report says "no report produced" and quotes no file content', () => {
    const md = summarize(args(['jest', at('does-not-exist.json'), 'Unit'], ['jest', at('junit.xml'), 'Wrong kind']), {});
    expect(md).toContain('Tests: **incomplete** (2 report(s) not produced)');
    expect(md).toMatch(/\| Unit \| – \| – \| – \| no report produced \(.*does-not-exist\.json not found\) \|/);
    expect(md).toMatch(/\| Wrong kind \| – \| – \| – \| no report produced \(.*junit\.xml is not a readable jest report\) \|/);
    expect(md).not.toContain('xml version');
  });

  test(`lists at most ${MAX_FAILURES} failing tests for the whole job, then "+N more"`, () => {
    const report = JSON.parse(fixture('jest.json'));
    report.testResults = [{
      name: 'many.test.js', status: 'failed', startTime: 0, endTime: 0,
      assertionResults: Array.from({ length: 15 }, (_, i) => ({ fullName: `fails ${i + 1}`, status: 'failed' })),
    }];
    const dir = tmpDir();
    try {
      fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(report));
      const md = summarize(args(['jest', path.join(dir, 'a.json'), 'First'], ['jest', path.join(dir, 'a.json'), 'Second']), {});
      const bullets = md.split('\n').filter((l) => /^- fails \d+$/.test(l));
      expect(bullets).toHaveLength(MAX_FAILURES);
      expect(md).toContain('- fails 15\n\n**Failing tests: Second**');
      expect(md).toContain('- fails 5\n- +10 more (see the report in the artifact)');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prints test names only, never error messages (fixtures hold fake tokens and a MONGO_URI)', () => {
    const md = summarize(args(
      ['cucumber', at('cucumber.json'), 'C'], ['playwright', at('playwright.json'), 'P'], ['jest', at('jest.json'), 'J'], ['junit', at('junit.xml'), 'V'],
    ), {});
    for (const secret of ['eyJhbGciOiJIUzI1NiJ9', 'mongodb://', 'Bearer', 'AssertionError', 'SyntaxError']) {
      expect(md).not.toContain(secret);
    }
  });

  test('test names cannot break the Markdown (tables, HTML, links, list markers)', () => {
    expect(escapeMarkdown('a | b <script>x</script> [l](http://e) *e* `c`')).toBe(
      'a \\| b &lt;script&gt;x&lt;/script&gt; \\[l\\](http://e) \\*e\\* \\`c\\`'
    );
    expect(escapeMarkdown('- starts like a list')).toBe('\\- starts like a list');
    expect(escapeMarkdown('# heading')).toBe('\\# heading');
    expect(escapeMarkdown('two\nlines')).toBe('two lines');
    expect(escapeMarkdown('x'.repeat(500))).toHaveLength(300);
  });
});

describe('verdict (QA-CI13-2)', () => {
  const run = (report, ...extra) => {
    const dir = tmpDir();
    try {
      fs.writeFileSync(path.join(dir, 'r.json'), JSON.stringify(report));
      return summarize(['--title', 'J', '--artifact', 'a', '--report', 'jest', path.join(dir, 'r.json'), 'U', ...extra], {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const passing = { numPassedTests: 2, numFailedTests: 0, success: true, testResults: [] };

  test('all passed needs a passing step too', () => {
    expect(run(passing, '--step', 'Unit', 'success')).toContain('Tests: **all passed**');
    expect(run(passing, '--step', 'Lint', 'failure')).toContain('Tests: **failed** (1 step(s) failed); see the notes');
    expect(run(passing, '--step', 'Unit', 'cancelled')).toContain('Tests: **incomplete** (1 step(s) cancelled)');
  });

  test('a Jest run marked failed with every test passed is failed, with a note', () => {
    const md = run({ ...passing, success: false });
    expect(md).toContain('Tests: **failed** (1 error(s) outside the counted tests)');
    expect(md).toContain('> U: Jest reported the run as failed although no test failed');
  });

  test('a report with no test in it is "no tests ran"', () => {
    expect(run({ numPassedTests: 0, numFailedTests: 0, success: true, testResults: [] })).toContain('Tests: **no tests ran**');
  });
});

describe('failure evidence', () => {
  test('counts screenshots and traces in a Playwright output dir', () => {
    const dir = tmpDir();
    try {
      fs.mkdirSync(path.join(dir, 'scenario-a'));
      fs.writeFileSync(path.join(dir, 'scenario-a', 'test-failed-1.png'), 'png');
      fs.writeFileSync(path.join(dir, 'scenario-a', 'trace.zip'), 'zip');
      fs.writeFileSync(path.join(dir, '.last-run.json'), '{}');
      expect(countEvidence(dir)).toEqual({ screenshots: 1, traces: 1, videos: 0, bytes: 8 });
      const md = summarize(['--title', 'Web', '--artifact', 'web-report', '--evidence', dir], {});
      expect(md).toContain('Failure evidence: 1 screenshot(s), 1 trace(s), 0.0 MB.');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a missing output dir is no evidence, not an error', () => {
    const md = summarize(['--title', 'Web', '--artifact', 'web-report', '--evidence', at('no-such-dir')], {});
    expect(md).toContain('Failure evidence: none');
  });
});

describe('CLI never fails the job', () => {
  test('appends to $GITHUB_STEP_SUMMARY and exits 0', () => {
    const r = runCli(['--title', 'Mobile unit (Jest, jest-expo)', '--artifact', 'mobile-unit-report', '--report', 'jest', at('jest.json'), 'App']);
    expect(r.status).toBe(0);
    expect(r.summary).toContain('## Mobile unit (Jest, jest-expo)');
    expect(r.stdout).toBe('');
  });

  test('prints to stdout when $GITHUB_STEP_SUMMARY is unset (local runs)', () => {
    const r = runCli(['--title', 'Local', '--artifact', 'x', '--report', 'junit', at('junit.xml'), 'V'], { summaryFile: false });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('## Local');
  });

  test.each([
    [['--report', 'nope', 'x']],
    [['--title', 'only a title']],
    [['--bogus']],
  ])('bad arguments %j: a warning and a one-line summary, exit 0', (args) => {
    const r = runCli(args);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('::warning::ci-summary:');
    expect(r.summary).toContain('ci-summary: could not write the summary');
  });

  test('an unwritable $GITHUB_STEP_SUMMARY still exits 0', () => {
    const res = spawnSync(process.execPath, [SCRIPT, '--title', 'T', '--artifact', 'a'], {
      env: { ...process.env, GITHUB_STEP_SUMMARY: path.join(FIXTURES, 'no-such-dir', 'summary.md') },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('::warning::ci-summary: could not write $GITHUB_STEP_SUMMARY');
  });
});
