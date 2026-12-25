// QA, spec 14 PR 2 review: the map screen and my own delete (spec dev/docs/14-mobile-profile-spec.md
// AC-30). DEV's own tests: dev/tests/mobile/pages/MainProfile.test.js (this file reuses its harness:
// the real ProfileProvider, Main and api service with a fake HTTP adapter; the changes "Meu perfil"
// reports are played by a probe).
//
// QA-MP2-4: a search I started before deleting my profile, answered after the delete (a slow
//   network: I gave up waiting, opened "Meu perfil" and deleted), puts my deleted entry back on the
//   map and the list. The server read the search before the delete, and the dev-deleted push went
//   to the subscription that search then replaces, so nothing removes it until the next search.
//   Main protects a silent refresh in flight (its `refreshing` changes are re-applied) but not a
//   user search in flight.
// QA-MP2-5 (fix round, 2e18e87): the same race with a save that makes me stop matching the search.
//   Main applies my saved dev to the late answer (replaceDev), so I stay on the map and the list
//   with values that no longer match it, and the silent refresh that would drop me was applied
//   before (then overwritten) or dropped as older than that search. AC-28: "disappear if I no
//   longer do".
import React from 'react';
import { StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
// The map counts its mounts: neither the banner nor a refresh may re-create it.
jest.mock('react-native-maps', () => {
  const mockReact = require('react');
  const { View } = require('react-native');
  const lifecycle = { mounts: 0, unmounts: 0 };
  function MapView(props) {
    mockReact.useEffect(() => {
      lifecycle.mounts += 1;
      return () => { lifecycle.unmounts += 1; };
    }, []);
    return mockReact.createElement(View, props);
  }
  const Stub = ({ children }) => children || null;
  return { __esModule: true, default: MapView, Marker: Stub, Callout: Stub, lifecycle };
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

const Location = require('expo-location');
const { AccessibilityInfo } = require('react-native');
const { lifecycle } = require('react-native-maps');
const { fakeSocket } = require('socket.io-client').default;
const { getToken } = require('../../../dev/mobile/src/services/session');
const { default: api, setUnauthorizedHandler } = require('../../../dev/mobile/src/services/api');
const { ProfileProvider, useProfileState } = require('../../../dev/mobile/src/ProfileContext');
const { default: Main } = require('../../../dev/mobile/src/pages/Main');

const USER = { github_id: 810438, github_username: 'gaearon' };
const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const BANNER_TEXT = 'Você ainda não aparece para outros devs.';

/** A dev at [longitude, latitude], as /search and the pushes send it. */
const dev = (id, coordinates, extra = {}) => ({
  _id: id,
  github_id: undefined,
  github_username: id,
  name: `Dev ${id}`,
  bio: '',
  techs: ['ReactJS'],
  location: { type: 'Point', coordinates },
  ...extra,
});
const ME = dev('me', [-46.634, -23.551], { github_id: 810438, github_username: 'gaearon', name: 'Dan', techs: ['ReactJS'] });
const ANA = dev('ana', [-46.64, -23.56], { name: 'Ana' });
const BRUNO = dev('bruno', [-46.7, -23.6], { name: 'Bruno' });

const ROW_PART = /^nearby-item-(name|techs|bio|profile|no-profile)-/;
const NOT_FOUND = [404, { error: 'Developer not found', code: 'dev_not_found', details: [] }];

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

// --- Fake backend: GET /devs/me (the provider's read) and GET /search ------------------------------
let meAnswer;
let searchAnswer;
let searches;
function installBackend() {
  api.defaults.adapter = async (config) => {
    let answer;
    if (config.url === '/devs/me') answer = await meAnswer();
    else if (config.url === '/search') {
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

// --- Rendering -------------------------------------------------------------------------------
let reports;
/** Plays "Meu perfil": what it reports to the ProfileProvider. */
function ReportProbe() {
  reports = useProfileState();
  return null;
}

let renderers = [];

async function mount({ insets } = {}) {
  const navigate = jest.fn();
  const screen = (
    <ProfileProvider session={USER}>
      <ReportProbe />
      <Main navigation={{ navigate }} />
    </ProfileProvider>
  );
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      insets ? <SafeAreaInsetsContext.Provider value={insets}>{screen}</SafeAreaInsetsContext.Provider> : screen,
    );
  });
  renderers.push(renderer);
  const view = {
    renderer,
    navigate,
    async flush() {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    },
    byTestId: (testID) => renderer.root.findAll((node) => node.props.testID === testID && typeof node.type === 'string'),
    has: (testID) => view.byTestId(testID).length > 0,
    pressable: (testID) => {
      const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
      if (found.length === 0) throw new Error(`Nothing to press with testID ${testID}`);
      return found[found.length - 1];
    },
    async press(testID) {
      await act(async () => { view.pressable(testID).props.onPress(); });
      await view.flush();
    },
    async type(text) {
      const [input] = renderer.root.findAll((node) => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function');
      await act(async () => { input.props.onChangeText(text); });
    },
    async search(text) {
      await view.type(text);
      await view.press('search-button');
    },
    async moveMap(region) {
      const [map] = view.byTestId('map-view');
      await act(async () => { map.props.onRegionChangeComplete(region); });
    },
    async push(event, payload) {
      const handlers = fakeSocket.on.mock.calls.filter(([name]) => name === event).map(([, fn]) => fn);
      await act(async () => { handlers.forEach((fn) => fn(payload)); });
    },
    /** "Meu perfil" reports a change. */
    async report(kind, value) {
      await act(async () => { reports[kind](value); });
      await view.flush();
    },
    /** The ids of the list's rows, in order. */
    rows: () => renderer.root
      .findAll((node) => typeof node.type === 'string' && typeof node.props.testID === 'string'
        && node.props.testID.startsWith('nearby-item-') && !ROW_PART.test(node.props.testID))
      .map((node) => node.props.testID.slice('nearby-item-'.length)),
    markers: () => renderer.root
      .findAll((node) => typeof node.type !== 'string' && typeof node.props.testID === 'string' && node.props.testID.startsWith('marker-'))
      .map((node) => node.props.testID.slice('marker-'.length)),
    rowTechs: (id) => {
      const [node] = view.byTestId(`nearby-item-techs-${id}`);
      return node && node.props.children;
    },
  };
  await view.flush();
  return view;
}

const announced = () => AccessibilityInfo.announceForAccessibilityWithOptions.mock.calls.map(([message]) => message);


describe('spec 14 PR 2 review: my delete and a search in flight', () => {
  let warn;
  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    getToken.mockReturnValue('token-1');
    [
      Location.requestForegroundPermissionsAsync,
      Location.getForegroundPermissionsAsync,
      Location.getCurrentPositionAsync,
      AccessibilityInfo.announceForAccessibility,
      AccessibilityInfo.announceForAccessibilityWithOptions,
    ].forEach((mock) => mock.mockReset());
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    searches = [];
    meAnswer = () => [200, ME];
    searchAnswer = () => [200, { devs: [] }];
    installBackend();
    setUnauthorizedHandler(jest.fn());
  });
  afterEach(async () => {
    for (const renderer of renderers) await act(async () => renderer.unmount());
    renderers = [];
    setUnauthorizedHandler(null);
    warn.mockRestore();
  });

  it('QA-MP2-4, AC-30: a search answered after my delete does not bring my deleted entry back', async () => {
    searchAnswer = () => [200, { devs: [ANA, ME] }];
    const view = await mount();
    await view.search('ReactJS');
    await view.press('nearby-list-toggle');
    expect(view.rows()).toEqual(expect.arrayContaining(['ana', 'me']));

    // A new search, slow to answer; the server reads it while my profile still exists.
    const slow = deferred();
    searchAnswer = () => slow.promise;
    await view.search('ReactJS');
    expect(searches).toHaveLength(2);

    // Meanwhile "Meu perfil" deletes my profile (204): my row goes at once (AC-30).
    await view.report('reportProfileDeleted', ME);
    expect(view.rows()).toEqual(['ana']);

    // The slow search answers with what the server read before the delete.
    slow.resolve([200, { devs: [ANA, ME] }]);
    await view.flush();
    expect(view.rows()).toEqual(['ana']);
    expect(view.markers()).toEqual(['ana']);
  });
  it('QA-MP2-5, AC-28: a search answered after a save that makes me stop matching it does not keep me on the map', async () => {
    searchAnswer = () => [200, { devs: [ANA, ME] }];
    const view = await mount();
    await view.search('ReactJS');
    await view.press('nearby-list-toggle');
    expect(view.rows()).toEqual(expect.arrayContaining(['ana', 'me']));

    // A new "ReactJS" search, slow to answer; the server reads it before my save.
    const slow = deferred();
    searchAnswer = () => slow.promise;
    await view.search('ReactJS');

    // Meanwhile "Meu perfil" saves me with "Go" only: I no longer match "ReactJS". The silent
    // refresh (same centre and techs) answers with the server's state now: without me.
    searchAnswer = () => [200, { devs: [ANA] }];
    await view.report('reportProfileSaved', { ...ME, techs: ['Go'] });

    // The slow search answers with what the server read before the save.
    slow.resolve([200, { devs: [ANA, ME] }]);
    await view.flush();
    expect(view.rows()).toEqual(['ana']);
    expect(view.markers()).toEqual(['ana']);
  });
});
