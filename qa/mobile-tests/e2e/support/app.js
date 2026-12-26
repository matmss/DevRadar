/**
 * Launching and driving the app in Detox scenarios, shared by every *.steps.js file (moved here
 * unchanged from map-search.steps.js when profile.steps.js, spec 14, needed the same launch;
 * goBackToMap moved unchanged from profile.steps.js when large-text.steps.js, spec 16, needed it).
 * Each steps file gets its own copy of this module's state (Jest isolates modules per test file),
 * and calls restoreEmulatorSettings() in its own afterAll (large-text.steps.js also
 * restoreTextSize()).
 */
const { execFileSync } = require('child_process');
const { device, element, by, waitFor, expect } = require('detox');

const { DEVICE_LOCATION, E2E_USER_LOGIN, E2E_TOKEN_ARG } = require('./e2e-config');
const seed = require('./seed');

const APP_ID = 'com.matmss.mobile';
const LOCATION_PERMISSIONS = ['android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION'];
// A debug build's first screen waits for Metro's bundle; later ones for the backend and the map.
const SCREEN_TIMEOUT_MS = 60000;

/** adb against the device Detox allocated. */
function adb(...args) {
  execFileSync('adb', ['-s', device.id, ...args], { stdio: 'ignore' });
}

/** adb, answering its output (trimmed). */
function adbOutput(...args) {
  return execFileSync('adb', ['-s', device.id, ...args]).toString().trim();
}

/**
 * Device-wide test settings the steps change (dialogs hidden, mock location for the shell, gps and
 * network test providers). The AVD is the developer's own (booted writable), so they are recorded
 * before the first change and restored after the feature (QA-E2E-5). A run killed before its
 * afterAll leaves them set: README.md "Emulator settings" has the commands to undo them.
 */
let emulatorOriginals = null;

function recordEmulatorSettings() {
  if (emulatorOriginals || device.getPlatform() !== 'android') return;
  emulatorOriginals = {
    hideErrorDialogs: adbOutput('shell', 'settings', 'get', 'global', 'hide_error_dialogs'),
    anrShowBackground: adbOutput('shell', 'settings', 'get', 'secure', 'anr_show_background'),
    // e.g. "MOCK_LOCATION: allow; time=..." or "No operations."
    mockLocation: adbOutput('shell', 'appops', 'get', 'com.android.shell', 'android:mock_location'),
    testProviders: false,
  };
}

function restoreEmulatorSettings() {
  if (!emulatorOriginals) return;
  const original = emulatorOriginals;
  emulatorOriginals = null;
  const attempt = (what, fn) => {
    try {
      fn();
    } catch (err) {
      console.warn(`Could not restore the emulator's ${what}: ${err.message}`);
    }
  };
  attempt('error dialogs setting', () => {
    if (original.hideErrorDialogs === 'null') adb('shell', 'settings', 'delete', 'global', 'hide_error_dialogs');
    else adb('shell', 'settings', 'put', 'global', 'hide_error_dialogs', original.hideErrorDialogs);
  });
  attempt('ANR dialogs setting', () => {
    if (original.anrShowBackground === 'null') adb('shell', 'settings', 'delete', 'secure', 'anr_show_background');
    else adb('shell', 'settings', 'put', 'secure', 'anr_show_background', original.anrShowBackground);
  });
  // The test providers first: removing them needs the shell's mock location permission.
  if (original.testProviders) {
    for (const provider of ['gps', 'network']) {
      attempt(`${provider} test provider`, () => adb('shell', 'cmd', 'location', 'providers', 'remove-test-provider', provider));
    }
  }
  attempt('mock location permission', () => {
    if (!/:\s*allow\b/.test(original.mockLocation)) {
      adb('shell', 'appops', 'set', 'com.android.shell', 'android:mock_location', 'default');
    }
  });
  // Android writes app-ops to disk with a delay: an emulator stopped soon after the run would
  // boot with the mock location still allowed. Save them now.
  attempt('app-ops on disk', () => adb('shell', 'appops', 'write-settings'));
}

/**
 * The device's text size (spec dev/docs/16-map-screen-usability-spec.md 6.2, large-text.feature):
 * "largest text" is Android font scale 2.0 and iOS AX5. Device-wide, like the settings above: the
 * original value is recorded before the first change and restored by restoreTextSize() (called in
 * the feature's afterAll, which also runs after a failed scenario). A run killed before that leaves
 * it set: README.md "Emulator settings" has the commands to undo it.
 */
const LARGEST_TEXT = { android: '2.0', ios: 'accessibility-extra-extra-extra-large' };
// iOS's default text size, for a simulator that reported none.
const IOS_DEFAULT_TEXT = 'large';
let textSizeOriginal = null;

