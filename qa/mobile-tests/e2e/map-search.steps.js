const path = require('path');
const { execFileSync } = require('child_process');
const { defineFeature, loadFeature } = require('jest-cucumber');
const { device, element, by, waitFor, expect } = require('detox');

const { DEVICE_LOCATION, E2E_USER_LOGIN, E2E_TOKEN_ARG } = require('./support/e2e-config');
const seed = require('./support/seed');

const feature = loadFeature(path.join(__dirname, 'map-search.feature'));

const APP_ID = 'com.matmss.mobile';
const LOCATION_PERMISSIONS = ['android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION'];
// A debug build's first screen waits for Metro's bundle; later ones for the backend and the map.
const SCREEN_TIMEOUT_MS = 60000;

/** adb against the device Detox allocated. */
function adb(...args) {
  execFileSync('adb', ['-s', device.id, ...args], { stdio: 'ignore' });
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

// device.launchApp has timed out under host contention (BUG-009); a second attempt absorbs one
// transient failure, two in a row fail the scenario.
async function launchAppWithRetry(launchOpts, attempts = 2) {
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
 * Launches the app signed in as the E2E user (a session token in the launch arguments, read only by
 * an E2E build), at the test location, with the location permission `granted` or not.
 */
async function launchSignedIn({ granted = true } = {}) {
  await device.terminateApp().catch(() => {});
  await device.setLocation(DEVICE_LOCATION.latitude, DEVICE_LOCATION.longitude);
  const token = await seed.sessionTokenFor(E2E_USER_LOGIN);
  await launchAppWithRetry({
    newInstance: true,
    ...locationPermission(granted),
    launchArgs: { [E2E_TOKEN_ARG]: token },
  });
}

async function waitForMap() {
  await waitFor(element(by.id('map-view'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS);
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
 * Taps the marker of a developer seeded at the device's position: the map is centered there, so the
 * marker sits just above the map's center (its anchor is the bottom middle of the 54 dp avatar).
 */
async function tapMarkerAtCenter() {
  const { width, height } = await element(by.id('map-view')).getAttributes();
  const density = device.getPlatform() === 'android' ? await screenDensity() : 1;
  await element(by.id('map-view')).tap({ x: width / density / 2, y: height / density / 2 - 27 });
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

  test('Without a session token the app shows the sign-in screen', ({ given, then, and }) => {
    given('the app is launched without a session token', async () => {
      // A fresh install: no stored session, and no launch argument.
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
    given('a developer marker is visible on the map', async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'], ...DEVICE_LOCATION });
      await launchSignedIn();
      await waitForMap();
      await search('ReactJS');
      await expectMarkers(await seed.searchNearby(['ReactJS']));
    });

    when('I tap the marker', async () => {
      await tapMarkerAtCenter();
    });

    then("a callout should display the developer's name, bio and techs", async () => {
      await waitFor(element(by.id('callout-name'))).toExist().withTimeout(10000);
      await expect(element(by.id('callout-name'))).toHaveText('E2E e2e-react-dev');
      await expect(element(by.id('callout-techs'))).toHaveText('ReactJS');
      await expect(element(by.id('callout-bio'))).toExist();
    });
  });

  test('Tapping the callout opens the GitHub profile', ({ given, when, then }) => {
    given("a developer's callout is open", async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'], ...DEVICE_LOCATION });
      await launchSignedIn();
      await waitForMap();
      await search('ReactJS');
      await expectMarkers(await seed.searchNearby(['ReactJS']));
      await tapMarkerAtCenter();
      await waitFor(element(by.id('callout-name'))).toExist().withTimeout(10000);
    });

    when('I tap the callout', async () => {
      // Google Maps draws the callout as an info window (a bitmap): tap where it is, just above
      // the marker.
      const { width, height } = await element(by.id('map-view')).getAttributes();
      const density = device.getPlatform() === 'android' ? await screenDensity() : 1;
      await element(by.id('map-view')).tap({ x: width / density / 2, y: height / density / 2 - 54 - 40 });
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
      await waitFor(element(by.id('location-error'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS);
      await expect(element(by.id('sign-out-button'))).toBeVisible();
    });

    and('the app should explain that location is needed, with a retry', async () => {
      await expect(element(by.id('location-retry-button'))).toBeVisible();
      await expect(element(by.id('map-view'))).not.toExist();
    });
  });
});
