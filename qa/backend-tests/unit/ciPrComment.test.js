// qa/scripts/ci-pr-comment.js and pr.yml's `pr-comment` job: one PR comment linking the run's
// artifacts (user decision 2026-12-24, dev/docs/13-ci-artifacts-spec.md section 8).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const YAML = require('yaml');

const REPO = path.join(__dirname, '..', '..', '..');
const SCRIPT = path.join(REPO, 'qa', 'scripts', 'ci-pr-comment.js');
const { MARKER, JOBS, buildBody, formatSize } = require(SCRIPT);

const RUN_URL = 'https://github.com/owner/repo/actions/runs/42';
const ok = { result: 'success' };
const artifact = (id, name, size, extra = {}) => ({ id, name, size_in_bytes: size, expired: false, created_at: '2026-12-24T10:00:00Z', ...extra });
const ALL = [
  artifact(1, 'backend-report', 3465724),
  artifact(2, 'web-unit-report', 2818),
  artifact(3, 'mobile-unit-report', 17598),
  artifact(4, 'web-report', 302982),
];
const NEEDS = { backend: ok, 'web-unit': ok, 'mobile-unit': ok, web: ok };

describe('buildBody', () => {
  test('starts with the marker the workflow searches for', () => {
    const body = buildBody({ needs: NEEDS, artifacts: ALL, runUrl: RUN_URL, sha: 'abcdef1234567', retentionDays: 14 });
    expect(body.startsWith(MARKER + '\n')).toBe(true);
  });

  test('one row per job: check name, result, linked artifact with its size', () => {
    const body = buildBody({ needs: NEEDS, artifacts: ALL, runUrl: RUN_URL, sha: 'abcdef1234567', retentionDays: 14 });
    expect(body).toContain('| Backend (unit + functional + integration) | ✅ passed | [backend-report](https://github.com/owner/repo/actions/runs/42/artifacts/1) (3.3 MB) |');
    expect(body).toContain('| Web unit (Vitest) | ✅ passed | [web-unit-report](https://github.com/owner/repo/actions/runs/42/artifacts/2) (3 KB) |');
    expect(body).toContain('[web-report](https://github.com/owner/repo/actions/runs/42/artifacts/4) (296 KB)');
    expect(body).toContain('`abcdef1`');
    expect(body).toContain('kept 14 days');
  });

  test('failed, cancelled and skipped jobs, a missing and an expired artifact', () => {
    const body = buildBody({
      needs: { backend: { result: 'failure' }, 'web-unit': { result: 'cancelled' }, 'mobile-unit': { result: 'skipped' } },
      artifacts: [artifact(1, 'backend-report', 10), artifact(3, 'mobile-unit-report', 10, { expired: true })],
      runUrl: RUN_URL,
      retentionDays: 14,
    });
    expect(body).toContain('| Backend (unit + functional + integration) | ❌ failed | [backend-report]');
    expect(body).toContain('| Web unit (Vitest) | ⚪ cancelled | not uploaded |');
    expect(body).toContain('| Mobile unit (Jest, jest-expo) | ⚪ skipped | mobile-unit-report (expired) |');
    expect(body).toContain('| Web (functional, real backend + real Mongo) | unknown | not uploaded |');
  });

  test('a re-run links the newest artifact of that name and names the attempt', () => {
    const body = buildBody({
      needs: NEEDS,
      artifacts: [artifact(7, 'web-report', 10, { created_at: '2026-12-24T09:00:00Z' }), artifact(9, 'web-report', 10, { created_at: '2026-12-24T11:00:00Z' })],
      runUrl: RUN_URL,
      attempt: '2',
      retentionDays: 14,
    });
    expect(body).toContain('/artifacts/9)');
    expect(body).not.toContain('/artifacts/7)');
    expect(body).toContain('attempt 2');
  });

  test('ignores other artifacts and bad input', () => {
    const body = buildBody({ needs: undefined, artifacts: 'nope', runUrl: RUN_URL, retentionDays: 14 });
    expect(body.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Check'))).toHaveLength(4);
    expect(body).not.toContain('/artifacts/');
  });

  test('formatSize', () => {
    expect(formatSize(500)).toBe('500 B');
    expect(formatSize(2818)).toBe('3 KB');
    expect(formatSize(3465724)).toBe('3.3 MB');
    expect(formatSize(undefined)).toBe('');
  });
});

describe('the CLI', () => {
  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  test('reads the needs and artifacts files and prints the body', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ci-comment-'));
    try {
      fs.writeFileSync(path.join(dir, 'needs.json'), JSON.stringify(NEEDS));
      fs.writeFileSync(path.join(dir, 'artifacts.json'), JSON.stringify({ total_count: 4, artifacts: ALL }));
      const res = run(['--needs', path.join(dir, 'needs.json'), '--artifacts', path.join(dir, 'artifacts.json'), '--run-url', RUN_URL, '--sha', 'abc1234', '--attempt', '1', '--retention-days', '14']);
      expect(res.status).toBe(0);
      expect(res.stdout.startsWith(MARKER)).toBe(true);
      expect(res.stdout).toContain('/artifacts/4)');
      expect(res.stdout).not.toContain('attempt 1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('missing files still give a body and exit 0', () => {
    const res = run(['--needs', '/nonexistent/needs.json', '--artifacts', '/nonexistent/artifacts.json', '--run-url', RUN_URL]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('not uploaded');
  });
});

describe('pr.yml pr-comment job', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(REPO, '.github', 'workflows', 'pr.yml'), 'utf8'));
  const job = workflow.jobs['pr-comment'];
  const steps = job.steps;

  test("the script's job list matches pr.yml's check names", () => {
    for (const [id, check] of JOBS) expect(workflow.jobs[id].name).toBe(check);
    expect(job.needs).toEqual(JOBS.map(([id]) => id));
  });

  test('runs after the four jobs whatever happened, skips Dependabot and fork PRs', () => {
    expect(job.if).toMatch(/^always\(\) &&/);
    expect(job.if).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(job.if).toContain("github.actor != 'dependabot[bot]'");
  });

  test('is the only job with write access, and only pull-requests', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(job.permissions).toEqual({ contents: 'read', actions: 'read', 'pull-requests': 'write' });
    for (const [id, other] of Object.entries(workflow.jobs)) {
      if (id !== 'pr-comment') expect(other.permissions).toBeUndefined();
    }
  });

  test('installs nothing, keeps no credentials, never gives the token to the script', () => {
    const checkout = steps.find((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
    expect(checkout.with['persist-credentials']).toBe(false);
    for (const s of steps) {
      expect(String(s.run || '')).not.toMatch(/npm (ci|install)|npx /);
      if (String(s.run || '').includes('ci-pr-comment.js')) expect(Object.values(s.env || {}).join(' ')).not.toContain('github.token');
    }
  });

  test('every step after checkout is best effort', () => {
    for (const s of steps.slice(1)) expect(s['continue-on-error']).toBe(true);
  });

  test('the post step looks for the same marker as the script', () => {
    const post = steps.find((s) => String(s.run || '').includes('issues/comments'));
    expect(post.run).toContain(MARKER);
  });

  test("the post step leaves the comment alone when the run's commit is no longer the PR's head", () => {
    const post = steps.find((s) => String(s.run || '').includes('issues/comments'));
    expect(post.env.SHA).toBe('${{ github.event.pull_request.head.sha }}');
    const guard = post.run.indexOf('if [ "$head" != "$SHA" ]');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(post.run.indexOf('issues/comments'));
    expect(post.run).toMatch(/pulls\/\$PR" --jq \.head\.sha/);
  });
});
