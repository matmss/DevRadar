// src/pages/Main.js + src/components/ProfileBanner.js: what the map screen does with my own
// profile (spec dev/docs/14-mobile-profile-spec.md delivery 2): the no-profile banner (AC-2, AC-3)
// and the map and list after a change in "Meu perfil" (AC-28 to AC-31). The real ProfileProvider
// (its GET /devs/me at the session's start) and api service (a fake HTTP adapter); the changes
// "Meu perfil" reports are played by a probe. MyProfile.test.js covers what "Meu perfil" reports,
// routes.test.js the two screens together.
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
jest.mock('../../../mobile/src/services/session', () => ({ getToken: jest.fn() }));

const Location = require('expo-location');
const { AccessibilityInfo } = require('react-native');
const { lifecycle } = require('react-native-maps');
const { fakeSocket } = require('socket.io-client').default;
const { getToken } = require('../../../mobile/src/services/session');
const { default: api, setUnauthorizedHandler } = require('../../../mobile/src/services/api');
const { ProfileProvider, useProfileState } = require('../../../mobile/src/ProfileContext');
const { default: Main } = require('../../../mobile/src/pages/Main');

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

describe('Main: my own profile on the map', () => {
  let warn;
  let unauthorized;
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
    lifecycle.mounts = 0;
    lifecycle.unmounts = 0;
    searches = [];
    meAnswer = () => NOT_FOUND;
    searchAnswer = () => [200, { devs: [] }];
    installBackend();
    unauthorized = jest.fn();
    setUnauthorizedHandler(unauthorized);
  });
  afterEach(async () => {
    for (const renderer of renderers) await act(async () => renderer.unmount());
    renderers = [];
    setUnauthorizedHandler(null);
    warn.mockRestore();
  });

  describe('the no-profile banner (AC-2, AC-3)', () => {
    it('AC-2: 404 dev_not_found: the banner, with "Criar perfil" and "Agora não" (buttons, 44 pt)', async () => {
      const view = await mount();
      expect(view.has('map-view')).toBe(true);
      const [banner] = view.byTestId('profile-banner');
      expect(banner.findAllByProps({ children: BANNER_TEXT }).length).toBeGreaterThan(0);
      [['profile-banner-create', 'Criar perfil'], ['profile-banner-dismiss', 'Agora não']].forEach(([testID, label]) => {
        const button = view.pressable(testID);
        expect(button.props.accessibilityRole).toBe('button');
        expect(button.props.accessibilityLabel).toBe(label);
        expect(button.findAllByProps({ children: label }).length).toBeGreaterThan(0);
        const style = StyleSheet.flatten(button.props.style({ pressed: false }));
        expect(style.minHeight).toBeGreaterThanOrEqual(44);
        expect(style.minWidth).toBeGreaterThanOrEqual(44);
      });
      // Large text (AC-35): the text wraps and the actions go one under the other when needed.
      const [text] = view.byTestId('profile-banner-text');
      expect(text.props.numberOfLines).toBeUndefined();
      const actions = view.pressable('profile-banner-create').parent;
      let row = actions;
      while (row && !(row.props.style && StyleSheet.flatten(row.props.style).flexWrap)) row = row.parent;
      expect(StyleSheet.flatten(row.props.style)).toMatchObject({ flexDirection: 'row', flexWrap: 'wrap' });
    });

    it('"Criar perfil" opens "Meu perfil"', async () => {
      const view = await mount();
      await view.press('profile-banner-create');
      expect(view.navigate).toHaveBeenCalledWith('MyProfile');
    });

    it('"Agora não" hides it, also after later changes (until the next launch or sign-in)', async () => {
      const view = await mount();
      await view.press('profile-banner-dismiss');
      expect(view.has('profile-banner')).toBe(false);
      expect(view.navigate).not.toHaveBeenCalled();
      await view.report('reportProfileSaved', ME);
      await view.report('reportProfileDeleted', ME);
      expect(view.has('profile-banner')).toBe(false);
    });

    it.each([
      ['I have a profile', () => [200, ME]],
      ['the state is unknown (500)', () => [500, { code: 'internal_error' }]],
      ['the state is unknown (429)', () => [429, { code: 'rate_limited' }]],
      ['the state is unknown (another 404)', () => [404, { code: 'not_found' }]],
      ['the state is unknown (no answer)', () => [0]],
    ])('AC-3: no banner when %s', async (_, answer) => {
      meAnswer = answer;
      const view = await mount();
      expect(view.has('map-view')).toBe(true);
      expect(view.has('profile-banner')).toBe(false);
    });

    it('AC-3: no banner while the state is being read', async () => {
      const pending = deferred();
      meAnswer = () => pending.promise;
      const view = await mount();
      expect(view.has('profile-banner')).toBe(false);
      pending.resolve(NOT_FOUND);
      await view.flush();
      expect(view.has('profile-banner')).toBe(true);
    });

    it('only with the map: not while locating or when the location is denied', async () => {
      Location.getCurrentPositionAsync.mockReturnValue(new Promise(() => {}));
      const locating = await mount();
      expect(locating.has('location-loading')).toBe(true);
      expect(locating.has('profile-banner')).toBe(false);

      Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
      const denied = await mount();
      expect(denied.has('location-error')).toBe(true);
      expect(denied.has('profile-banner')).toBe(false);
    });

    it('AC-7, AC-21: gone once I have a profile, back once I deleted it', async () => {
      const view = await mount();
      await view.report('reportProfileSaved', ME);
      expect(view.has('profile-banner')).toBe(false);
      await view.report('reportProfileDeleted', ME);
      expect(view.has('profile-banner')).toBe(true);
      await view.report('reportOwnProfile', ME);
      expect(view.has('profile-banner')).toBe(false);
    });

    it('covers nothing: laid out below the map, its overlays and the list, and read after them', async () => {
      searchAnswer = () => [503, { code: 'profile_busy' }];
      const view = await mount();
      await view.search('ReactJS');
      expect(view.has('search-error')).toBe(true);
      const [banner] = view.byTestId('profile-banner');
      // Not an overlay: in the screen's column, after the area holding the map and its overlays.
      expect(StyleSheet.flatten(banner.props.style).position).toBeUndefined();
      const hostParent = (node) => {
        let parent = node.parent;
        while (parent && typeof parent.type !== 'string') parent = parent.parent;
        return parent;
      };
      const screen = hostParent(banner);
      // The host view under the screen that holds the map.
      let area = view.byTestId('map-view')[0];
      while (hostParent(area) !== screen) area = hostParent(area);
      ['map-view', 'search-input', 'nearby-list-toggle', 'search-error'].forEach((testID) => {
        expect([testID, area.findAll((node) => node.props.testID === testID).length > 0]).toEqual([testID, true]);
      });
      expect(area.findAll((node) => node.props.testID === 'profile-banner')).toHaveLength(0);
      expect(StyleSheet.flatten(area.props.style)).toEqual({ flex: 1 });
      expect(StyleSheet.flatten(screen.props.style)).toEqual({ flex: 1 });

      // The list view: the rows live in that area too, so the banner never covers them.
      searchAnswer = () => [200, { devs: [ANA] }];
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      expect(area.findAll((node) => node.props.testID === 'nearby-list').length).toBeGreaterThan(0);
      expect(view.has('profile-banner')).toBe(true);
      const order = view.renderer.root
        .findAll((node) => typeof node.type === 'string' && typeof node.props.testID === 'string')
        .map((node) => node.props.testID);
      expect(order.indexOf('nearby-item-ana')).toBeLessThan(order.indexOf('profile-banner'));
    });

    it('sits above the home indicator or navigation bar (the bottom safe-area inset)', async () => {
      const view = await mount({ insets: { top: 0, left: 0, right: 0, bottom: 34 } });
      const [banner] = view.byTestId('profile-banner');
      expect(StyleSheet.flatten(banner.props.style).paddingBottom).toBe(46);
    });

    it('showing and hiding it never re-creates the map or moves it to another parent', async () => {
      const view = await mount();
      const parentOf = () => view.byTestId('map-view')[0].parent;
      const before = parentOf();
      await view.press('profile-banner-dismiss');
      expect(parentOf()).toBe(before);
      expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
    });
  });

  describe('the map and list after my change (AC-28 to AC-31)', () => {
    const SEARCHED_AT = { latitude: -23.5505, longitude: -46.6333 };

    /** Searched "ReactJS" at the device position, with ANA and me found, in the list view. */
    async function searched(devs = [ANA, ME]) {
      meAnswer = () => [200, ME];
      searchAnswer = () => [200, { devs }];
      const view = await mount();
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      return view;
    }

    it('AC-28: my entry shows the saved values at once, then the last search runs again with its own centre and techs', async () => {
      const view = await searched();
      // The user moved the map and typed other techs without searching.
      const moved = { latitude: -23.7, longitude: -46.9, latitudeDelta: 0.04, longitudeDelta: 0.04 };
      await view.moveMap(moved);
      await view.type('Go');
      const regionBefore = view.byTestId('map-view')[0].props.initialRegion;
      const pending = deferred();
      searchAnswer = () => pending.promise;
      const connects = fakeSocket.connect.mock.calls.length;
      const disconnects = fakeSocket.disconnect.mock.calls.length;
      AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();

      const saved = { ...ME, techs: ['ReactJS', 'Go'] };
      await view.report('reportProfileSaved', saved);
      expect(view.rowTechs('me')).toBe('ReactJS, Go');
      expect(searches).toHaveLength(2);
      expect(searches[1]).toEqual({ ...SEARCHED_AT, techs: 'ReactJS' });

      pending.resolve([200, { devs: [ANA, saved, BRUNO] }]);
      await view.flush();
      expect(view.rows().sort()).toEqual(['ana', 'bruno', 'me']);
      expect(view.markers().sort()).toEqual(['ana', 'bruno', 'me']);
      // Silent: no region or search text change, no result count, no new subscription.
      expect(view.byTestId('map-view')[0].props.initialRegion).toBe(regionBefore);
      const [input] = view.renderer.root.findAll((node) => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function');
      expect(input.props.value).toBe('Go');
      expect(announced()).toEqual([]);
      expect(fakeSocket.connect).toHaveBeenCalledTimes(connects);
      expect(fakeSocket.disconnect).toHaveBeenCalledTimes(disconnects);
      expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
      expect(view.has('nearby-list')).toBe(true);
    });

    it('AC-28: I appear if I now match it, and drop out if I no longer do', async () => {
      const view = await searched([ANA]);
      searchAnswer = () => [200, { devs: [ANA, ME] }];
      await view.report('reportProfileSaved', ME);
      expect(view.rows().sort()).toEqual(['ana', 'me']);

      searchAnswer = () => [200, { devs: [ANA] }];
      await view.report('reportProfileSaved', { ...ME, techs: ['Go'] });
      expect(view.rows()).toEqual(['ana']);
    });

    it('AC-28: no duplicate entry when my own live push and the refresh both bring me', async () => {
      const view = await searched([ANA]);
      const pending = deferred();
      searchAnswer = () => pending.promise;
      await view.report('reportProfileSaved', ME);
      await view.push('new-dev', ME);
      pending.resolve([200, { devs: [ME, ANA] }]);
      await view.flush();
      expect(view.rows().filter((id) => id === 'me')).toHaveLength(1);
      expect(view.markers().filter((id) => id === 'me')).toHaveLength(1);
    });

    it('live pushes that arrive while the refresh runs are kept on top of its answer', async () => {
      const view = await searched([ANA, ME]);
      const pending = deferred();
      searchAnswer = () => pending.promise;
      await view.report('reportProfileSaved', ME);
      await view.push('dev-deleted', { _id: 'ana', github_username: 'ana' });
      await view.push('new-dev', BRUNO);
      // The answer was read before those events.
      pending.resolve([200, { devs: [ANA, ME] }]);
      await view.flush();
      expect(view.rows().sort()).toEqual(['bruno', 'me']);
    });

    describe('a search of mine in flight when "Meu perfil" changes my profile (QA-MP2-4)', () => {
      async function searchInFlight() {
        const view = await searched([ANA, ME]);
        const slow = deferred();
        searchAnswer = () => slow.promise;
        await view.search('ReactJS');
        return { view, slow };
      }

      it('AC-30: answered after my delete, it does not bring my entry back', async () => {
        const { view, slow } = await searchInFlight();
        await view.report('reportProfileDeleted', ME);
        expect(view.rows()).toEqual(['ana']);
        slow.resolve([200, { devs: [ANA, ME] }]);
        await view.flush();
        expect(view.rows()).toEqual(['ana']);
        expect(view.markers()).toEqual(['ana']);
      });

      it('AC-28: answered after my save, it shows my saved values, not the ones it read', async () => {
        const { view, slow } = await searchInFlight();
        const saved = { ...ME, techs: ['ReactJS', 'Go'] };
        searchAnswer = () => [200, { devs: [ANA, saved] }];
        await view.report('reportProfileSaved', saved);
        slow.resolve([200, { devs: [ANA, ME] }]);
        await view.flush();
        expect(view.rowTechs('me')).toBe('ReactJS, Go');
        expect(view.rows().filter((id) => id === 'me')).toHaveLength(1);
      });

      it('QA-MP2-5, AC-28: answered after a save that makes me stop matching it, I drop out (one silent refresh after it)', async () => {
        const { view, slow } = await searchInFlight();
        searchAnswer = () => [200, { devs: [ANA] }];
        await view.report('reportProfileSaved', { ...ME, techs: ['Go'] });
        const before = searches.length;
        slow.resolve([200, { devs: [ANA, ME] }]);
        await view.flush();
        expect(searches).toHaveLength(before + 1);
        expect(searches[searches.length - 1]).toEqual({ ...SEARCHED_AT, techs: 'ReactJS' });
        expect(view.rows()).toEqual(['ana']);
        expect(view.markers()).toEqual(['ana']);
      });

      it('AC-30: after a delete only, no refresh follows the late answer', async () => {
        const { view, slow } = await searchInFlight();
        await view.report('reportProfileDeleted', ME);
        const before = searches.length;
        slow.resolve([200, { devs: [ANA, ME] }]);
        await view.flush();
        expect(searches).toHaveLength(before);
      });

      it('a change made before a search started is not applied to its answer', async () => {
        const view = await searched([ANA, ME]);
        await view.report('reportProfileDeleted', ME);
        // Registered again elsewhere since: the next search finds me, and I stay.
        searchAnswer = () => [200, { devs: [ANA, ME] }];
        await view.search('ReactJS');
        expect(view.rows().sort()).toEqual(['ana', 'me']);
      });
    });

    it('AC-29: no search yet: no search runs', async () => {
      meAnswer = () => [200, ME];
      const view = await mount();
      await view.report('reportProfileSaved', ME);
      await view.report('reportProfileSaved', { ...ME, techs: ['Go'] });
      expect(searches).toEqual([]);
      expect(view.rows()).toEqual([]);
    });

    it('AC-29: a search that failed is no search to refresh', async () => {
      meAnswer = () => [200, ME];
      searchAnswer = () => [500, {}];
      const view = await mount();
      await view.search('ReactJS');
      await view.report('reportProfileSaved', ME);
      expect(searches).toHaveLength(1);
    });

    it('the last successful search is the one refreshed, not a later failed one', async () => {
      const view = await searched([ANA]);
      searchAnswer = () => [500, {}];
      await view.search('Rust');
      searchAnswer = () => [200, { devs: [ANA, ME] }];
      await view.report('reportProfileSaved', ME);
      expect(searches[2]).toEqual({ ...SEARCHED_AT, techs: 'ReactJS' });
      expect(view.rows().sort()).toEqual(['ana', 'me']);
    });

    it('AC-31: a failed refresh keeps the earlier results, shows no error, and logs its status', async () => {
      const view = await searched([ANA, ME]);
      searchAnswer = () => [500, { error: 'secret detail' }];
      await view.report('reportProfileSaved', { ...ME, techs: ['Go'] });
      expect(view.rows().sort()).toEqual(['ana', 'me']);
      expect(view.rowTechs('me')).toBe('Go');
      expect(view.has('search-error')).toBe(false);
      expect(announced()).not.toContain('Não foi possível buscar devs, tente novamente');
      expect(warn).toHaveBeenCalledWith('Could not refresh the search:', 500);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/token-1|secret detail/);
    });

    it('AC-31: a 401 on the refresh ends the session as usual', async () => {
      const view = await searched([ANA, ME]);
      searchAnswer = () => [401, { code: 'token_expired' }];
      await view.report('reportProfileSaved', ME);
      expect(unauthorized).toHaveBeenCalledWith('token_expired', 'token-1');
      expect(view.rows().sort()).toEqual(['ana', 'me']);
    });

    it('a newer search answered meanwhile wins over the refresh', async () => {
      const view = await searched([ANA, ME]);
      const refresh = deferred();
      searchAnswer = () => refresh.promise;
      await view.report('reportProfileSaved', ME);
      searchAnswer = () => [200, { devs: [BRUNO] }];
      await view.search('Go');
      refresh.resolve([200, { devs: [ANA, ME] }]);
      await view.flush();
      expect(view.rows()).toEqual(['bruno']);
    });

    it('two saves in a row: only the later refresh is applied', async () => {
      const view = await searched([ANA, ME]);
      const first = deferred();
      const second = deferred();
      const answers = [first, second];
      searchAnswer = () => answers.shift().promise;
      await view.report('reportProfileSaved', ME);
      await view.report('reportProfileSaved', { ...ME, techs: ['Go'] });
      second.resolve([200, { devs: [ANA] }]);
      await view.flush();
      first.resolve([200, { devs: [ANA, ME, BRUNO] }]);
      await view.flush();
      expect(view.rows()).toEqual(['ana']);
    });

    it('AC-30: a delete removes my marker and row at once, without a search or a live event', async () => {
      const view = await searched([ANA, ME]);
      await view.report('reportProfileDeleted', { _id: 'me', github_id: 810438, github_username: 'gaearon' });
      expect(view.rows()).toEqual(['ana']);
      expect(view.markers()).toEqual(['ana']);
      expect(searches).toHaveLength(1);
      // The live event that may follow changes nothing more.
      await view.push('dev-deleted', { _id: 'me', github_id: 810438, github_username: 'gaearon' });
      expect(view.rows()).toEqual(['ana']);
    });

    it('AC-30: found by my GitHub account when the profile\'s _id is unknown', async () => {
      const view = await searched([ANA, ME]);
      await view.report('reportProfileDeleted', { github_id: 810438, github_username: 'gaearon' });
      expect(view.rows()).toEqual(['ana']);
    });

    it('AC-30: a refresh in flight when I delete never brings me back', async () => {
      const view = await searched([ANA, ME]);
      const pending = deferred();
      searchAnswer = () => pending.promise;
      await view.report('reportProfileSaved', ME);
      await view.report('reportProfileDeleted', ME);
      pending.resolve([200, { devs: [ANA, ME] }]);
      await view.flush();
      expect(view.rows()).toEqual(['ana']);
    });

    it('a refresh answered after the map is gone, or for another session, changes nothing', async () => {
      const view = await searched([ANA]);
      const pending = deferred();
      searchAnswer = () => pending.promise;
      await view.report('reportProfileSaved', ME);
      getToken.mockReturnValue('token-2');
      pending.resolve([200, { devs: [ANA, ME] }]);
      await view.flush();
      expect(view.rows()).toEqual(['ana']);

      getToken.mockReturnValue('token-1');
      const late = deferred();
      searchAnswer = () => late.promise;
      const other = await searched([ANA]);
      await other.report('reportProfileSaved', ME);
      await act(async () => other.renderer.unmount());
      renderers = renderers.filter((r) => r !== other.renderer);
      late.resolve([200, { devs: [ANA, ME] }]);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    });
  });
});
