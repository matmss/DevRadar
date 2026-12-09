const path = require('path');
const { execFileSync } = require('child_process');
const { defineFeature, loadFeature } = require('jest-cucumber');
const { device, element, by, waitFor, expect, system } = require('detox');

const { DEVICE_LOCATION, E2E_USER_LOGIN, E2E_TOKEN_ARG } = require('./support/e2e-config');
const seed = require('./support/seed');

// @markers scenarios cannot pass on Android (see the feature file); E2E_ANDROID_MARKERS=1 runs them
// anyway, e.g. with a real GOOGLE_MAPS_API_KEY build to investigate BUG-016.
const ANDROID = String(process.env.DETOX_CONFIGURATION || '').startsWith('android');
const feature = loadFeature(path.join(__dirname, 'map-search.feature'), {
  tagFilter: ANDROID && process.env.E2E_ANDROID_MARKERS !== '1' ? 'not @markers' : undefined,
});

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

// The iOS location alert's buttons ("Don't Allow" has a typographic apostrophe, U+2019).
const IOS_ALLOW_LOCATION = 'Allow While Using App';
const IOS_DENY_LOCATION = `Don${String.fromCharCode(0x2019)}t Allow`;

/**
 * iOS only: answers the system's location alert if one is up. Detox sets the permission through
 * `simctl privacy` before the launch, which normally means no alert; on 2026-12-08 (iOS 26.3
 * simulator, a heavily loaded host) the alert still showed once over the map, and it covers the
 * app for every later step. An alert that is not there costs one failed system query.
 * @param {boolean} allow
 */
async function answerLocationAlert(allow) {
  if (device.getPlatform() !== 'ios') return;
  const button = system.element(by.system.label(allow ? IOS_ALLOW_LOCATION : IOS_DENY_LOCATION));
  try {
    await expect(button).toExist();
  } catch (err) {
    return; // no alert
  }
  await button.tap();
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
      await answerLocationAlert(true); // an iOS alert over the map would block the next steps
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
    }
    await answerLocationAlert(true);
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

/** Waits until every developer in `devs` has a marker on the map. */
async function expectMarkers(devs) {
  // react-native-maps keeps marker views attached but invisible (Google Maps draws them), so a
  // marker can only be found, not checked for visibility.
  for (const dev of devs) {
    await waitFor(element(by.id(`marker-${dev._id}`))).toExist().withTimeout(15000);
  }
}

/**
 * Taps the marker of developer `dev`. On iOS (Apple Maps) a marker is a view: it is tapped by its
 * testID. On Android Google Maps draws it (BUG-017), so the developer must be seeded at the
 * device's position: the map is centered there, and the marker sits just above the map's center
 * (its anchor is the bottom middle of the 54 dp avatar).
 */
async function tapMarker(dev) {
  if (device.getPlatform() === 'ios') {
    await element(by.id(`marker-${dev._id}`)).tap();
    return;
  }
  const { width, height } = await mapSize();
  await element(by.id('map-view')).tap({ x: width / 2, y: height / 2 - 27 });
}

/**
 * The map's size in the unit tap() takes (points on iOS, dp on Android). getAttributes() answers
 * `frame` in points on iOS, and `width`/`height` in pixels on Android.
 */
async function mapSize() {
  const attributes = await element(by.id('map-view')).getAttributes();
  if (device.getPlatform() === 'ios') return { width: attributes.frame.width, height: attributes.frame.height };
  const density = await screenDensity();
  return { width: attributes.width / density, height: attributes.height / density };
}

/** Android display density (px per dp): getAttributes() answers pixels, tap() takes dp. */
async function screenDensity() {
  const out = execFileSync('adb', ['-s', device.id, 'shell', 'wm', 'density']).toString();
  const dpi = Number((out.match(/Override density: (\d+)/) || out.match(/Physical density: (\d+)/))[1]);
  return dpi / 160;
}

