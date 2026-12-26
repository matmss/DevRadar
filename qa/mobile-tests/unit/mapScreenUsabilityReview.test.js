// QA, spec 16 review (map screen usability: large text, keyboard, empty search; spec
// dev/docs/16-map-screen-usability-spec.md). DEV's own tests are
// dev/tests/mobile/pages/MainUsability.test.js and dev/tests/mobile/routes.test.js; these cover
// what they don't.
//
// QA-MS-2: a valid search still in flight when the user runs an empty search. The empty attempt
//   shows "Digite pelo menos uma tech para buscar. Ex.: ReactJS" (R19, AC-17); when the older
//   search then fails, its late failure replaces that message with "Não foi possível buscar devs,
//   tente novamente" (and announces it), although no search was started after the empty attempt
//   (R20: the message clears only when a valid search starts). The user's latest attempt now reads
//   like a network failure, which is what US-5 set out to avoid.
// QA-MS-3: "Meu perfil" says "Conectado como <login>" only once its GET /devs/me answered. While it
//   loads, and when that read fails (the error with "Tentar novamente"), the screen has no
//   `profile-signed-in-as`, so above font scale 1.3 (the header shows no username, R9) nothing on
//   screen says who is signed in. R9: "Meu perfil" shows it at every text size; AC-6.
//
// Real Main, MyProfile, ProfileProvider and api service (a fake HTTP adapter); expo-location, the
// session token and useSession are mocked, as in DEV's tests.
import React from 'react';
import { Dimensions, Keyboard } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
jest.mock('react-native-maps', () => {
  const { View } = require('react-native');
  const Stub = ({ children }) => children || null;
  return { __esModule: true, default: View, Marker: Stub, Callout: Stub };
});
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('socket.io-client', () => {
  const fakeSocket = {
    auth: undefined,
    io: { opts: {} },
    on: jest.fn(),
    off: jest.fn(),
    connect: jest.fn(),
    disconnect: jest.fn(),
  };
  const factory = () => fakeSocket;
  factory.fakeSocket = fakeSocket;
  return { __esModule: true, default: factory };
});
jest.mock('../../../dev/mobile/src/services/session', () => ({ getToken: jest.fn() }));
const mockSession = { signOut: jest.fn(), state: { status: 'signed_in', user: { github_id: 810438, github_username: 'gaearon' } } };
jest.mock('../../../dev/mobile/src/SessionContext', () => ({ useSession: () => mockSession }));

const Location = require('expo-location');
const { AccessibilityInfo } = require('react-native');
const { fakeSocket } = require('socket.io-client').default;
const { getToken } = require('../../../dev/mobile/src/services/session');
const { default: api, setUnauthorizedHandler } = require('../../../dev/mobile/src/services/api');
const { MESSAGES } = require('../../../dev/mobile/src/services/authErrors');
const { ProfileProvider } = require('../../../dev/mobile/src/ProfileContext');
const { default: Main } = require('../../../dev/mobile/src/pages/Main');
const { default: MyProfile } = require('../../../dev/mobile/src/pages/MyProfile');

const USER = { github_id: 810438, github_username: 'gaearon' };
const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const NEEDS_TECH = 'Digite pelo menos uma tech para buscar. Ex.: ReactJS';
const NOT_FOUND = [404, { error: 'Developer not found', code: 'dev_not_found', details: [] }];
const ANA = {
  _id: 'ana',
  github_username: 'ana',
  name: 'Ana',
  bio: '',
  techs: ['ReactJS'],
  location: { type: 'Point', coordinates: [-46.64, -23.56] },
};

