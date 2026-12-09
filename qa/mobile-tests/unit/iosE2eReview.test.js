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

// QA-IOS-5 (Low), re-check of the QA-IOS-3 fix: .detoxrc.js and the README now call
//   DETOX_IOS_DEVICE "the iOS simulator's name" ("It must be a simulator that exists: `xcrun simctl
//   list devices available` lists them"; README: "any other existing simulator"), and the build's
//   `-destination "platform=iOS Simulator,name=<value>"` does select by name. But Detox's device query
//   is still `{ type: <value> }`, which Detox 20.51.4 turns into `applesimutils --list --byType <value>`
//   (SimulatorQuery.js, SimulatorAllocDriver._queryDevices): a DEVICE TYPE. Any simulator whose name
//   is not also a device type name (a renamed or second simulator, e.g. "iPhone 17 (E2E)", which
//   `simctl list devices available` lists) builds fine and then fails `detox test` with "Failed to find
//   a device by type". Only the default names, where name == type, work. The build and the test must
//   pick the simulator by the same attribute.
describe('QA-IOS-5: the iOS build destination and the Detox device query pick the same simulator', () => {
  const CONFIG = path.resolve(__dirname, '../.detoxrc.js');

  function loadConfig(device) {
    const saved = process.env.DETOX_IOS_DEVICE;
    process.env.DETOX_IOS_DEVICE = device;
    try {
      let config;
      jest.isolateModules(() => {
        config = require(CONFIG); // eslint-disable-line global-require
      });
      return config;
    } finally {
      if (saved === undefined) delete process.env.DETOX_IOS_DEVICE;
      else process.env.DETOX_IOS_DEVICE = saved;
    }
  }

  it.each(['iPhone 17', 'iPhone 17 (E2E)'])('DETOX_IOS_DEVICE=%s', (device) => {
    const config = loadConfig(device);
    const iosApp = config.apps[config.configurations['ios.sim.debug'].app];
    const query = config.devices[config.configurations['ios.sim.debug'].device].device;
    const destination = iosApp.build.match(/-destination "platform=iOS Simulator,(name|id)=([^"]+)"/);
    expect(destination).not.toBeNull();
    const [, by, value] = destination;
    expect(value).toBe(device);
    // xcodebuild's name= is Detox's `name`, its id= is Detox's `id`.
    expect({ query }).toEqual({ query: { [by]: value } });
  });
});
