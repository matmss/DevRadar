// QA, mobile E2E on iOS review (branch test/mobile-e2e-ios), @regression @P3.
//
// QA-IOS-1 (Low): Detox writes its artifacts to `./artifacts` (qa/mobile-tests/artifacts/<config>.<time>/)
//   unless `--artifacts-location` is given; only `npm run test:ci` points them at the ignored
//   qa/reports/mobile. The README's own commands (`--record-logs all --loglevel trace` on Android, and
//   any `--record-logs` run on iOS) therefore leave `detox.log` and, on iOS, `device.log` in
//   qa/mobile-tests/artifacts/. The README says both hold the E2E session token in plain text (iOS logs
//   `setting new value <token> for key e2eSessionToken` at debug level, and Detox's device log is a
//   `log stream --level debug`), yet that directory is not git-ignored: a `git add -A` or
//   `git add qa/` commits the token-bearing logs. The tokens die with the run's backend, but the README
//   asks not to publish these logs, and a commit to this repository publishes them.
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '../../..');

/** True when git would ignore `relativePath` (relative to the repository root). */
function isIgnored(relativePath) {
  try {
    execFileSync('git', ['check-ignore', '-q', '--no-index', relativePath], { cwd: REPO_ROOT, stdio: 'ignore' });
    return true;
  } catch (err) {
    if (err.status === 1) return false; // not ignored
    throw err;
  }
}

describe('QA-IOS-1: Detox log artifacts holding the E2E session token are never committed', () => {
  // Detox's default artifacts folder name: <configuration>.<ISO date with the colons kept>.
  const RUN_DIR = 'qa/mobile-tests/artifacts/ios.sim.debug.2026-12-08 10:00:00Z';

  it.each([
    ['the iOS device log', `${RUN_DIR}/device.log`],
    ['the Detox log', `${RUN_DIR}/detox.log`],
    ['the Detox trace', `${RUN_DIR}/detox.trace.json`],
    ['an Android run\'s Detox log', 'qa/mobile-tests/artifacts/android.emu.debug.2026-12-08 10:00:00Z/detox.log'],
  ])('%s in the default artifacts folder is git-ignored', (_what, file) => {
    expect({ file, ignored: isIgnored(file) }).toEqual({ file, ignored: true });
  });

  it('as is the folder test:ci writes to (control)', () => {
    expect(isIgnored('qa/reports/mobile/ios.sim.debug.2026-12-08 10:00:00Z/device.log')).toBe(true);
  });
});
