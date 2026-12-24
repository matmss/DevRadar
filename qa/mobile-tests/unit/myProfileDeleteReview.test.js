// QA, spec 14 PR 2 review ("Meu perfil" delivery 2: delete, the no-profile banner, the map
// refresh; spec dev/docs/14-mobile-profile-spec.md). DEV's own tests are
// dev/tests/mobile/pages/MyProfile.test.js, MainProfile.test.js, ProfileContext.test.js and
// routes.test.js; these cover what they don't.
//
// QA-MP2-1: a DELETE /devs/me answered with a 2xx that is not the API's 204 (a proxy's or portal's
//   HTML page) is shown as "Perfil excluído": the banner comes back and my entry leaves the map,
//   while the server still holds my profile (and my position) for everyone. AC-21 is "204, or 404
//   dev_not_found"; AC-22 says anything else is the error. Create and update already refuse a
//   success that holds no dev (writeOwnProfile's unexpectedAnswer); delete does not.
// QA-MP2-2: "Meu perfil" reopened while the previous screen's delete is still in flight. Its own
//   GET /devs/me can be read by the server before the delete commits. Answered before the delete:
//   the screen shows the edit form of a deleted profile while the map's banner says I have none.
//   Answered after it: it reports "registered" over the newer delete (the banner is gone for the
//   session while I have no profile). ProfileProvider's own first read drops an answer older than
//   a report; MyProfile's read has no such guard (spec section 10: banner, screen and map agree).
// QA-MP2-3: a device read in flight (the user tapped "Usar minha localização atual" in edit mode)
//   when the delete succeeds: the registration form never reads the position. The old read is
//   dropped, and the new one is skipped because a read is still "in flight". The form is left with
//   no location and no read running (R9: a new registration reads the device position; DEV's own
//   rule after a delete).
//
// Real MyProfile, ProfileProvider and api service (a fake HTTP adapter that models the server's
// state); expo-location, the session token and useSession are mocked, as in DEV's tests.
import React, { useState } from 'react';
import TestRenderer, { act } from 'react-test-renderer';

jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
jest.mock('../../../dev/mobile/src/services/session', () => ({ getToken: jest.fn() }));
const mockSession = { signOut: jest.fn(), state: { user: { github_id: 1, github_username: 'octocat' } } };
jest.mock('../../../dev/mobile/src/SessionContext', () => ({ useSession: () => mockSession }));

const Location = require('expo-location');
const { AccessibilityInfo, AppState } = require('react-native');
const { getToken } = require('../../../dev/mobile/src/services/session');
const { default: api, setUnauthorizedHandler } = require('../../../dev/mobile/src/services/api');
const {
  ProfileProvider, useMapProfile, useProfileState, OWN_PROFILE,
} = require('../../../dev/mobile/src/ProfileContext');
const { default: MyProfile } = require('../../../dev/mobile/src/pages/MyProfile');

const USER = { github_id: 1, github_username: 'octocat' };
const GRANTED = { granted: true, status: 'granted', canAskAgain: true };
const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const SAVED = {
  _id: 'me',
  github_id: 1,
  github_username: 'octocat',
  techs: ['ReactJS', 'Go'],
  location: { type: 'Point', coordinates: [-46.7, -23.6] },
};
const NO_PROFILE = [404, { error: 'Developer not found', code: 'dev_not_found', details: [] }];

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

// --- Fake backend ------------------------------------------------------------------------------
let backend;
let requests;
function installBackend() {
  api.defaults.adapter = async (config) => {
    const key = `${config.method.toUpperCase()} ${config.url}`;
    requests.push(key);
    const handler = backend[key];
    if (!handler) throw Object.assign(new Error(`unexpected ${key}`), { config });
    const [status, data, headers = {}] = await handler();
    const response = { status, statusText: String(status), headers, config, data };
    if (status >= 400) throw Object.assign(new Error(`Request failed with status code ${status}`), { config, response });
    return response;
  };
}

// --- Rendering ---------------------------------------------------------------------------------
let profileState;
let mapState;
function StateProbe() {
  profileState = useProfileState().ownProfile;
  mapState = useMapProfile();
  return null;
}