/** xcrun simctl, answering its output (trimmed). */
function simctl(...args) {
  return execFileSync('xcrun', ['simctl', ...args]).toString().trim();
}

/** Sets the largest text size; the app picks it up on its next launch (launchSignedIn). */
function setLargestTextSize() {
  if (device.getPlatform() === 'android') {
    if (textSizeOriginal === null) textSizeOriginal = adbOutput('shell', 'settings', 'get', 'system', 'font_scale');
    adb('shell', 'settings', 'put', 'system', 'font_scale', LARGEST_TEXT.android);
  } else {
    if (textSizeOriginal === null) textSizeOriginal = simctl('ui', device.id, 'content_size');
    simctl('ui', device.id, 'content_size', LARGEST_TEXT.ios);
  }
}

/** Puts back the text size recorded by setLargestTextSize(), if it changed it. Never throws. */
function restoreTextSize() {
  if (textSizeOriginal === null) return;
  const original = textSizeOriginal;
  textSizeOriginal = null;
  try {
    if (device.getPlatform() === 'android') {
      if (original === 'null' || original === '') adb('shell', 'settings', 'delete', 'system', 'font_scale');
      else adb('shell', 'settings', 'put', 'system', 'font_scale', original);
    } else {
      const known = /^(extra-small|small|medium|large|extra-large|extra-extra-large|extra-extra-extra-large|accessibility-[a-z-]+)$/;
      simctl('ui', device.id, 'content_size', known.test(original) ? original : IOS_DEFAULT_TEXT);
    }
  } catch (err) {
    console.warn(`Could not restore the device's text size (${original}): ${err.message}`);
  }
}

/**
 * The location permission the next launch starts with. On Android it is set with `pm` before the
 * launch (Detox's `permissions` launch option is iOS only); denied is also "user fixed", so the app
 * gets a denial without a system dialog Detox could not answer, as after "Don't ask again".
 * @param {boolean} granted
 * @returns {object} launchApp options for iOS
 */
function locationPermission(granted) {
  if (device.getPlatform() === 'android') {
    LOCATION_PERMISSIONS.forEach((permission) => {
      adb('shell', 'pm', 'clear-permission-flags', APP_ID, permission, 'user-fixed', 'user-set');
      adb('shell', 'pm', granted ? 'grant' : 'revoke', APP_ID, permission);
      if (!granted) adb('shell', 'pm', 'set-permission-flags', APP_ID, permission, 'user-fixed', 'user-set');
    });
    return {};
  }
  return { permissions: { location: granted ? 'inuse' : 'never' } };
}

/**
 * On a loaded host the emulator's own System UI stops responding now and then, and Android shows
 * "System UI isn't responding" on top of the app. That dialog takes the window focus, so every
 * Espresso check fails with RootViewWithoutFocusException (seen on 2026-12-08, BUG-009). Test
 * device settings only: hide error/ANR dialogs, and close any that is up before a launch.
 */
function suppressSystemDialogs() {
  if (device.getPlatform() !== 'android') return;
  recordEmulatorSettings();
  adb('shell', 'settings', 'put', 'global', 'hide_error_dialogs', '1');
  adb('shell', 'settings', 'put', 'secure', 'anr_show_background', '0');
  adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.CLOSE_SYSTEM_DIALOGS');
}

// device.launchApp has timed out under host contention (BUG-009); a second attempt absorbs one
// transient failure, two in a row fail the scenario.
async function launchAppWithRetry(launchOpts, attempts = 2) {
  suppressSystemDialogs();
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await device.launchApp(launchOpts);
      return;
    } catch (err) {
      if (attempt === attempts) throw err;
      await device.terminateApp().catch(() => {});
    }
  }
}

/**
 * Puts the device at the test location. On the Android emulator `geo fix` (device.setLocation)
 * only feeds the GPS hardware, and the app asks for Balanced accuracy (Wi-Fi/cell), which Google's
 * fused provider never answers from GPS on an emulator without network location: no position
 * within the app's 15 s (seen on 2026-12-08). So the platform's gps and network providers are
 * replaced by test providers holding the position (shell `cmd location`, test device only), and it
 * is sent again while a scenario waits for the map (a test location goes stale).
 */
