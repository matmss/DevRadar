const path = require('path');
const { defineFeature, loadFeature } = require('jest-cucumber');
const { device, element, by, waitFor, expect } = require('detox');

const { DEVICE_LOCATION, E2E_USER_LOGIN } = require('./support/e2e-config');
const seed = require('./support/seed');
const {
  SCREEN_TIMEOUT_MS,
  restoreEmulatorSettings,
  setDeviceLocation,
  launchSignedIn,
  waitForMap,
  search,
  openNearbyList,
  rowId,
  expectRow,
} = require('./support/app');

const feature = loadFeature(path.join(__dirname, 'profile.feature'));

// Another developer nearby, so a search that leaves me out still shows that it ran.
const OTHER_LOGIN = 'e2e-react-dev';
// The device position as read may differ in the last decimals on some devices; the app sends it
// as read (spec R9), so the stored profile is compared to about 10 m.
const POSITION_TOLERANCE = 0.0001;

/** @param {string} list - e.g. "ReactJS, Go" */
const techsIn = (list) => list.split(',').map((tech) => tech.trim()).filter(Boolean);

/** Fails the step with `message` unless `condition` holds (Detox's `expect` is for elements). */
function check(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * Scrolls the "Meu perfil" form until element `id` is visible: the keyboard may cover the lower
 * half, and a step may have scrolled down before.
 */
async function bringIntoView(id) {
  try {
    await expect(element(by.id(id))).toBeVisible();
    return;
  } catch (err) {
    // not visible yet
  }
  try {
    await waitFor(element(by.id(id))).toBeVisible().whileElement(by.id('my-profile-screen')).scroll(150, 'down');
  } catch (err) {
    await waitFor(element(by.id(id))).toBeVisible().whileElement(by.id('my-profile-screen')).scroll(150, 'up');
  }
}

async function tapInForm(id) {
  await bringIntoView(id);
  await element(by.id(id)).tap();
}

/**
 * Closes the software keyboard before tapping something low in the form, which it may cover
 * (Salvar on a phone-sized screen). Taps the tech counter: plain text near the top of the form, so
 * the form's ScrollView (keyboardShouldPersistTaps="handled") dismisses the keyboard and nothing
 * else happens. Harmless with the keyboard closed.
 */
async function dismissKeyboard() {
  await bringIntoView('profile-tech-count');
  await element(by.id('profile-tech-count')).tap();
}

/**
 * Opens "Meu perfil" from the map's header and waits for the form with a location: the saved one
 * (edit), or the device position (registration reads it at once; a slow first fix is retried as a
 * user would).
 */
async function openMyProfile() {
  await element(by.id('my-profile-button')).tap();
  await waitFor(element(by.id('profile-save'))).toExist().withTimeout(SCREEN_TIMEOUT_MS);
  const deadline = Date.now() + SCREEN_TIMEOUT_MS;
  for (;;) {
    try {
      await waitFor(element(by.id('profile-location-value'))).toExist().withTimeout(5000);
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
    }
    await setDeviceLocation();
    try {
      await expect(element(by.id('profile-location-retry'))).toExist();
      await tapInForm('profile-location-retry');
    } catch (err) {
      // still reading
    }
  }
}

/** @param {'button' | 'return key'} how */
async function addTech(text, how) {
  await bringIntoView('profile-tech-input');
  await element(by.id('profile-tech-input')).replaceText(text);
  if (how === 'button') {
    await tapInForm('profile-tech-add');
  } else {
    await element(by.id('profile-tech-input')).tapReturnKey();
  }
}

/** The chips' texts, in order, read by their index testIDs. */
async function chipTexts() {
  const texts = [];
  for (let index = 0; index <= 30; index++) {
    let attributes;
    try {
      attributes = await element(by.id(`profile-tech-chip-${index}`)).getAttributes();
    } catch (err) {
      break;
    }
    texts.push(attributes.text);
  }
  return texts;
}

/** Each chip by its index, with its text and its remove control's label, then the counter. */
async function expectChips(techs) {
  for (const [index, tech] of techs.entries()) {
    await expect(element(by.id(`profile-tech-chip-${index}`))).toHaveText(tech);
    await expect(element(by.id(`profile-tech-remove-${index}`))).toHaveLabel(`Remover ${tech}`);
  }
  await expect(element(by.id(`profile-tech-chip-${techs.length}`))).not.toExist();
  await expect(element(by.id('profile-tech-count'))).toHaveText(`${techs.length} de 30 techs`);
}

async function removeChip(tech) {
  const index = (await chipTexts()).indexOf(tech);
  check(index >= 0, `No chip "${tech}"`);
  await expect(element(by.id(`profile-tech-remove-${index}`))).toHaveLabel(`Remover ${tech}`);
  await tapInForm(`profile-tech-remove-${index}`);
}

async function expectProfileText(text) {
  await waitFor(element(by.text(text))).toExist().withTimeout(15000);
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

/** My own profile as the backend stores it (GET /devs/me), required to exist. */
async function myProfile() {
  const dev = await seed.ownProfile(E2E_USER_LOGIN);
  check(dev, 'I have no profile');
  return dev;
}

async function expectStoredProfile(techs) {
  const dev = await myProfile();
  check(JSON.stringify(dev.techs) === JSON.stringify(techs), `Stored techs ${JSON.stringify(dev.techs)}, expected ${JSON.stringify(techs)}`);
  const [longitude, latitude] = dev.location.coordinates;
  check(Math.abs(latitude - DEVICE_LOCATION.latitude) < POSITION_TOLERANCE
    && Math.abs(longitude - DEVICE_LOCATION.longitude) < POSITION_TOLERANCE,
  `Stored at ${latitude}, ${longitude}, not at the device location`);
}

async function expectNoProfile() {
  check((await seed.ownProfile(E2E_USER_LOGIN)) === null, 'A profile was stored');
}

async function otherDeveloper() {
  const devs = await seed.searchNearby(['ReactJS']);
  const dev = devs.find((candidate) => candidate.github_username === OTHER_LOGIN);
  check(dev, `Seeding failed: ${OTHER_LOGIN} is not found nearby`);
  return dev;
}

defineFeature(feature, (test) => {
  // My profile's _id once a step found my row: still checkable after the profile is deleted.
  let myDevId = null;

  beforeEach(async () => {
    myDevId = null;
    await seed.resetBackend();
  });

  afterAll(() => {
    restoreEmulatorSettings();
  });

  const iHaveNoProfile = (given) => {
    given('I have no profile', async () => {
      await expectNoProfile();
    });
  };
  const iHaveAProfile = (given) => {
    given(/^I have a profile with the techs "(.*)"$/, async (list) => {
      await seed.seedDeveloper({ login: E2E_USER_LOGIN, techs: techsIn(list), ...DEVICE_LOCATION });
      await myProfile();
    });
  };
  const signedInOnTheMap = (and) => {
    and('the app is signed in on the map', async () => {
      await launchSignedIn();
      await waitForMap();
    });
  };
  const openIt = (when) => {
    when('I open "Meu perfil"', async () => {
      await openMyProfile();
    });
  };
  const addWithButton = (step) => {
    step(/^I add the tech "(.*)" with the "Adicionar" button$/, async (text) => {
      await addTech(text, 'button');
    });
  };
  const tapSave = (step) => {
    step('I tap the save button', async () => {
      await dismissKeyboard();
      await tapInForm('profile-save');
    });
  };
  const screenSays = (step) => {
    step(/^the profile screen says "(.*)"$/, async (text) => {
      await expectProfileText(text);
    });
  };
  const saveReads = (step) => {
    step(/^the save button reads "(.*)"$/, async (label) => {
      await expect(element(by.id('profile-save'))).toHaveLabel(label);
    });
  };
  const chipsAre = (step) => {
    step(/^the chips are "(.*)"$/, async (list) => {
      await expectChips(techsIn(list));
    });
  };
  const storedWith = (step) => {
    step(/^my profile is stored with the techs "(.*)" at the device location$/, async (list) => {
      await expectStoredProfile(techsIn(list));
    });
  };
  const backAndSearch = (step) => {
    step(/^I go back to the map and search "(.*)" in the nearby devs list$/, async (techs) => {
      await goBackToMap();
      await openNearbyList();
      await search(techs);
    });
  };
  const myRowAppears = (step) => {
    step('my row appears in the list', async () => {
      const dev = await myProfile();
      myDevId = dev._id;
      await expectRow(dev);
    });
  };
  // The no-profile banner (spec AC-2): existence, since the iOS keyboard may cover the bottom of the
  // map screen after a search.
  const bannerShown = (step) => {
    step('the no-profile banner is shown', async () => {
      await waitFor(element(by.id('profile-banner'))).toExist().withTimeout(15000);
      await expect(element(by.id('profile-banner-create'))).toHaveLabel('Criar perfil');
      await expect(element(by.id('profile-banner-dismiss'))).toHaveLabel('Agora não');
    });
  };
  const bannerNotShown = (step) => {
    step('the no-profile banner is not shown', async () => {
      // Used after a search answered or a save: the app's own profile read (sent at sign-in) has
      // answered by then; the hold covers a slow answer, so "not shown" is not just "not read yet".
      await new Promise((resolve) => { setTimeout(resolve, 1500); });
      await expect(element(by.id('profile-banner'))).not.toExist();
    });
  };
  const otherRowAppears = (step) => {
    step("the other developer's row appears in the list", async () => {
      await expectRow(await otherDeveloper());
    });
  };
  const otherDeveloperNearby = (step) => {
    step('a developer matching "ReactJS" exists within 10km', async () => {
      await seed.seedDeveloper({ login: OTHER_LOGIN, techs: ['ReactJS'] });
      await otherDeveloper();
    });
  };
  const tapDelete = (step) => {
    step('I tap "Excluir meu perfil"', async () => {
      await tapInForm('profile-delete');
    });
  };
  const confirmationShown = (step) => {
    step('the delete confirmation is shown', async () => {
      await waitFor(element(by.id('profile-delete-confirmation'))).toExist().withTimeout(10000);
      await expect(element(by.id('profile-delete-confirm'))).toHaveLabel('Confirmar exclusão');
      await expect(element(by.id('profile-delete-cancel'))).toHaveLabel('Cancelar');
      await expect(element(by.id('profile-delete'))).not.toExist();
    });
  };
  const stillNoProfile = (step) => {
    step('I still have no profile', async () => {
      await expectNoProfile();
    });
  };

  test('Registering from the device location makes me appear in a search', ({ given, and, when, then }) => {
    iHaveNoProfile(given);
    signedInOnTheMap(and);
    bannerShown(and);
    openIt(when);
    addWithButton(and);
    tapSave(and);
    screenSays(then);
    saveReads(and);
    storedWith(and);
    backAndSearch(when);
    myRowAppears(then);
    bannerNotShown(and);
  });

  test('Adding a chip with the return key and removing another updates my profile', ({ given, and, when, then }) => {
    iHaveAProfile(given);
    otherDeveloperNearby(and);
    signedInOnTheMap(and);
    openIt(when);
    chipsAre(then);
    when(/^I add the tech "(.*)" with the return key$/, async (text) => {
      await addTech(text, 'return key');
    });
    and(/^I remove the chip "(.*)"$/, async (tech) => {
      await removeChip(tech);
    });
    chipsAre(then);
    tapSave(when);
    screenSays(then);
    storedWith(and);
    backAndSearch(when);
    otherRowAppears(then);
    and('my row is not in the list', async () => {
      // The other row proves the search answered; mine no longer matches "ReactJS".
      await expect(element(by.id(rowId(await myProfile())))).not.toExist();
    });
    when(/^I search "(.*)"$/, async (techs) => {
      await search(techs);
    });
    myRowAppears(then);
  });

  test('Deleting my profile with the confirmation removes my row and brings the banner back', ({ given, and, when, then }) => {
    iHaveAProfile(given);
    otherDeveloperNearby(and);
    signedInOnTheMap(and);
    when(/^I search "(.*)" in the nearby devs list$/, async (techs) => {
      await openNearbyList();
      await search(techs);
    });
    myRowAppears(then);
    bannerNotShown(and);
    openIt(when);
    tapDelete(and);
    confirmationShown(then);
    and('I still have a profile', async () => {
      await myProfile();
    });
    when('I confirm the delete', async () => {
      await tapInForm('profile-delete-confirm');
    });
    screenSays(then);
    saveReads(and);
    chipsAre(and);
    stillNoProfile(and);
    when('I go back to the map', async () => {
      await goBackToMap();
    });
    otherRowAppears(then);
    and('my former row is not in the list', async () => {
      check(myDevId, 'My row was never seen');
      // Removed by the app itself, without a new search (spec AC-30).
      await waitFor(element(by.id(`nearby-item-${myDevId}`))).not.toExist().withTimeout(5000);
    });
    bannerShown(and);
  });

  test('Cancelling the delete confirmation keeps my profile', ({ given, and, when, then }) => {
    iHaveAProfile(given);
    signedInOnTheMap(and);
    openIt(when);
    tapDelete(and);
    confirmationShown(then);
    when('I cancel the delete', async () => {
      await tapInForm('profile-delete-cancel');
    });
    then('the delete confirmation is not shown', async () => {
      await expect(element(by.id('profile-delete-confirmation'))).not.toExist();
      await bringIntoView('profile-delete');
    });
    saveReads(and);
    chipsAre(and);
    storedWith(and);
  });

  test('Saving without techs sends nothing', ({ given, and, when, then }) => {
    iHaveNoProfile(given);
    signedInOnTheMap(and);
    openIt(when);
    tapSave(and);
    screenSays(then);
    stillNoProfile(and);
  });

  test('A profile deleted elsewhere turns "Atualizar" into registration with my chips kept', ({ given, and, when, then }) => {
    iHaveAProfile(given);
    signedInOnTheMap(and);
    openIt(when);
    and('my profile is deleted elsewhere', async () => {
      await expect(element(by.id('profile-save'))).toHaveLabel('Atualizar');
      await seed.deleteOwnProfile(E2E_USER_LOGIN);
    });
    addWithButton(and);
    tapSave(and);
    screenSays(then);
    saveReads(and);
    chipsAre(and);
    stillNoProfile(and);
  });

  test('A comma-separated entry becomes several chips and a duplicate is refused', ({ given, and, when, then }) => {
    iHaveNoProfile(given);
    signedInOnTheMap(and);
    openIt(when);
    addWithButton(and);
    chipsAre(then);
    addWithButton(when);
    screenSays(then);
    chipsAre(and);
    and('the tech field is empty', async () => {
      const { text } = await element(by.id('profile-tech-input')).getAttributes();
      check(!text, `The tech field holds "${text}"`);
    });
  });
});