let renderer;
let showScreen;
let screenKey = 0;
/** "Meu perfil" as the stack shows it: opened (a new instance each time) and left. */
function Host() {
  const [shown, setShown] = useState(true);
  showScreen = setShown;
  return shown ? <MyProfile key={screenKey} /> : null;
}

const flush = async () => {
  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
};

async function mountApp() {
  await act(async () => {
    renderer = TestRenderer.create(
      <ProfileProvider session={USER}><StateProbe /><Host /></ProfileProvider>,
      { createNodeMock: (element) => ({ testID: element.props.testID }) },
    );
  });
  await flush();
}
async function leaveScreen() {
  await act(async () => { showScreen(false); });
}
async function reopenScreen() {
  screenKey += 1;
  await act(async () => { showScreen(true); });
  await flush();
}
const byTestId = (testID) => renderer.root.findAll((node) => node.props.testID === testID && typeof node.type === 'string');
const has = (testID) => byTestId(testID).length > 0;
const text = (testID) => {
  const [node] = byTestId(testID);
  if (!node) return undefined;
  const { children } = node.props;
  return Array.isArray(children) ? children.join('') : children;
};
function pressable(testID) {
  const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
  if (found.length === 0) throw new Error(`Nothing to press with testID ${testID}`);
  return found[found.length - 1];
}
async function press(testID) {
  const node = pressable(testID);
  if (node.props.disabled) throw new Error(`${testID} is disabled`);
  await act(async () => { node.props.onPress(); });
  await flush();
}
const saveLabel = () => pressable('profile-save').props.accessibilityLabel;
const announcedTexts = () => AccessibilityInfo.announceForAccessibilityWithOptions.mock.calls.map(([m]) => m);