defineFeature(feature, (test) => {
  beforeEach(async () => {
    await seed.resetBackend();
  });

  afterAll(() => {
    restoreEmulatorSettings();
  });

  test('Without a session token the app shows the sign-in screen', ({ given, then, and }) => {
    given('the app is launched without a session token', async () => {
      // A fresh install: no stored session, and no launch argument. On iOS the Keychain (where
      // expo-secure-store keeps the session) outlives an uninstall, so it is reset as well.
      if (device.getPlatform() === 'ios') await device.clearKeychain();
      await launchAppWithRetry({ delete: true, newInstance: true });
    });

    then('the sign-in screen should show "Entrar com GitHub"', async () => {
      await waitFor(element(by.text('Entrar com GitHub'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS);
      await expect(element(by.id('sign-in-button'))).toBeVisible();
    });

    and('the map should not be shown', async () => {
      await expect(element(by.id('map-view'))).not.toExist();
      await expect(element(by.id('sign-out-button'))).not.toExist();
    });
  });

  test('App centers the map on the current device location', ({ given, when, then, and }) => {
    given('location permission is granted', () => {
      // launchSignedIn grants it.
    });

    when('the app launches signed in', async () => {
      await launchSignedIn({ granted: true });
      await waitForMap();
    });

    then("the map should be centered on the device's current coordinates", async () => {
      // The rendered region is not exposed to Detox. Main.js only mounts the map once it has the
      // device position (initialRegion = that position), so a mounted map is the practical proxy.
      await expect(element(by.id('map-view'))).toBeVisible();
      await expect(element(by.id('location-error'))).not.toExist();
    });

    and("the signed-in user's GitHub login should be shown", async () => {
      await expect(element(by.id('signed-in-username'))).toHaveText(E2E_USER_LOGIN);
      await expect(element(by.id('sign-out-button'))).toBeVisible();
    });
  });

  test('Searching by tech shows matching nearby developers as markers', ({ given, and, when, then }) => {
    let expected;

    given('developers matching "ReactJS" exist within 10km', async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'] });
      await seed.seedDeveloper({ login: 'e2e-go-dev', techs: ['Go'] });
      expected = await seed.searchNearby(['ReactJS']);
      if (expected.length !== 1) throw new Error(`Seeding failed: ${expected.length} ReactJS developers nearby`);
    });

    and('the app is signed in on the map', async () => {
      await launchSignedIn();
      await waitForMap();
    });

    when('I enter "ReactJS" in the search field and tap search', async () => {
      await search('ReactJS');
    });

    then('markers for the matching developers should appear on the map', async () => {
      await expectMarkers(expected);
      await expect(element(by.id('search-error'))).not.toExist();
      const goDevs = await seed.searchNearby(['Go']);
      await expect(element(by.id(`marker-${goDevs[0]._id}`))).not.toExist();
    });
  });

  test("Tapping a marker shows the developer's callout details", ({ given, when, then }) => {
    let dev;

    given('a developer marker is visible on the map', async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'], ...DEVICE_LOCATION });
      await launchSignedIn();
      await waitForMap();
      await search('ReactJS');
      [dev] = await seed.searchNearby(['ReactJS']);
      await expectMarkers([dev]);
    });

    when('I tap the marker', async () => {
      await tapMarker(dev);
    });

    then("a callout should display the developer's name, bio and techs", async () => {
      await waitFor(element(by.id('callout-name'))).toExist().withTimeout(10000);
      await expect(element(by.id('callout-name'))).toHaveText('E2E e2e-react-dev');
      await expect(element(by.id('callout-techs'))).toHaveText('ReactJS');
      await expect(element(by.id('callout-bio'))).toExist();
    });
  });

  test('Tapping the callout opens the GitHub profile', ({ given, when, then }) => {
    let dev;

    given("a developer's callout is open", async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'], ...DEVICE_LOCATION });
      await launchSignedIn();
      await waitForMap();
      await search('ReactJS');
      [dev] = await seed.searchNearby(['ReactJS']);
      await expectMarkers([dev]);
      await tapMarker(dev);
      await waitFor(element(by.id('callout-name'))).toExist().withTimeout(10000);
    });

    when('I tap the callout', async () => {
      if (device.getPlatform() === 'ios') {
        // Apple Maps shows the callout as a view: tapped by its testID.
        await element(by.id(`callout-${dev._id}`)).tap();
        return;
      }
      // Google Maps draws the callout as an info window (a bitmap): tap where it is, just above
      // the marker.
      const { width, height } = await mapSize();
      await element(by.id('map-view')).tap({ x: width / 2, y: height / 2 - 54 - 40 });
    });

    then('the app should navigate to the Profile screen', async () => {
      await waitFor(element(by.id('profile-webview'))).toBeVisible().withTimeout(15000);
    });

    then("the Profile screen should load the developer's GitHub profile in a WebView", async () => {
      // The WebView's URL is not exposed to Detox on Android; Profile.js only renders it for a
      // valid GitHub login (dev/tests/mobile/pages/Profile.test.js checks the URL).
      await expect(element(by.id('profile-webview'))).toBeVisible();
    });
  });

  test('A live "new-dev" event adds a marker without re-searching', ({ given, when, then }) => {
    let created;

    given('I have an active search for techs "ReactJS" centered on my region', async () => {
      await launchSignedIn();
      await waitForMap();
      await search('ReactJS');
      // The search answered (empty): the app subscribed to live updates for this region.
      await expect(element(by.id('search-error'))).not.toExist();
    });

    when('a new developer matching "ReactJS" registers within 10km', async () => {
      // Give the socket handshake time to finish before the push.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      created = await seed.registerDeveloperViaApi({ login: 'e2e-live-dev', techs: ['ReactJS'] });
    });

    then('a new marker should appear on the map without me tapping search again', async () => {
      await waitFor(element(by.id(`marker-${created._id}`))).toExist().withTimeout(15000);
    });
  });

  test('Location permission denied', ({ given, when, then, and }) => {
    given('location permission is denied', () => {
      // launchSignedIn denies it.
    });

    when('the app launches signed in', async () => {
      await launchSignedIn({ granted: false });
    });

    then('the app should not crash', async () => {
      try {
        await waitFor(element(by.id('location-error'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS / 2);
      } catch (err) {
        await answerLocationAlert(false); // iOS: an alert despite the revoked permission, see there
        await waitFor(element(by.id('location-error'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS / 2);
      }
      await expect(element(by.id('sign-out-button'))).toBeVisible();
    });

    and('the app should explain that location is needed, with a retry', async () => {
      await expect(element(by.id('location-retry-button'))).toBeVisible();
      await expect(element(by.id('map-view'))).not.toExist();
    });
  });
});
