const path = require('path');
const { execFileSync } = require('child_process');
const { defineFeature, loadFeature } = require('jest-cucumber');
const { device, element, by, waitFor, expect } = require('detox');

const { DEVICE_LOCATION, E2E_USER_LOGIN } = require('./support/e2e-config');
const seed = require('./support/seed');
const {
  SCREEN_TIMEOUT_MS,
  restoreEmulatorSettings,
  launchAppWithRetry,
  launchSignedIn,
  waitForMap,
  search,
  openNearbyList,
  rowId,
  expectRow,
} = require('./support/app');

// @markers scenarios cannot pass on Android (see the feature file); E2E_ANDROID_MARKERS=1 runs them
// anyway, e.g. with a real GOOGLE_MAPS_API_KEY build to investigate BUG-016.
const ANDROID = String(process.env.DETOX_CONFIGURATION || '').startsWith('android');
const feature = loadFeature(path.join(__dirname, 'map-search.feature'), {
  tagFilter: ANDROID && process.env.E2E_ANDROID_MARKERS !== '1' ? 'not @markers' : undefined,
});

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

  test('Searching with an empty field asks for a tech, then a valid search fills the list', ({ given, and, when, then }) => {
    given('a developer matching "ReactJS" exists within 10km', async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'] });
    });

    and('the app is signed in with the nearby devs list open', async () => {
      await launchWithNearbyList();
    });

    when('I tap search with an empty search field', async () => {
      await element(by.id('search-input')).replaceText('');
      await element(by.id('search-button')).tap();
    });

    then('the search error should say "Digite pelo menos uma tech para buscar. Ex.: ReactJS"', async () => {
      // The app's own text: the request was never sent, so the server's 400 path (which shows
      // "Não foi possível buscar devs, tente novamente") was not taken.
      await waitFor(element(by.id('search-error'))).toBeVisible().withTimeout(10000);
      await expect(element(by.id('search-error'))).toHaveText('Digite pelo menos uma tech para buscar. Ex.: ReactJS');
      await expect(element(by.id('nearby-list-empty'))).toBeVisible();
    });

    when('I enter "ReactJS" in the search field and tap search', async () => {
      await search('ReactJS');
    });

    then('the search error should not be shown', async () => {
      await waitFor(element(by.id('search-error'))).not.toExist().withTimeout(10000);
    });

    and("the developer's row should appear in the list", async () => {
      await expectRow(await nearbyDeveloper('e2e-react-dev', ['ReactJS']));
      await expect(element(by.id('nearby-list-empty'))).not.toExist();
    });
  });

  test("The keyboard's search key runs the search", ({ given, and, when, then }) => {
    let dev;

    given('a developer matching "ReactJS" exists within 10km', async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'] });
      dev = await nearbyDeveloper('e2e-react-dev', ['ReactJS']);
    });

    and('the app is signed in with the nearby devs list open', async () => {
      await launchWithNearbyList();
    });

    when('I type "ReactJS" in the search field and press the keyboard\'s search key', async () => {
      // typeText taps the field first, so the software keyboard is open; no search-button tap.
      await element(by.id('search-input')).typeText('ReactJS');
      await element(by.id('search-input')).tapReturnKey();
    });

    then("the developer's row should appear in the list", async () => {
      await expectRow(dev);
      await expect(element(by.id('search-error'))).not.toExist();
    });

    when("I tap the row's profile action once", async () => {
      // One tap, no keyboard dismissal by the test: the app closed it with the search (spec 16
      // R17), and the list takes the first tap anyway (keyboardShouldPersistTaps, R18).
      await element(by.id(`nearby-item-profile-${dev._id}`)).tap();
    });

    then('the app should navigate to the Profile screen', async () => {
      await waitFor(element(by.id('profile-webview'))).toBeVisible().withTimeout(15000);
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