describe('spec 14 PR 2 review: delete, banner and screen agreement', () => {
  let warn;
  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    [
      Location.requestForegroundPermissionsAsync,
      Location.getForegroundPermissionsAsync,
      Location.getCurrentPositionAsync,
      AppState.addEventListener,
      AccessibilityInfo.announceForAccessibilityWithOptions,
      AccessibilityInfo.sendAccessibilityEvent,
    ].forEach((mock) => mock.mockReset());
    Location.requestForegroundPermissionsAsync.mockResolvedValue(GRANTED);
    Location.getForegroundPermissionsAsync.mockResolvedValue(GRANTED);
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    AppState.addEventListener.mockImplementation(() => ({ remove: jest.fn() }));
    getToken.mockReturnValue('token-1');
    setUnauthorizedHandler(jest.fn());
    requests = [];
    screenKey = 0;
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    setUnauthorizedHandler(null);
    warn.mockRestore();
  });

  describe('QA-MP2-1: a delete answered with something other than 204 or 404 dev_not_found', () => {
    it.each([
      ['a proxy or portal page (200, HTML)', [200, '<html><body>Welcome to the hotel Wi-Fi</body></html>', { 'content-type': 'text/html' }]],
      ['an empty 200 from a proxy', [200, '']],
    ])('AC-21/AC-22: %s is not "Perfil excluído": the profile stays and the delete error shows', async (_name, answer) => {
      backend = {
        'GET /devs/me': () => [200, SAVED],
        'DELETE /devs/me': () => answer,
      };
      installBackend();
      await mountApp();
      expect(saveLabel()).toBe('Atualizar');
      await press('profile-delete');
      await press('profile-delete-confirm');

      // AC-22: the confirmation closes, my profile is still shown, the delete error appears.
      expect(announcedTexts()).not.toContain('Perfil excluído');
      expect(text('profile-error')).toBe('Não foi possível excluir o perfil, tente novamente.');
      expect(saveLabel()).toBe('Atualizar');
      // The map and the banner must not learn a delete the API never confirmed.
      expect(profileState.status).toBe(OWN_PROFILE.REGISTERED);
      expect(mapState.bannerVisible).toBe(false);
      expect(mapState.profileChange).toBeNull();
    });
  });

  describe('QA-MP2-2: "Meu perfil" reopened while the previous screen\'s delete is in flight', () => {
    // The server: my profile until the delete commits. GET /devs/me reads the state when the server
    // handles it (here: when the request is sent); its answer can travel back later.
    let stored;
    let pendingGets;
    let deleteRequest;
    beforeEach(() => {
      stored = SAVED;
      pendingGets = [];
      deleteRequest = null;
      backend = {
        'GET /devs/me': () => {
          const answer = stored ? [200, stored] : NO_PROFILE;
          const reply = deferred();
          pendingGets.push(() => reply.resolve(answer));
          return reply.promise;
        },
        'DELETE /devs/me': () => {
          deleteRequest = deferred();
          return deleteRequest.promise;
        },
      };
      installBackend();
    });
    async function answerGets() {
      const due = pendingGets.splice(0);
      await act(async () => { due.forEach((answer) => answer()); });
      await flush();
    }
    async function commitDelete() {
      stored = null;
      await act(async () => { deleteRequest.resolve([204, '']); });
      await flush();
    }
    async function deleteThenReopen() {
      await mountApp();
      await answerGets();
      expect(saveLabel()).toBe('Atualizar');
      await press('profile-delete');
      await press('profile-delete-confirm');
      expect(deleteRequest).not.toBeNull();
      // Back to the map (the delete still in flight), then "Meu perfil" again.
      await leaveScreen();
      await reopenScreen();
    }
    /** Once everything answered: the banner and the screen tell the server's state (no profile). */
    async function expectAgreement() {
      await answerGets();
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
      expect(mapState.bannerVisible).toBe(true);
      expect(saveLabel()).toBe('Salvar');
      expect(has('profile-delete')).toBe(false);
    }

    it('section 10: its GET answered before the delete: the screen must not keep the deleted profile\'s edit form while the banner says I have none', async () => {
      await deleteThenReopen();
      await answerGets();
      await commitDelete();
      await expectAgreement();
    });

    it('section 10: its GET answered after the delete: the older read must not bring "registered" back over the delete', async () => {
      await deleteThenReopen();
      await commitDelete();
      await expectAgreement();
    });

    it('AC-3, the same race on a create: an older "no profile" read answered after "Perfil criado" must not bring the banner back', async () => {
      stored = null;
      let createRequest = null;
      backend['POST /devs'] = () => {
        createRequest = deferred();
        return createRequest.promise;
      };
      await mountApp();
      await answerGets();
      expect(saveLabel()).toBe('Salvar');
      await act(async () => { byTestId('profile-tech-input')[0].props.onChangeText('ReactJS'); });
      await press('profile-tech-add');
      expect(text('profile-location-value')).toMatch(/^Sua posição atual/);
      await press('profile-save');
      expect(createRequest).not.toBeNull();
      await leaveScreen();
      await reopenScreen();

      const created = { ...SAVED, techs: ['ReactJS'], location: { type: 'Point', coordinates: [-46.6333, -23.5505] } };
      stored = created;
      await act(async () => { createRequest.resolve([201, created]); });
      await flush();
      await answerGets();
      await answerGets();
      expect(profileState.status).toBe(OWN_PROFILE.REGISTERED);
      expect(mapState.bannerVisible).toBe(false);
      expect(saveLabel()).toBe('Atualizar');
    });
  });

  describe('QA-MP2-3: a device read in flight when the delete succeeds', () => {
    it('R9: the registration form after the delete still gets the device position', async () => {
      backend = {
        'GET /devs/me': () => [200, SAVED],
        'DELETE /devs/me': () => [204, ''],
      };
      installBackend();
      await mountApp();
      expect(saveLabel()).toBe('Atualizar');
      // "Usar minha localização atual" in edit mode: the read takes a while (cold fix).
      const slowRead = deferred();
      Location.getCurrentPositionAsync.mockReturnValueOnce(slowRead.promise);
      await press('profile-location-device');
      expect(has('profile-location-loading')).toBe(true);
      await press('profile-delete');
      await press('profile-delete-confirm');
      expect(announcedTexts()).toContain('Perfil excluído');
      expect(saveLabel()).toBe('Salvar');

      // The slow read answers; any read the form started after the delete answers at once.
      await act(async () => { slowRead.resolve(POSITION); });
      await flush();
      expect(text('profile-location-value')).toMatch(/^Sua posição atual/);
    });
  });
});
