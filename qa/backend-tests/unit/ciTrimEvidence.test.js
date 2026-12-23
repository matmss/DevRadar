// qa/scripts/ci-trim-evidence.js: the web job's evidence size budget (spec 13, AC-20). Over the
// budget, traces go (Playwright's output dir first, the largest first), screenshots never do.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'ci-trim-evidence.js');
const { trim } = require(SCRIPT);

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ci-trim-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(rel, bytes) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes));
  return file;
}
const exists = (rel) => fs.existsSync(path.join(root, rel));
const KB = 1024;

function layout() {
  write('test-results/a/trace.zip', 300 * KB);
  write('test-results/a/test-failed-1.png', 50 * KB);
  write('test-results/b/trace.zip', 100 * KB);
  write('test-results/b/test-failed-1.png', 50 * KB);
  write('web-html/index.html', 20 * KB);
  write('web-html/data/aaaa.zip', 300 * KB);
  write('web-html/data/bbbb.zip', 100 * KB);
  write('web-html/data/cccc.png', 50 * KB);
}
const dirs = () => [path.join(root, 'test-results'), path.join(root, 'web-html')];

test('within the budget nothing is deleted', () => {
  layout();
  const r = trim(dirs(), 2000 * KB);
  expect(r.removed).toEqual([]);
  expect(r.totalBefore).toBe(970 * KB);
});

test('over the budget the output dir traces go first, largest first, until it fits', () => {
  layout();
  const r = trim(dirs(), 700 * KB);
  expect(r.removed.map((f) => path.relative(root, f.file))).toEqual([path.join('test-results', 'a', 'trace.zip')]);
  expect(r.totalAfter).toBe(670 * KB);
  expect(exists('test-results/b/trace.zip')).toBe(true);
});

test('then the HTML report copies; screenshots and the report itself always stay', () => {
  layout();
  const r = trim(dirs(), 1 * KB);
  expect(r.removed).toHaveLength(4);
  for (const kept of ['test-results/a/test-failed-1.png', 'test-results/b/test-failed-1.png', 'web-html/index.html', 'web-html/data/cccc.png']) {
    expect(exists(kept)).toBe(true);
  }
  for (const gone of ['test-results/a/trace.zip', 'test-results/b/trace.zip', 'web-html/data/aaaa.zip', 'web-html/data/bbbb.zip']) {
    expect(exists(gone)).toBe(false);
  }
});

test('missing directories count as empty', () => {
  expect(trim([path.join(root, 'nope')], 1)).toEqual({ totalBefore: 0, totalAfter: 0, removed: [] });
});

describe('CLI never fails the job', () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  test('deletes over budget and warns', () => {
    layout();
    const r = run('--max-mb', String(700 / 1024), ...dirs());
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^::warning::ci-trim-evidence: .* deleted 1 trace\(s\)/);
  });

  test('within budget: one plain line', () => {
    layout();
    const r = run('--max-mb', '150', ...dirs());
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^ci-trim-evidence: 0\.9 MB .* nothing deleted\n$/);
  });

  test.each([[[]], [['--max-mb', 'x', 'dir']], [['dir']]])('bad arguments %j: a warning, exit 0', (args) => {
    const r = run(...args);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('::warning::ci-trim-evidence: usage');
  });
});