// The system font scale, as useWindowDimensions() reads it. Restored after each test.
const DIMENSIONS = { window: Dimensions.get('window'), screen: Dimensions.get('screen') };
function setFontScale(fontScale) {
  act(() => {
    Dimensions.set({ window: { ...DIMENSIONS.window, fontScale }, screen: { ...DIMENSIONS.screen, fontScale } });
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

// --- Fake backend: GET /devs/me and GET /search ---------------------------------------------------
let meAnswer;
let searchAnswer;
let searches;
let meReads;
function installBackend() {
  api.defaults.adapter = async (config) => {
    let answer;
    if (config.url === '/devs/me') {
      meReads += 1;
      answer = await meAnswer();
    } else if (config.url === '/search') {
      searches.push({ ...config.params });
      answer = await searchAnswer(config.params);
    } else throw Object.assign(new Error(`unexpected ${config.url}`), { config });
    const [status, data] = answer;
    const response = { status, statusText: String(status), headers: {}, config, data };
    if (status === 0) throw Object.assign(new Error('Network Error'), { config, code: 'ERR_NETWORK' });
    if (status >= 400) throw Object.assign(new Error(`Request failed with status code ${status}`), { config, response });
    return response;
  };
}

let renderer;
async function flush() {
  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}
async function render(element) {
  await act(async () => {
    renderer = TestRenderer.create(element, { createNodeMock: (node) => ({ testID: node.props.testID }) });
  });
  await flush();
}
const byTestId = (testID) => renderer.root.findAll((node) => node.props.testID === testID && typeof node.type === 'string');
const text = (testID) => byTestId(testID).map((node) => node.props.children);
function pressable(testID) {
  const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
  if (found.length === 0) throw new Error(`Nothing to press with testID ${testID}`);
  return found[found.length - 1];
}
async function press(testID) {
  await act(async () => { pressable(testID).props.onPress(); });
  await flush();
}
async function type(value) {
  const [input] = renderer.root.findAll((node) => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function');
  await act(async () => { input.props.onChangeText(value); });
}
const announced = () => AccessibilityInfo.announceForAccessibilityWithOptions.mock.calls.map(([message]) => message);

let warn;
let dismiss;
beforeEach(() => {
  jest.clearAllMocks();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dismiss = jest.spyOn(Keyboard, 'dismiss');
  getToken.mockReturnValue('token-1');
  [
    Location.requestForegroundPermissionsAsync,
    Location.getForegroundPermissionsAsync,
    Location.getCurrentPositionAsync,
    AccessibilityInfo.announceForAccessibility,
    AccessibilityInfo.announceForAccessibilityWithOptions,
  ].forEach((mock) => mock.mockReset());
  Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true, status: 'granted', canAskAgain: true });
  Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, status: 'granted', canAskAgain: true });
  Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
  searches = [];
  meReads = 0;
  meAnswer = () => NOT_FOUND;
  searchAnswer = () => [200, { devs: [] }];
  installBackend();
  setUnauthorizedHandler(jest.fn());
  setFontScale(1);
});
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  renderer = null;
  setUnauthorizedHandler(null);
  dismiss.mockRestore();
  warn.mockRestore();
  Dimensions.set(DIMENSIONS);
});

describe('@regression @P3 QA-MS-2: an empty search while a valid search is still in flight (R19, R20, AC-17)', () => {
  async function emptyAttemptDuringSearch(lateAnswer) {
    const inFlight = deferred();
    searchAnswer = () => inFlight.promise;
    await render(<ProfileProvider session={USER}><Main navigation={{ navigate: jest.fn() }} /></ProfileProvider>);
    await type('ReactJS');
    await press('search-button');
    expect(searches).toHaveLength(1);

    // The user empties the field and searches again before the answer.
    await type('');
    await press('search-button');
    expect(searches).toHaveLength(1);
    expect(text('search-error')).toEqual([NEEDS_TECH]);
    AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();

    await act(async () => { inFlight.resolve(lateAnswer); });
    await flush();
  }

  it('control: the older search answering with results keeps the empty attempt\'s message', async () => {
    await emptyAttemptDuringSearch([200, { devs: [ANA] }]);
    expect(text('search-error')).toEqual([NEEDS_TECH]);
  });

  it('the older search\'s late failure does not replace the empty attempt\'s message', async () => {
    await emptyAttemptDuringSearch([500, { code: 'internal_error' }]);
    // No valid search started after the empty attempt: what it said stays on screen, and the
    // older attempt's failure is not announced over it.
    expect(text('search-error')).toEqual([NEEDS_TECH]);
    expect(announced()).not.toContain(MESSAGES.searchFailed);
  });
});

// QA-MS-4 (re-check of DEV's QA-MS-2 fix, searchAttempt): an older VALID search that answers after
//   a newer valid search answered still applies in full: its results replace the newer ones, the
//   live subscription is re-opened with its techs, and it becomes the "last search" a profile save
//   refreshes. The race itself is older than spec 16 (loadDevs never ordered its answers), but the
//   fix now also skips its result count: the rows change to another search's results with nothing
//   said, while the field and the last announcement are the newer search's ("Go").
describe('@regression @P3 QA-MS-4: an older valid search answering after a newer valid search (R21, QA-MS-2 fix)', () => {
  const GUI = { ...ANA, _id: 'gui', github_username: 'gui', name: 'Gui', techs: ['Go'] };
  const rows = () => renderer.root
    .findAll((node) => typeof node.type === 'string' && /^nearby-item-[^-]+$/.test(String(node.props.testID)))
    .map((node) => node.props.testID.slice('nearby-item-'.length));

  async function olderAnswersLast() {
    const older = deferred();
    searchAnswer = (params) => (params.techs === 'ReactJS' ? older.promise : [200, { devs: [GUI] }]);
    await render(<ProfileProvider session={USER}><Main navigation={{ navigate: jest.fn() }} /></ProfileProvider>);
    await press('nearby-list-toggle');
    await type('ReactJS');
    await press('search-button');
    await type('Go');
    await press('search-button');
    expect(searches.map((params) => params.techs)).toEqual(['ReactJS', 'Go']);
    // The newer search answered first: its results, its subscription, its count.
    expect(rows()).toEqual(['gui']);
    expect(fakeSocket.io.opts.query.techs).toBe('Go');
    expect(announced()).toContain('1 dev encontrado');
    await act(async () => { older.resolve([200, { devs: [ANA] }]); });
    await flush();
  }

  it('the newer search\'s results stay on screen', async () => {
    await olderAnswersLast();
    expect(rows()).toEqual(['gui']);
  });

  it('the live subscription stays the newer search\'s', async () => {
    await olderAnswersLast();
    expect(fakeSocket.io.opts.query.techs).toBe('Go');
  });
});

