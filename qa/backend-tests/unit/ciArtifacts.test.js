// CI artifacts and job summaries (spec 13, dev/docs/13-ci-artifacts-spec.md): every PR job and
// every regression job uploads one uniquely named artifact and writes a summary, best effort.
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const REPO = path.join(__dirname, '..', '..', '..');
const load = (file) => YAML.parse(fs.readFileSync(path.join(REPO, '.github', 'workflows', file), 'utf8'));
const steps = (job) => job.steps || [];
const isUpload = (s) => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact@');
const isSummary = (s) => typeof s.run === 'string' && s.run.includes('node qa/scripts/ci-summary.js');
const paths = (upload) => String(upload.with.path).split('\n').map((p) => p.trim()).filter(Boolean);

// [file, job id, required check name (pr.yml) or job name, artifact, retention days]
const JOBS = [
  ['pr.yml', 'backend', 'Backend (unit + functional + integration)', 'backend-report', 14],
  ['pr.yml', 'web-unit', 'Web unit (Vitest)', 'web-unit-report', 14],
  ['pr.yml', 'mobile-unit', 'Mobile unit (Jest, jest-expo)', 'mobile-unit-report', 14],
  ['pr.yml', 'web', 'Web (functional, real backend + real Mongo)', 'web-report', 14],
  ['regression.yml', 'backend', 'Backend regression', 'backend-regression-report', 30],
  ['regression.yml', 'web', 'Web regression', 'web-regression-report', 30],
];

describe.each(JOBS)('%s %s', (file, id, name, artifact, days) => {
  const job = load(file).jobs[id];
  const list = steps(job);
  const uploads = list.filter(isUpload);
  const upload = uploads[0];

  test(`keeps its job name "${name}" (AC-18: required checks)`, () => {
    expect(job.name).toBe(name);
  });

  test(`uploads exactly one artifact, "${artifact}" (AC-16, AC-17)`, () => {
    expect(uploads).toHaveLength(1);
    expect(upload.with.name).toBe(artifact);
  });

  test(`best effort: if: always(), continue-on-error, if-no-files-found: ignore, ${days} days (AC-1, AC-2, AC-19, AC-23)`, () => {
    expect(upload.if).toBe('always()');
    expect(upload['continue-on-error']).toBe(true);
    expect(upload.with['if-no-files-found']).toBe('ignore');
    expect(upload.with['retention-days']).toBe(days);
  });

  test('uploads only qa/reports/ files and Playwright\'s output dir (AC-22)', () => {
    for (const p of paths(upload)) {
      expect(p).toMatch(/^(qa\/reports\/[\w.-]+|qa\/web-tests\/test-results)$/);
    }
  });

  test('starts from an empty qa/reports/ before any test step, so no committed sample report is uploaded', () => {
    const clear = list.findIndex((s) => s.run === 'rm -rf qa/reports && mkdir -p qa/reports');
    const firstTest = list.findIndex((s) => typeof s.name === 'string' && /^Run /.test(s.name));
    expect(clear).toBeGreaterThanOrEqual(0);
    expect(clear).toBeLessThan(firstTest);
  });

  test('writes a job summary after the upload, never failing the job (AC-11)', () => {
    const summary = list.findIndex(isSummary);
    expect(summary).toBeGreaterThan(list.indexOf(upload));
    expect(list[summary].if).toBe('always()');
    expect(list[summary]['continue-on-error']).toBe(true);
    expect(list[summary].run).toContain(`--artifact ${artifact} --retention-days ${days}`);
    expect(list[summary].env.ARTIFACT_URL).toBe(`\${{ steps.${upload.id}.outputs.artifact-url }}`);
  });

  test('every report the summary reads is in the artifact', () => {
    const run = list.find(isSummary).run;
    const read = [...run.matchAll(/--report \w+ (\S+)/g)].map((m) => m[1]);
    expect(read.length).toBeGreaterThan(0);
    for (const file of read) expect(paths(upload)).toContain(file);
  });
});

describe('the web jobs keep failure evidence (AC-7 to AC-10, AC-20)', () => {
  test('playwright.config.js: screenshot only on failure, trace retained on failure, no video', () => {
    const config = require(path.join(REPO, 'qa', 'web-tests', 'playwright.config.js'));
    expect(config.use).toMatchObject({ screenshot: 'only-on-failure', trace: 'retain-on-failure', video: 'off' });
    expect(config.outputDir).toBeUndefined(); // Playwright's default: qa/web-tests/test-results
  });

  test('playwright.config.js reports land where CI uploads them; test:ci passes no --reporter', () => {
    const config = require(path.join(REPO, 'qa', 'web-tests', 'playwright.config.js'));
    expect(config.reporter).toEqual(expect.arrayContaining([
      ['html', { outputFolder: '../reports/web-html' }],
      ['json', { outputFile: '../reports/web.json' }],
    ]));
    const scripts = require(path.join(REPO, 'qa', 'web-tests', 'package.json')).scripts;
    for (const name of ['test:ci', 'test:regression']) expect(scripts[name]).not.toContain('--reporter');
  });

  test.each([['pr.yml'], ['regression.yml']])('%s trims traces over the budget before the upload', (file) => {
    const list = steps(load(file).jobs.web);
    const trim = list.findIndex((s) => typeof s.run === 'string' && s.run.includes('node qa/scripts/ci-trim-evidence.js --max-mb'));
    expect(trim).toBeGreaterThanOrEqual(0);
    expect(trim).toBeLessThan(list.findIndex(isUpload));
    expect(list[trim]).toMatchObject({ if: 'always()', 'continue-on-error': true });
  });
});

test('artifact names are unique across the workflows of one run (release.yml calls regression.yml)', () => {
  const names = [];
  for (const file of ['pr.yml', 'regression.yml', 'release.yml']) {
    for (const job of Object.values(load(file).jobs)) {
      for (const s of steps(job).filter(isUpload)) names.push(s.with.name);
    }
  }
  expect(new Set(names).size).toBe(names.length);
});

// regression.yml can test an older ref (dispatch `ref`, release.yml's tag), whose checkout has no
// qa/scripts/: its summary and trim steps must say so and succeed, not fail with "module not found".
describe('regression.yml with a ref older than spec 13', () => {
  const { spawnSync } = require('child_process');
  const os = require('os');

  const runIn = (script, dir) => {
    const summary = path.join(dir, 'summary.md');
    const res = spawnSync('bash', ['-e', '-c', script], {
      cwd: dir,
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary, UPLOAD_OUTCOME: 'success', ARTIFACT_URL: '' },
      encoding: 'utf8',
    });
    return { status: res.status, stdout: res.stdout, summary: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '' };
  };

  test.each([['backend'], ['web']])('%s: summary and trim steps exit 0 with a clear line when the scripts are missing', (id) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ci-oldref-'));
    try {
      for (const s of steps(load('regression.yml').jobs[id])) {
        if (typeof s.run !== 'string' || !s.run.includes('qa/scripts/')) continue;
        const r = runIn(s.run, dir);
        expect(r.status).toBe(0);
        expect(r.summary + r.stdout).toMatch(/not in this checkout/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
