const path = require('path');
const { execFileSync } = require('child_process');
const { defineFeature, loadFeature } = require('jest-cucumber');
const { device, element, by, waitFor, expect } = require('detox');

const { E2E_USER_LOGIN } = require('./support/e2e-config');
const seed = require('./support/seed');
const {
  SCREEN_TIMEOUT_MS,
  restoreEmulatorSettings,
  setLargestTextSize,
  restoreTextSize,
  launchSignedIn,
  waitForMap,
  search,
  openNearbyList,
  goBackToMap,
  rowId,
} = require('./support/app');

const feature = loadFeature(path.join(__dirname, 'large-text.feature'));

// Spec dev/docs/16-map-screen-usability-spec.md R4 and AC-3: targets set from the code. A miss is
// reported with the measurements (spec section 9), not tuned away here.
const BANNER_MAX_SHARE = 0.4;
const MIN_LIST_HEIGHT = 200;
// Rounding between pixels and points / dp.
const TOLERANCE = 1;

/** Fails the step with `message` unless `condition` holds (Detox's `expect` is for elements). */
function check(condition, message) {
  if (!condition) throw new Error(message);
}

/** Android display density (px per dp): getAttributes() answers pixels there. */
let density = null;
function screenDensity() {
  if (density === null) {
    const out = execFileSync('adb', ['-s', device.id, 'shell', 'wm', 'density']).toString();
    const dpi = Number((out.match(/Override density: (\d+)/) || out.match(/Physical density: (\d+)/))[1]);
    density = dpi / 160;
  }
  return density;
}

/** Element `id`'s height in points (iOS) or dp (Android). */
async function heightOf(id) {
  const attributes = await element(by.id(id)).getAttributes();
  if (device.getPlatform() === 'ios') return attributes.frame.height;
  return attributes.height / screenDensity();
}

/** Logs a measurement for the PR (spec section 9: report, do not tune). */
function report(what, values) {
  const text = Object.entries(values).map(([key, value]) => `${key} ${Math.round(value * 10) / 10}`).join(', ');
  console.log(`[large-text ${device.getPlatform()}] ${what}: ${text}`);
}

/** A screenshot in Detox's artifacts (with --take-screenshots manual or all), for the PR. */
async function screenshot(name) {
  try {
    await device.takeScreenshot(`large-text-${name}`);
  } catch (err) {
    console.warn(`Could not take the screenshot ${name}: ${err.message}`);
  }
}

/** Scrolls `scrollId` until `id` is visible, down first, then up. */
async function reach(id, scrollId, step = 60) {
  try {
    await expect(element(by.id(id))).toBeVisible();
    return;
  } catch (err) {
    // not visible yet
  }
  try {
    await waitFor(element(by.id(id))).toBeVisible().whileElement(by.id(scrollId)).scroll(step, 'down');
  } catch (err) {
    await waitFor(element(by.id(id))).toBeVisible().whileElement(by.id(scrollId)).scroll(step, 'up');
  }
}