// QA-MS-7 (re-check of DEV's QA-MS-6 fix, textScaleKey): on the map view the toggle and the search
//   error are siblings in the same column and both get key={textScaleKey(fontScale)}, the same key.
//   React's keyed reconciliation keeps one fiber per key, so on the next scale change the old toggle
//   is never deleted: its host view stays in the column next to the new one (two "Ver lista"
//   buttons, the stale one at the old size), and React logs "Encountered two children with the same
//   key". Only while a search error is shown on the map view, i.e. exactly the R10 case with an
//   error.
describe('@regression @P2 QA-MS-7: capped pieces keyed by the font scale never share a key (R10, QA-MS-6 fix)', () => {
  /** Every host node in what the renderer shows (toJSON walks the host instances, not the fibers). */
  function hostNodes(node, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      node.forEach((child) => hostNodes(child, out));
      return out;
    }
    out.push(node);
    hostNodes(node.children, out);
    return out;
  }
  const shown = (testID) => hostNodes(renderer.toJSON()).filter((node) => node.props && node.props.testID === testID).length;
  const duplicateKeyErrors = (spy) => spy.mock.calls.filter((args) => args.some((arg) => typeof arg === 'string' && /same key/.test(arg)));

  async function failedSearchOnTheMap() {
    searchAnswer = () => [500, { code: 'internal_error' }];
    await render(<ProfileProvider session={USER}><Main navigation={{ navigate: jest.fn() }} /></ProfileProvider>);
    await type('ReactJS');
    await press('search-button');
    expect(text('search-error')).toEqual([MESSAGES.searchFailed]);
  }

  it('control: without a search error, one toggle before and after the change', async () => {
    await render(<ProfileProvider session={USER}><Main navigation={{ navigate: jest.fn() }} /></ProfileProvider>);
    expect(shown('nearby-list-toggle')).toBe(1);
    setFontScale(1.5);
    await flush();
    expect(shown('nearby-list-toggle')).toBe(1);
  });

  it('with the search error on the map view, a text size change leaves exactly one toggle and one error', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await failedSearchOnTheMap();
      expect(shown('nearby-list-toggle')).toBe(1);
      setFontScale(1.5);
      await flush();
      setFontScale(2);
      await flush();
      expect(shown('nearby-list-toggle')).toBe(1);
      expect(shown('search-error')).toBe(1);
      expect(duplicateKeyErrors(error)).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });
});

describe('@regression @P3 QA-MS-3: "Meu perfil" says who is signed in in every state (R9, AC-6)', () => {
  async function openMyProfile() {
    await render(<ProfileProvider session={USER}><MyProfile /></ProfileProvider>);
  }

  it('control: the registration form shows "Conectado como gaearon"', async () => {
    setFontScale(2);
    await openMyProfile();
    expect(text('profile-signed-in-as')).toEqual(['Conectado como gaearon']);
  });

  it('shown while GET /devs/me is still loading', async () => {
    setFontScale(2);
    const pending = deferred();
    meAnswer = () => pending.promise;
    await openMyProfile();
    expect(byTestId('profile-loading').length).toBeGreaterThan(0);
    expect(text('profile-signed-in-as')).toEqual(['Conectado como gaearon']);
    await act(async () => { pending.resolve(NOT_FOUND); });
    await flush();
  });

  it('shown when GET /devs/me fails and the screen offers "Tentar novamente"', async () => {
    setFontScale(2);
    meAnswer = () => [500, { error: 'boom', code: 'internal_error', details: [] }];
    await openMyProfile();
    expect(byTestId('profile-load-error').length).toBeGreaterThan(0);
    expect(text('profile-signed-in-as')).toEqual(['Conectado como gaearon']);
  });
});
