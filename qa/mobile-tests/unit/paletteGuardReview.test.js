// QA review of spec 15's mobile palette guard (dev/tests/mobile/theme.test.js), fix round 2026-12-25.
// The user decided (2026-12-25, spec section 11 Q4) that the guard must also catch numeric
// spellings of the old purples, and of the brand tokens outside src/theme.js.
//
// The guard keeps its helpers inside its own test file, so these tests run it as it is: each one
// copies dev/mobile's src/, App.js and Jest config plus the guard into a scratch tree, plants one
// line, runs the guard there with dev/mobile's Jest and reads the per-test results.
//
// QA-PAL-6: React Native reads a numeric colour as 0xRRGGBBAA (@react-native/normalize-colors),
// so 0x5b2db3ff, or its decimal value, IS #5B2DB3. The guard looks for 0xAARRGGBB (which React
// Native draws as another colour) and misses the spelling the app would actually draw.
// QA-PAL-7: the decimal spellings match inside decimal fractions, so an ordinary coordinate
// (-23.146537 contains 146537 = 0x023c69, the secondary token) fails the guard.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const normalizeColor = require('@react-native/normalize-colors');

const REPO = path.resolve(__dirname, '../../..');
const MOBILE_DIR = path.join(REPO, 'dev/mobile');
const GUARD = path.join(REPO, 'dev/tests/mobile/theme.test.js');
const JEST = path.join(MOBILE_DIR, 'node_modules/jest/bin/jest.js');

const NO_PURPLE = 'has no purple of the old palette left, in any spelling (NFR-P3, AC-14)';
const ONE_SOURCE = 'writes the token values nowhere but src/theme.js, in any spelling (AC-16)';

jest.setTimeout(180000);

const scratchDirs = [];
afterAll(() => scratchDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

/**
 * Runs DEV's guard on a copy of dev/mobile with `plant` applied to it.
 * @param {(mobileDir: string) => void} plant
 * @returns {Record<string, string>} guard test title -> 'passed' | 'failed'
 */
function runGuardWith(plant) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pal-'));
  scratchDirs.push(root);
  const mobile = path.join(root, 'dev/mobile');
  const tests = path.join(root, 'dev/tests/mobile');
  fs.mkdirSync(tests, { recursive: true });
  fs.mkdirSync(mobile, { recursive: true });
  fs.cpSync(path.join(MOBILE_DIR, 'src'), path.join(mobile, 'src'), { recursive: true });
  ['App.js', 'jest.config.js', 'babel.config.js', 'package.json', 'app.json'].forEach((name) =>
    fs.copyFileSync(path.join(MOBILE_DIR, name), path.join(mobile, name)));
  fs.symlinkSync(path.join(MOBILE_DIR, 'node_modules'), path.join(mobile, 'node_modules'));
  fs.copyFileSync(GUARD, path.join(tests, 'theme.test.js'));
  plant(mobile);

  const output = path.join(root, 'result.json');
  const env = { ...process.env, CI: 'true' };
  delete env.JEST_WORKER_ID;
  const run = spawnSync(process.execPath, [JEST, '--ci', '--json', `--outputFile=${output}`, 'theme.test.js'], {
    cwd: mobile, env, encoding: 'utf8',
  });
  if (!fs.existsSync(output)) throw new Error(`the guard did not run:\n${run.stdout}\n${run.stderr}`);
  const results = JSON.parse(fs.readFileSync(output, 'utf8')).testResults.flatMap((file) => file.assertionResults);
  return Object.fromEntries(results.map((result) => [result.title, result.status]));
}

/** Replaces the chip remove control's colour (TechChips.js) with `value`. */
const chipRemoveColour = (value) => (mobile) => {
  const file = path.join(mobile, 'src/components/TechChips.js');
  const text = fs.readFileSync(file, 'utf8');
  const from = 'color: colors.secondary,';
  if (!text.includes(from)) throw new Error(`TechChips.js no longer has "${from}"`);
  fs.writeFileSync(file, text.replace(from, `color: ${value},`));
};

const hex = (value) => `0x${(value >>> 0).toString(16).padStart(8, '0')}`;

describe('spec 15 mobile palette guard, QA review of the 2026-12-25 fix round', () => {
  it('premise: React Native reads a numeric colour as 0xRRGGBBAA, not 0xAARRGGBB', () => {
    expect(hex(normalizeColor('#5B2DB3'))).toBe('0x5b2db3ff');
    expect(hex(normalizeColor(0x5b2db3ff))).toBe(hex(normalizeColor('#5B2DB3')));
    expect(hex(normalizeColor(1529721855))).toBe(hex(normalizeColor('#5B2DB3')));
    // What the guard looks for is another colour on React Native (#FF5B2D at alpha 0xB3).
    expect(hex(normalizeColor(0xff5b2db3))).not.toBe(hex(normalizeColor('#5B2DB3')));
  });

  it('control: the guard passes on the real tree and fails on a planted hex purple', () => {
    expect(runGuardWith(() => {})[NO_PURPLE]).toBe('passed');
    expect(runGuardWith(chipRemoveColour("'#5B2DB3'"))[NO_PURPLE]).toBe('failed');
  });

  it('QA-PAL-6: fails on an old purple written as React Native\'s number 0xRRGGBBAA (0x5b2db3ff)', () => {
    expect(runGuardWith(chipRemoveColour('0x5b2db3ff'))[NO_PURPLE]).toBe('failed');
  });

  it('QA-PAL-6: fails on that number in decimal (1529721855 = #5B2DB3 on React Native)', () => {
    expect(runGuardWith(chipRemoveColour(String(0x5b2db3ff)))[NO_PURPLE]).toBe('failed');
  });

  it('QA-PAL-6: fails on a brand token outside src/theme.js as 0xRRGGBBAA (0x023c69ff)', () => {
    expect(runGuardWith(chipRemoveColour('0x023c69ff'))[ONE_SOURCE]).toBe('failed');
  });

  it('QA-PAL-7: does not fail on an ordinary coordinate in src/ (-23.146537)', () => {
    const results = runGuardWith((mobile) => fs.writeFileSync(
      path.join(mobile, 'src/fixtures.js'),
      'export const SAO_PAULO = { latitude: -23.146537, longitude: -46.633308 };\n',
    ));
    expect(results[ONE_SOURCE]).toBe('passed');
  });
});
