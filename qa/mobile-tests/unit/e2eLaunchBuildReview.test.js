// QA, mobile E2E sign-in review (branch test/mobile-e2e-sign-in): native and harness checks that a
// JS test cannot run, made on the checked-in sources (like dev/tests/mobile/config.test.js).
//
// QA-E2E-1 (Android side): `BuildConfig.E2E_LAUNCH_ARGS` is set in defaultConfig from the build's
//   EXPO_PUBLIC_E2E, so it applies to EVERY build type, release included: one stray
//   `export EXPO_PUBLIC_E2E=1` in the shell of a `./gradlew assembleRelease` / `bundleRelease` turns
//   both gates on (the JS one comes from the same variable). MainActivity is exported (launcher), so
//   in such a release any app on the device can start it with
//   `--es e2eSessionToken <its own token>` and the user is silently signed in to another account.
//   build.gradle's comment "False in every other build, release builds included" and config.test.js's
//   "Set in defaultConfig only, so no build type (release included) turns it on" say otherwise.
// QA-E2E-2: MainActivity.onCreate captures the launch token on EVERY onCreate. When Android re-creates
//   the activity (process killed in the background and restored from Recents, "Don't keep
//   activities", a configuration change not in android:configChanges), getIntent() is the ORIGINAL
//   launch intent with its extras, so the token of the first launch is captured again and the fresh JS
//   (or the next JS reload) adopts it: a user who tapped "Sair" is signed back in (AC3).
// QA-E2E-5: the Detox steps change emulator-wide settings (error/ANR dialogs hidden, mock location
//   allowed for the shell, gps/network replaced by test providers) and never restore them; Detox boots
//   the AVD writable (no `readonly`), so they persist in the developer's Pixel_6a_API_34 AVD after
//   the run: app crash dialogs stay hidden in later manual testing, the location stays at Sao Paulo.
const fs = require('fs');
const path = require('path');

const MOBILE_DIR = path.resolve(__dirname, '../../../dev/mobile');
const ANDROID_SRC = path.join(MOBILE_DIR, 'android/app/src/main/java/com/matmss/mobile');
const MOBILE_TESTS_DIR = path.resolve(__dirname, '..');

const read = (file) => fs.readFileSync(file, 'utf8');

/** The `{ ... }` body that follows the first match of `opener` in `text` (brace matched), or null. */
function block(text, opener) {
  const match = opener.exec(text);
  if (!match) return null;
  let depth = 0;
  for (let i = text.indexOf('{', match.index); i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return text.slice(text.indexOf('{', match.index) + 1, i);
  }
  return null;
}

/** Drops // and /* *\/ comments, so a comment never satisfies a check. */
function code(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

describe('QA-E2E-1: a release build can never turn the launch-token path on', () => {
  it('the release build type pins E2E_LAUNCH_ARGS to false (or only the debug build type sets it)', () => {
    const gradle = code(read(path.join(MOBILE_DIR, 'android/app/build.gradle')));
    const defaultConfig = block(gradle, /defaultConfig\s*\{/);
    const buildTypes = block(gradle, /buildTypes\s*\{/);
    const release = block(buildTypes, /\brelease\s*\{/);
    const debug = block(buildTypes, /\bdebug\s*\{/);
    expect(defaultConfig).not.toBeNull();
    expect(release).not.toBeNull();

    const field = /buildConfigField\s*\(?\s*["']boolean["']\s*,\s*["']E2E_LAUNCH_ARGS["']\s*,\s*([^\n)]+)/;
    const releasePinnedFalse = /^["']false["']\s*$/.test(((release.match(field) || [])[1] || '').trim());
    const onlyInDebug = !field.test(defaultConfig) && !field.test(release) && field.test(debug || '');

    expect({ releasePinnedFalse, onlyInDebug }).not.toEqual({ releasePinnedFalse: false, onlyInDebug: false });
  });
});

describe('QA-E2E-2: a re-created activity does not capture the first launch token again', () => {
  it('MainActivity captures the launch token only on a fresh launch, never on re-creation or a Recents relaunch', () => {
    const activity = code(read(path.join(ANDROID_SRC, 'MainActivity.kt')));
    const launchArgs = code(read(path.join(ANDROID_SRC, 'E2ELaunchArgs.kt')));
    const onCreate = block(activity, /override\s+fun\s+onCreate\s*\(/);
    expect(onCreate).toContain('E2ELaunchArgs.capture(');

    // Re-creation after process death or a config change: savedInstanceState is non-null and
    // getIntent() is the original launch intent. It must not reach capture's extras read.
    const captureCall = onCreate.slice(0, onCreate.indexOf('E2ELaunchArgs.capture(') + 200);
    const guardsSavedState = /savedInstanceState\s*==\s*null|savedInstanceState\s*!=\s*null/.test(captureCall)
      || /E2ELaunchArgs\.capture\([^)]*savedInstanceState/.test(onCreate);
    expect(guardsSavedState).toBe(true);

    // A relaunch from Recents after the task's process died re-delivers the original intent too,
    // marked FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY.
    expect(`${activity}\n${launchArgs}`).toMatch(/FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY/);
  });
});

// The steps' emulator helpers live in e2e/support/app.js since spec 14 (shared by every steps file;
// moved unchanged from map-search.steps.js).
const EMULATOR_HELPERS = 'e2e/support/app.js';

describe('QA-E2E-5: a Detox run leaves no emulator-wide test settings behind', () => {
  it('the emulator is booted read-only, or the steps restore what they change', () => {
    const detoxrc = require(path.join(MOBILE_TESTS_DIR, '.detoxrc.js'));
    const readonly = detoxrc.devices.emulator.readonly === true;

    const steps = code(read(path.join(MOBILE_TESTS_DIR, EMULATOR_HELPERS)));
    const changes = {
      errorDialogs: /'hide_error_dialogs',\s*'1'/.test(steps),
      anrDialogs: /'anr_show_background',\s*'0'/.test(steps),
      mockLocationAppop: /'android:mock_location',\s*'allow'/.test(steps),
      testProviders: /'add-test-provider'/.test(steps),
    };
    const restores = {
      errorDialogs: /'hide_error_dialogs'[^\n]*'0'|'delete',\s*'global',\s*'hide_error_dialogs'/.test(steps),
      anrDialogs: /'anr_show_background'[^\n]*'1'|'delete',\s*'secure',\s*'anr_show_background'/.test(steps),
      mockLocationAppop: /'android:mock_location',\s*'(default|deny|ignore)'/.test(steps),
      testProviders: /'remove-test-provider'/.test(steps),
    };
    const leftBehind = Object.keys(changes).filter((key) => changes[key] && !restores[key]);

    expect(readonly || leftBehind.length === 0 ? [] : leftBehind).toEqual([]);
  });

  it('the restored mock location permission is written to disk at once', () => {
    // app-ops are saved lazily: without write-settings an emulator stopped right after the run
    // boots with mock locations still allowed for the shell.
    const steps = code(read(path.join(MOBILE_TESTS_DIR, EMULATOR_HELPERS)));
    const restoreBody = steps.slice(steps.indexOf('function restoreEmulatorSettings'));
    const resetAt = restoreBody.search(/'android:mock_location',\s*'default'/);
    const writeAt = restoreBody.search(/'appops',\s*'write-settings'/);
    expect(resetAt).toBeGreaterThan(-1);
    expect(writeAt).toBeGreaterThan(resetAt);
  });
});