defineFeature(feature, (test) => {
  beforeEach(async () => {
    await seed.resetBackend();
  });

  // Always, also after a failed scenario: the text size and the emulator settings are device-wide.
  afterAll(() => {
    restoreTextSize();
    restoreEmulatorSettings();
  });

  const largestText = (given) => {
    given('the largest text size is set on the device', () => {
      // Before the launch: launchSignedIn starts a new instance, which reads it.
      setLargestTextSize();
    });
  };

  test("At the largest text the banner's actions and a row's profile action can be reached", ({ given, and, then, when }) => {
    let dev;

    largestText(given);

    and('a developer matching "ReactJS" exists within 10km', async () => {
      await seed.seedDeveloper({ login: 'e2e-react-dev', techs: ['ReactJS'] });
      [dev] = (await seed.searchNearby(['ReactJS'])).filter((candidate) => candidate.github_username === 'e2e-react-dev');
      check(dev, 'Seeding failed: e2e-react-dev is not found nearby');
    });

    and('the app is signed in with the nearby devs list open', async () => {
      await launchSignedIn();
      await waitForMap();
      await openNearbyList();
    });

    then('the no-profile banner takes at most 40% of the map screen', async () => {
      await waitFor(element(by.id('profile-banner'))).toBeVisible(1).withTimeout(15000);
      await screenshot('banner');
      // The map screen below the header is the map area (its overlay fills it) plus the banner.
      const banner = await heightOf('profile-banner');
      const mapArea = await heightOf('map-overlay');
      const share = banner / (banner + mapArea);
      report('banner', { banner, mapArea, screen: banner + mapArea, sharePercent: share * 100 });
      check(banner <= BANNER_MAX_SHARE * (banner + mapArea) + TOLERANCE,
        `The banner is ${banner} of ${banner + mapArea} (${Math.round(share * 100)}%), more than 40%`);
    });

    and('the banner\'s "Criar perfil" and "Agora não" can be reached', async () => {
      await reach('profile-banner-dismiss', 'profile-banner-scroll');
      await expect(element(by.id('profile-banner-dismiss'))).toBeVisible();
      await reach('profile-banner-create', 'profile-banner-scroll');
      await expect(element(by.id('profile-banner-create'))).toBeVisible();
      await expect(element(by.id('profile-banner-text'))).toExist();
    });

    when('I enter "ReactJS" in the search field and tap search', async () => {
      await search('ReactJS');
    });

    then('the list shows at least 200 points of rows', async () => {
      await waitFor(element(by.id(rowId(dev)))).toBeVisible(1).withTimeout(15000);
      await expect(element(by.id('search-error'))).not.toExist();
      await screenshot('list');
      const list = await heightOf('nearby-list');
      report('list', { list, banner: await heightOf('profile-banner'), mapArea: await heightOf('map-overlay') });
      check(list + TOLERANCE >= MIN_LIST_HEIGHT, `The list's visible area is ${list}, under ${MIN_LIST_HEIGHT}`);
    });

    and("the developer's profile action can be reached by scrolling the list", async () => {
      await reach(`nearby-item-profile-${dev._id}`, 'nearby-list', 100);
      await expect(element(by.id(`nearby-item-profile-${dev._id}`))).toBeVisible();
      await expect(element(by.id(`nearby-item-name-${dev._id}`))).toHaveText('E2E e2e-react-dev');
      await screenshot('row');
    });

    when("I tap the row's profile action", async () => {
      await element(by.id(`nearby-item-profile-${dev._id}`)).tap();
    });

    then('the app should navigate to the Profile screen', async () => {
      await waitFor(element(by.id('profile-webview'))).toBeVisible().withTimeout(15000);
    });
  });

  test('At the largest text "Meu perfil" shows the login and "Sair" signs out', ({ given, and, then, when }) => {
    largestText(given);

    and('the app is signed in on the map', async () => {
      await launchSignedIn();
      await waitForMap();
    });

    then('the header shows "DevRadar", "Meu perfil" and "Sair" without the username', async () => {
      await waitFor(element(by.id('sign-out-button'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS);
      await expect(element(by.id('map-header-title'))).toBeVisible();
      await expect(element(by.id('map-header-title'))).toHaveText('DevRadar');
      await expect(element(by.id('my-profile-button'))).toBeVisible();
      // Above font scale 1.3 the header has no username (R9).
      await expect(element(by.id('signed-in-username'))).not.toExist();
      await screenshot('header');
    });

    when('I tap "Agora não" in the banner', async () => {
      await reach('profile-banner-dismiss', 'profile-banner-scroll');
      await element(by.id('profile-banner-dismiss')).tap();
    });

    then('the no-profile banner is not shown', async () => {
      await waitFor(element(by.id('profile-banner'))).not.toExist().withTimeout(10000);
    });

    when('I tap "Meu perfil" in the header', async () => {
      await element(by.id('my-profile-button')).tap();
    });

    then('"Meu perfil" says "Conectado como e2e-mobile-user"', async () => {
      await waitFor(element(by.id('profile-signed-in-as'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS);
      await expect(element(by.id('profile-signed-in-as'))).toHaveText(`Conectado como ${E2E_USER_LOGIN}`);
      await screenshot('my-profile');
    });

    when('I go back to the map', async () => {
      await goBackToMap();
    });

    and('I tap "Sair" in the header', async () => {
      await element(by.id('sign-out-button')).tap();
    });

    then('the sign-in screen should show "Entrar com GitHub"', async () => {
      await waitFor(element(by.text('Entrar com GitHub'))).toBeVisible().withTimeout(SCREEN_TIMEOUT_MS);
      await expect(element(by.id('map-view'))).not.toExist();
    });
  });
});
