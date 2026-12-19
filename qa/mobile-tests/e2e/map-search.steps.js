const path = require('path');
const { execFileSync } = require('child_process');
const { defineFeature, loadFeature } = require('jest-cucumber');
const { device, element, by, waitFor, expect } = require('detox');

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
  // Android writes app-ops to disk with a delay: an emulator stopped soon after the run would
  // boot with the mock location still allowed. Save them now.
  attempt('app-ops on disk', () => adb('shell', 'appops', 'write-settings'));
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
 * The testID that finds developer `dev`'s marker. On iOS (new architecture) the Marker's own
 * testID stays on a React view outside the window, MapKit shows the marker's children: the avatar
 * Image carries `avatar-<_id>` (BUG-018). On Android Google Maps draws the marker (BUG-017).
 */
function markerId(dev) {
  return device.getPlatform() === 'ios' ? `avatar-${dev._id}` : `marker-${dev._id}`;
}

/** Waits until every developer in `devs` has a marker on the map. */
async function expectMarkers(devs) {
  // react-native-maps keeps marker views attached but invisible (Google Maps draws them), so a
  // marker can only be found, not checked for visibility.
  for (const dev of devs) {
    await waitFor(element(by.id(markerId(dev)))).toExist().withTimeout(15000);
  }
}

/**
 * Taps the marker of developer `dev`. On iOS (Apple Maps) the marker's content is a view: it is
 * tapped by its avatar's testID. On Android Google Maps draws it (BUG-017), so the developer must
 * be seeded at the device's position: the map is centered there, and the marker sits just above
 * the map's center (its anchor is the bottom middle of the 54 dp avatar).
 */