async function setDeviceLocation() {
  const { latitude, longitude } = DEVICE_LOCATION;
  if (device.getPlatform() !== 'android') {
    await device.setLocation(latitude, longitude);
    return;
  }
  recordEmulatorSettings();
  emulatorOriginals.testProviders = true;
  adb('shell', 'appops', 'set', 'com.android.shell', 'android:mock_location', 'allow');
  for (const provider of ['gps', 'network']) {
    try {
      adb('shell', 'cmd', 'location', 'providers', 'add-test-provider', provider);
    } catch (err) {
      // already added
    }
    adb('shell', 'cmd', 'location', 'providers', 'set-test-provider-enabled', provider, 'true');
    adb('shell', 'cmd', 'location', 'providers', 'set-test-provider-location', provider,
      '--location', `${latitude},${longitude}`, '--accuracy', '5');
  }
}

/**
 * Launches the app signed in as the E2E user (a session token in the launch arguments, read only by
 * an E2E build), at the test location, with the location permission `granted` or not.
 */
async function launchSignedIn({ granted = true } = {}) {
  await device.terminateApp().catch(() => {});
  await setDeviceLocation();
  const token = await seed.sessionTokenFor(E2E_USER_LOGIN);
  await launchAppWithRetry({
    newInstance: true,
    ...locationPermission(granted),
    launchArgs: { [E2E_TOKEN_ARG]: token },
  });
}

/**
 * Waits for the map, refreshing the test location meanwhile. If the app gave up on the position
 * ("unavailable", e.g. a slow first fix), "Tentar novamente" asks again, as a user would.
 */
async function waitForMap() {
  const deadline = Date.now() + SCREEN_TIMEOUT_MS;
  for (;;) {
    try {
      await waitFor(element(by.id('map-view'))).toBeVisible().withTimeout(5000);
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
    }
    await setDeviceLocation();
    try {
      await expect(element(by.id('location-retry-button'))).toBeVisible();
      await element(by.id('location-retry-button')).tap();
    } catch (err) {
      // still locating
    }
  }
}

async function search(techs) {
  await element(by.id('search-input')).replaceText(techs);
  await element(by.id('search-button')).tap();
}

/**
 * Shows the list view ("Ver lista", dev/docs/12-nearby-list-spec.md). Done before searching, as
 * spec 6.2 asks: the toggle sits at the top (spec D2), but the list then starts empty, so each
 * scenario sees its own search fill it.
 */
async function openNearbyList() {
  await element(by.id('nearby-list-toggle')).tap();
  await waitFor(element(by.id('nearby-list'))).toBeVisible().withTimeout(10000);
}

/**
 * Back from "Meu perfil" to the map screen, in whichever view it was left (map or list: the search
 * field is on screen in both, the map is covered by the list). Android: the system back (a first press may only close the
 * keyboard). iOS: the header's back button. native-stack v7 ignores `headerBackTitleVisible`, and
 * UIKit labels the button with the map's title ("DevRadar") when it fits, else the system "Back"
 * ("Voltar" on a Portuguese simulator); so: those labels, then the navigation bar's only button
 * by its UIKit class ("Meu perfil" has no header buttons of its own), then the edge swipe.
 */
async function goBackToMap() {
  if (device.getPlatform() === 'android') {
    for (let attempt = 0; attempt < 2; attempt++) {
      await device.pressBack();
      try {
        await waitFor(element(by.id('my-profile-screen'))).not.toExist().withTimeout(3000);
        break;
      } catch (err) {
        // the keyboard was open
      }
    }
  } else {
    const backButtons = [
      ...['DevRadar', 'Back', 'Voltar'].map((label) => by.label(label).and(by.traits(['button']))),
      by.type('_UIButtonBarButton'),
    ];
    let back = false;
    for (const matcher of backButtons) {
      try {
        await element(matcher).atIndex(0).tap();
        back = true;
        break;
      } catch (err) {
        // not this one
      }
    }
    if (!back) await element(by.id('my-profile-screen')).swipe('right', 'fast', 0.8, 0.02, 0.5);
  }
  await waitFor(element(by.id('my-profile-screen'))).not.toExist().withTimeout(10000);
  await waitFor(element(by.id('search-input'))).toBeVisible().withTimeout(10000);
}

/** The testID of developer `dev`'s row in the list (a real view on both platforms, BUG-017). */
function rowId(dev) {
  return `nearby-item-${dev._id}`;
}

/** Waits until developer `dev`'s row is on screen. */
async function expectRow(dev) {
  await waitFor(element(by.id(rowId(dev)))).toBeVisible().withTimeout(15000);
}

module.exports = {
  SCREEN_TIMEOUT_MS,
  restoreEmulatorSettings,
  setLargestTextSize,
  restoreTextSize,
  launchAppWithRetry,
  setDeviceLocation,
  launchSignedIn,
  waitForMap,
  search,
  openNearbyList,
  goBackToMap,
  rowId,
  expectRow,
};