async function tapMarker(dev) {
  if (device.getPlatform() === 'ios') {
    await element(by.id(markerId(dev))).tap();
    return;
  }
  const { width, height } = await mapSize();
  await element(by.id('map-view')).tap({ x: width / 2, y: height / 2 - 27 });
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

/** The testID of developer `dev`'s row in the list (a real view on both platforms, BUG-017). */
function rowId(dev) {
  return `nearby-item-${dev._id}`;
}

/** Waits until developer `dev`'s row is on screen. */
async function expectRow(dev) {
  await waitFor(element(by.id(rowId(dev)))).toBeVisible().withTimeout(15000);
}

/** The developer `login` as GET /search answers it for `techs`. */
async function nearbyDeveloper(login, techs) {
  const devs = await seed.searchNearby(techs);
  const dev = devs.find((candidate) => candidate.github_username === login);
  if (!dev) throw new Error(`Seeding failed: ${login} is not found nearby for ${techs.join(',')}`);
  return dev;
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
      // A fresh install and no launch argument. On iOS the Keychain (where expo-secure-store keeps
      // the session) outlives the reinstall; the app removes that session on the first launch after
      // an install (BUG-019, fixed), so no Keychain reset is needed.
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
      await expect(element(by.id(markerId(goDevs[0])))).not.toExist();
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
        // Apple Maps shows the callout's content as views (the Callout's own testID is not in the
        // window, BUG-018): tap its name.
        await element(by.id('callout-name')).tap();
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
      await waitFor(element(by.id(markerId(created)))).toExist().withTimeout(15000);
    });
  });

  /** Signed in on the map, then the list view: the start of every @nearby-list scenario. */
  async function launchWithNearbyList() {
    await launchSignedIn();
    await waitForMap();
    await openNearbyList();
  }

  test('Searching by tech shows matching nearby developers in the list', ({ given, and, when, then }) => {
    let expected;

    given('developers matching "ReactJS" exist within 10km', async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'] });
      await seed.seedDeveloper({ login: 'e2e-go-dev', techs: ['Go'] });
      expected = await seed.searchNearby(['ReactJS']);
      if (expected.length !== 1) throw new Error(`Seeding failed: ${expected.length} ReactJS developers nearby`);
    });

    and('the app is signed in with the nearby devs list open', async () => {
      await launchWithNearbyList();
    });

    when('I enter "ReactJS" in the search field and tap search', async () => {
      await search('ReactJS');
    });

    then('rows for the matching developers should appear in the list', async () => {
      for (const dev of expected) await expectRow(dev);
      await expect(element(by.id('search-error'))).not.toExist();
      await expect(element(by.id('nearby-list-empty'))).not.toExist();
      const goDev = await nearbyDeveloper('e2e-go-dev', ['Go']);
      await expect(element(by.id(rowId(goDev)))).not.toExist();
    });
  });

  /** Seeds e2e-react-dev, searches "ReactJS" from the list view and waits for its row. */
  async function reactDevInList() {
    await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'] });
    await launchWithNearbyList();
    await search('ReactJS');
    const dev = await nearbyDeveloper('e2e-react-dev', ['ReactJS']);
    await expectRow(dev);
    return dev;
  }

  test("A list row shows the developer's name and techs", ({ given, then }) => {
    let dev;

    given('a developer matching "ReactJS" is in the nearby devs list', async () => {
      dev = await reactDevInList();
    });

    then("the row should show the developer's name and techs", async () => {
      await expect(element(by.id(`nearby-item-name-${dev._id}`))).toHaveText('E2E e2e-react-dev');
      await expect(element(by.id(`nearby-item-techs-${dev._id}`))).toHaveText('ReactJS');
      await expect(element(by.id(`nearby-item-profile-${dev._id}`))).toBeVisible();
      await expect(element(by.id(`nearby-item-no-profile-${dev._id}`))).not.toExist();
    });
  });

  test("Tapping a row's profile action opens the GitHub profile", ({ given, when, then, and }) => {
    let dev;

    given('a developer matching "ReactJS" is in the nearby devs list', async () => {
      dev = await reactDevInList();
    });

    when("I tap the row's profile action", async () => {
      await element(by.id(`nearby-item-profile-${dev._id}`)).tap();
    });

    then('the app should navigate to the Profile screen', async () => {
      await waitFor(element(by.id('profile-webview'))).toBeVisible().withTimeout(15000);
    });

    and("the Profile screen should load the developer's GitHub profile in a WebView", async () => {
      // As for the callout: the WebView's URL is not exposed to Detox on Android; Profile.js only
      // renders it for a valid GitHub login (dev/tests/mobile/pages/Profile.test.js checks the URL).
      await expect(element(by.id('profile-webview'))).toBeVisible();
    });
  });

  test('A live "new-dev" event adds a row without re-searching', ({ given, when, then }) => {
    let created;

    given('I have an active search for techs "ReactJS" from the nearby devs list', async () => {
      await launchWithNearbyList();
      await search('ReactJS');
      // The search answered (empty): the app subscribed to live updates for this region.
      await expect(element(by.id('search-error'))).not.toExist();
      await expect(element(by.id('nearby-list-empty'))).toBeVisible();
    });

    when('a new developer matching "ReactJS" registers within 10km', async () => {
      // Give the socket handshake time to finish before the push.
      await new Promise((resolve) => setTimeout(resolve, 3000));
      created = await seed.registerDeveloperViaApi({ login: 'e2e-live-dev', techs: ['ReactJS'] });
    });

    then('a new row should appear in the list without me tapping search again', async () => {
      await expectRow(created);
      await expect(element(by.id('nearby-list-empty'))).not.toExist();
    });
  });

  test('The list says so when no developer matches', ({ given, and, then, when }) => {
    given('a developer matching "ReactJS" exists within 10km', async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'] });
    });

    and('the app is signed in with the nearby devs list open', async () => {
      await launchWithNearbyList();
    });

    then('the list should say that no developer was found', async () => {
      // Before any search too (spec Q3).
      await expect(element(by.id('nearby-list-empty'))).toBeVisible();
    });

    when('I enter "Cobol" in the search field and tap search', async () => {
      await search('Cobol');
    });

    then('the list should still say that no developer was found', async () => {
      await expect(element(by.id('search-error'))).not.toExist();
      await expect(element(by.id('nearby-list-empty'))).toBeVisible();
      await expect(element(by.text('Nenhum dev encontrado por aqui. Tente outras techs ou outra região.'))).toBeVisible();
      const reactDev = await nearbyDeveloper('e2e-react-dev', ['ReactJS']);
      await expect(element(by.id(rowId(reactDev)))).not.toExist();
    });
  });

  test('A developer whose GitHub login was displaced has no profile action', ({ given, and, when, then }) => {
    let dev;

    given('a developer with a displaced GitHub login and techs "ReactJS" exists within 10km', async () => {
      const login = await seed.seedDisplacedDeveloper({ techs: ['ReactJS'] });
      dev = await nearbyDeveloper(login, ['ReactJS']);
    });

    and('the app is signed in with the nearby devs list open', async () => {
      await launchWithNearbyList();
    });

    when('I enter "ReactJS" in the search field and tap search', async () => {
      await search('ReactJS');
    });

    then('the developer\'s row should say "Perfil do GitHub indisponível"', async () => {
      await expectRow(dev);
      await expect(element(by.id(`nearby-item-no-profile-${dev._id}`))).toHaveText('Perfil do GitHub indisponível');
    });

    and('the row should have no profile action', async () => {
      await expect(element(by.id(`nearby-item-profile-${dev._id}`))).not.toExist();
      // Tapping the row itself opens nothing (spec Q4).
      await element(by.id(rowId(dev))).tap();
      await expect(element(by.id('profile-webview'))).not.toExist();
      await expect(element(by.id('nearby-list'))).toBeVisible();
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
      await waitFor(element(by.id('location-error'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS);
      await expect(element(by.id('sign-out-button'))).toBeVisible();
    });

    and('the app should explain that location is needed, with a retry', async () => {
      await expect(element(by.id('location-retry-button'))).toBeVisible();
      await expect(element(by.id('map-view'))).not.toExist();
    });
  });
});
