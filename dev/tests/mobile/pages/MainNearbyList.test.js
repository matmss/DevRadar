// src/pages/Main.js + src/components/NearbyList.js: the "Ver lista" view of the map screen (spec
// dev/docs/12-nearby-list-spec.md, BUG-017). The list shows exactly the map's devs, nearest first
// from the last search, follows the live pushes, and swapping views neither re-creates the map
// nor searches or reconnects. Main.test.js (unchanged) keeps covering the map itself.
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

// A cold Jest cache on a loaded machine has pushed the first render past Jest's 5 s default.
jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
// The map counts its mounts: the list view must never re-create it (spec section 9, D1).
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
const { default: api } = require('../../../mobile/src/services/api');
const { MESSAGES } = require('../../../mobile/src/services/authErrors');
const { default: Main } = require('../../../mobile/src/pages/Main');

const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const EMPTY_TEXT = 'Nenhum dev encontrado por aqui. Tente outras techs ou outra região.';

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

// About 100 m, 1.3 km and 9 km from POSITION.
const NEAR = dev('near', [-46.634, -23.551], { name: 'Ana', techs: ['ReactJS', 'Go'], bio: 'Front-end' });
const MID = dev('mid', [-46.64, -23.56], { name: 'Bruno' });
const FAR = dev('far', [-46.7, -23.6], { name: 'Carla' });

const ROW_PART = /^nearby-item-(name|techs|bio|profile|no-profile)-/;
const handlersFor = (event) => fakeSocket.on.mock.calls.filter(([name]) => name === event).map(([, fn]) => fn);
const announcedPolitely = () => AccessibilityInfo.announceForAccessibilityWithOptions.mock.calls;

// Each test's renderers, unmounted after it (as in Main.test.js: a timed-out test's leftover steps
// must not touch the next test's screen).
let currentTest = null;

function assertRunning(test) {
  if (test.ended) throw new Error('This test already ended (timed out); its leftover steps are stopped.');
}

async function unmountOnce(test, renderer) {
  if (test.unmounted.has(renderer)) return;
  test.unmounted.add(renderer);
  await act(async () => renderer.unmount());
}

/** The /search answer: `devs`, or the error `fail` throws. Records every request. */
let searchAnswer;
const searches = [];

async function mount() {
  const test = currentTest;
  assertRunning(test);
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(<Main navigation={{ navigate: jest.fn() }} />);
  });
  test.renderers.push(renderer);

  const view = {
    navigate: renderer.root.props.navigation.navigate,
    root: () => {
      assertRunning(test);
      return renderer.root;
    },
    async flush() {
      assertRunning(test);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    },
    /** The composite element with this testID that carries onPress. */
    touchable: (testID) => view.root().findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function'),
    async press(testID) {
      const [touchable] = view.touchable(testID);
      if (!touchable) throw new Error(`Nothing to press with testID ${testID}`);
      await act(async () => { touchable.props.onPress(); });
    },
    /** Types into the search field. */
    async typeTechs(text) {
      const [input] = view.root().findAll(node => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function');
      await act(async () => { input.props.onChangeText(text); });
    },
    /** Searches; an empty field gets "ReactJS" first (an empty field sends nothing, spec 16 R19). */
    async search() {
      const [input] = view.byTestId('search-input');
      if (!input.props.value) await view.typeTechs('ReactJS');
      await view.press('search-button');
      await view.flush();
    },
    async toggle() {
      await view.press('nearby-list-toggle');
      await view.flush();
    },
    async push(event, payload) {
      assertRunning(test);
      await act(async () => { handlersFor(event).forEach(fn => fn(payload)); });
    },
    /** The map reports a new region (the user panned). */
    async moveMap(region) {
      const [map] = view.byTestId('map-view');
      await act(async () => { map.props.onRegionChangeComplete(region); });
    },
    async unmount() {
      assertRunning(test);
      await unmountOnce(test, renderer);
    },
    byTestId: (testID) => view.root().findAll((node) => node.props.testID === testID && typeof node.type === 'string'),
    text: (testID) => view.byTestId(testID).map(node => node.props.children),
    hasList: () => view.byTestId('nearby-list').length > 0,
    /** The ids of the list's rows, in order. */
    rows: () => view.root()
      .findAll(node => typeof node.type === 'string' && typeof node.props.testID === 'string'
        && node.props.testID.startsWith('nearby-item-') && !ROW_PART.test(node.props.testID))
      .map(node => node.props.testID.slice('nearby-item-'.length)),
    markers: () => view.root()
      .findAll(node => typeof node.type !== 'string' && typeof node.props.testID === 'string' && node.props.testID.startsWith('marker-'))
      .map(node => node.props.testID.slice('marker-'.length)),
    /** The one element a screen reader reads for row `id`. */
    rowDetails: (id) => {
      const [row] = view.byTestId(`nearby-item-${id}`);
      // TouchableOpacity's view is accessible too: that is the profile button, its own element.
      return row.findAll(node => typeof node.type === 'string' && node.props.accessible === true
        && node.props.accessibilityRole !== 'button');
    },
    toggleButton: () => view.touchable('nearby-list-toggle')[0],
  };

  await view.flush();
  return view;
}

describe('Main: the nearby devs list', () => {
  let warn;
  beforeEach(() => {
    currentTest = { renderers: [], unmounted: new Set(), ended: false };
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    getToken.mockReturnValue('token-1');
    [
      Location.requestForegroundPermissionsAsync,
      Location.getForegroundPermissionsAsync,
      Location.getCurrentPositionAsync,
      AccessibilityInfo.announceForAccessibility,
      AccessibilityInfo.announceForAccessibilityWithOptions,
    ].forEach(mock => mock.mockReset());
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    lifecycle.mounts = 0;
    lifecycle.unmounts = 0;
    searches.length = 0;
    searchAnswer = { devs: [] };
    api.defaults.adapter = async (config) => {
      searches.push(config.params);
      if (searchAnswer.fail) throw searchAnswer.fail(config);
      return { status: 200, statusText: 'OK', headers: {}, config, data: { devs: searchAnswer.devs } };
    };
  });
  afterEach(async () => {
    const test = currentTest;
    test.ended = true;
    for (const renderer of test.renderers) await unmountOnce(test, renderer);
    warn.mockRestore();
  });

  /** An axios error answered with `status`. */
  const httpError = (status, data) => (config) => {
    const error = new Error(`Request failed with status code ${status}`);
    error.config = config;
    error.response = { status, statusText: String(status), headers: {}, config, data };
    return error;
  };

  describe('the toggle (Q1)', () => {
    it('the map shows first, with "Ver lista": a button with that label, and no list', async () => {
      const view = await mount();
      expect(view.byTestId('map-view')).toHaveLength(1);
      expect(view.hasList()).toBe(false);
      const toggle = view.toggleButton();
      expect(toggle.props.accessibilityRole).toBe('button');
      expect(toggle.props.accessibilityLabel).toBe('Ver lista');
      expect(toggle.props.accessibilityHint).toEqual(expect.any(String));
      expect(toggle.findAllByProps({ children: 'Ver lista' }).length).toBeGreaterThan(0);
    });

    it('"Ver lista" shows the list over the map and becomes "Ver mapa"; "Ver mapa" goes back', async () => {
      const view = await mount();
      await view.toggle();
      expect(view.hasList()).toBe(true);
      expect(view.byTestId('map-view')).toHaveLength(1); // still mounted underneath
      expect(view.toggleButton().props.accessibilityLabel).toBe('Ver mapa');
      expect(view.toggleButton().findAllByProps({ children: 'Ver mapa' }).length).toBeGreaterThan(0);

      await view.toggle();
      expect(view.hasList()).toBe(false);
      expect(view.toggleButton().props.accessibilityLabel).toBe('Ver lista');
    });

    it('announces the view it shows, politely', async () => {
      const view = await mount();
      await view.toggle();
      await view.toggle();
      expect(announcedPolitely()).toEqual([
        ['Mostrando a lista de devs', { queue: true }],
        ['Mostrando o mapa', { queue: true }],
      ]);
    });

    it('hides the map from screen readers only while the list covers it', async () => {
      const view = await mount();
      const hidden = () => {
        // The View around the map (the MapView mock renders a View inside its own element).
        let node = view.byTestId('map-view')[0];
        while (node && node.props.importantForAccessibility === undefined) node = node.parent;
        return node && { android: node.props.importantForAccessibility, ios: node.props.accessibilityElementsHidden };
      };
      expect(hidden()).toEqual({ android: 'auto', ios: false });
      await view.toggle();
      expect(hidden()).toEqual({ android: 'no-hide-descendants', ios: true });
      await view.toggle();
      expect(hidden()).toEqual({ android: 'auto', ios: false });
    });

    it('never re-creates the map, searches or reconnects, and the map keeps its region', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      expect(searches).toHaveLength(1);
      expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
      const moved = { latitude: -23.56, longitude: -46.65, latitudeDelta: 0.02, longitudeDelta: 0.02 };
      await view.moveMap(moved);

      await view.toggle();
      await view.toggle();
      await view.toggle();
      await view.toggle();

      expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
      expect(searches).toHaveLength(1);
      expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
      expect(fakeSocket.disconnect).toHaveBeenCalledTimes(1); // the one connect() made
      expect(view.markers()).toEqual(['near']);
      expect(view.byTestId('map-view')[0].props.initialRegion).toEqual(moved);

      // The next search still looks where the map was left.
      await view.search();
      expect(searches[1]).toMatchObject({ latitude: -23.56, longitude: -46.65 });
    });

    it('the search field and button work in the list view, and the list view stays', async () => {
      const view = await mount();
      await view.toggle();
      const [input] = view.root().findAll(node => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function');
      await act(async () => { input.props.onChangeText('Go'); });
      searchAnswer = { devs: [MID] };
      await view.search();
      expect(searches).toEqual([{ latitude: -23.5505, longitude: -46.6333, techs: 'Go' }]);
      expect(view.hasList()).toBe(true);
      expect(view.rows()).toEqual(['mid']);
      const [search] = view.touchable('search-button');
      expect(search.props.accessibilityRole).toBe('button');
      expect(search.props.accessibilityLabel).toBe('Buscar devs');
    });

    it.each([
      ['locating', () => Location.getCurrentPositionAsync.mockReturnValueOnce(new Promise(() => {}))],
      ['denied', () => Location.requestForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: true })],
      ['blocked', () => Location.requestForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: false })],
      ['unavailable', () => Location.getCurrentPositionAsync.mockRejectedValueOnce(new Error('Location services are disabled'))],
    ])('no toggle and no list while the location is %s (AC-10)', async (_state, arrange) => {
      arrange();
      const view = await mount();
      expect(view.byTestId('map-view')).toHaveLength(0);
      expect(view.byTestId('nearby-list-toggle')).toHaveLength(0);
      expect(view.hasList()).toBe(false);
    });
  });

  describe('what the list shows', () => {
    it('before any search: the empty text, never a blank list (AC-9)', async () => {
      const view = await mount();
      await view.toggle();
      expect(view.text('nearby-list-empty')).toEqual([EMPTY_TEXT]);
      expect(view.rows()).toEqual([]);
    });

    it('a search with no result: the empty text', async () => {
      const view = await mount();
      await view.toggle();
      await view.search();
      expect(view.text('nearby-list-empty')).toEqual([EMPTY_TEXT]);
    });

    it('exactly the searched devs, nearest first; the markers keep the answer\'s order (AC-1)', async () => {
      searchAnswer = { devs: [FAR, NEAR, MID] };
      const view = await mount();
      await view.search();
      await view.toggle();
      expect(view.rows()).toEqual(['near', 'mid', 'far']);
      expect(view.markers()).toEqual(['far', 'near', 'mid']);
      expect(view.byTestId('nearby-list-empty')).toHaveLength(0);
    });

    it('devs at the same distance by name, then by _id', async () => {
      const at = [-46.64, -23.56];
      searchAnswer = {
        devs: [dev('x2', at, { name: 'bruno' }), dev('x3', at, { name: 'Ana' }), dev('x1', at, { name: 'Ana' })],
      };
      const view = await mount();
      await view.search();
      await view.toggle();
      expect(view.rows()).toEqual(['x1', 'x3', 'x2']);
    });

    it('measures from where the last search looked, not where the map was moved since', async () => {
      searchAnswer = { devs: [FAR, NEAR, MID] };
      const view = await mount();
      await view.search();
      await view.moveMap({ latitude: -23.6, longitude: -46.7, latitudeDelta: 0.04, longitudeDelta: 0.04 });
      await view.toggle();
      expect(view.rows()).toEqual(['near', 'mid', 'far']);

      // Searching there moves the centre.
      await view.search();
      expect(view.rows()).toEqual(['far', 'mid', 'near']);
    });

    it('a row: name, techs, bio and the profile button (AC-2)', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      await view.toggle();
      expect(view.text('nearby-item-name-near')).toEqual(['Ana']);
      expect(view.text('nearby-item-techs-near')).toEqual(['ReactJS, Go']);
      expect(view.text('nearby-item-bio-near')).toEqual(['Front-end']);
      expect(view.byTestId('nearby-item-profile-near')).toHaveLength(1);
      expect(view.touchable('nearby-item-profile-near').length).toBeGreaterThan(0);
      expect(view.byTestId('nearby-item-no-profile-near')).toHaveLength(0);
    });

    it('a dev without a name is "Dev sem nome", and an empty bio is not shown', async () => {
      searchAnswer = { devs: [dev('anon', [-46.634, -23.551], { name: '' }), dev('nul', [-46.64, -23.56], { name: null })] };
      const view = await mount();
      await view.search();
      await view.toggle();
      expect(view.text('nearby-item-name-anon')).toEqual(['Dev sem nome']);
      expect(view.text('nearby-item-name-nul')).toEqual(['Dev sem nome']);
      expect(view.byTestId('nearby-item-bio-anon')).toHaveLength(0);
    });

    it('a new search replaces the list; a failed one leaves it, as the map (AC-8)', async () => {
      searchAnswer = { devs: [NEAR, MID] };
      const view = await mount();
      await view.search();
      await view.toggle();
      expect(view.rows()).toEqual(['near', 'mid']);

      searchAnswer = { devs: [FAR] };
      await view.search();
      expect(view.rows()).toEqual(['far']);
      expect(view.markers()).toEqual(['far']);

      searchAnswer = { fail: httpError(500, { code: 'internal_error' }) };
      await view.search();
      expect(view.text('search-error')).toEqual([MESSAGES.searchFailed]);
      expect(view.rows()).toEqual(['far']);
      expect(view.markers()).toEqual(['far']);
      expect(view.hasList()).toBe(true);
    });

    it('a failed search does not move the centre either', async () => {
      searchAnswer = { devs: [FAR, NEAR, MID] };
      const view = await mount();
      await view.search();
      await view.moveMap({ latitude: -23.6, longitude: -46.7, latitudeDelta: 0.04, longitudeDelta: 0.04 });
      searchAnswer = { fail: httpError(503, { code: 'profile_busy' }) };
      await view.search();
      await view.toggle();
      expect(view.rows()).toEqual(['near', 'mid', 'far']);
    });
  });

  describe('opening a profile (Q4)', () => {
    it('the profile button opens the Profile screen with the login (AC-3)', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      await view.toggle();
      await view.press('nearby-item-profile-near');
      expect(view.navigate).toHaveBeenCalledTimes(1);
      expect(view.navigate).toHaveBeenCalledWith('Profile', { github_username: 'near' });
    });

    it('the rest of the row is not touchable', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      await view.toggle();
      const [row] = view.byTestId('nearby-item-near');
      const pressable = row.findAll(node => typeof node.props.onPress === 'function'
        || typeof node.props.onClick === 'function' || typeof node.props.onResponderRelease === 'function');
      expect(pressable.every(node => node.props.testID === 'nearby-item-profile-near')).toBe(true);
      // TouchableOpacity is two components that both carry onPress: one button, nothing else.
      expect(new Set(row.findAll(node => typeof node.props.onPress === 'function').map(node => node.props.testID)))
        .toEqual(new Set(['nearby-item-profile-near']));
    });

    it.each([
      ['displaced (stale)', { github_username: '_stale_g1', github_username_stale: true }],
      ['flagged stale with a real-looking login', { github_username: 'gaearon', github_username_stale: true }],
      ['not a GitHub login', { github_username: '../orgs/x' }],
      ['missing', { github_username: undefined }],
    ])('a %s login: "Perfil do GitHub indisponível" and no profile button (AC-4)', async (_label, login) => {
      searchAnswer = { devs: [dev('g1', [-46.64, -23.56], { name: 'Dan', ...login })] };
      const view = await mount();
      await view.search();
      await view.toggle();
      expect(view.text('nearby-item-no-profile-g1')).toEqual(['Perfil do GitHub indisponível']);
      expect(view.byTestId('nearby-item-profile-g1')).toHaveLength(0);
      const [row] = view.byTestId('nearby-item-g1');
      expect(row.findAll(node => typeof node.props.onPress === 'function')).toHaveLength(0);
      expect(view.navigate).not.toHaveBeenCalled();
    });

    it('a dev displaced by a live push loses its button at once', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      await view.toggle();
      await view.push('dev-updated', { ...NEAR, github_id: 810438, github_username: '_stale_near', github_username_stale: true });
      expect(view.byTestId('nearby-item-profile-near')).toHaveLength(0);
      expect(view.text('nearby-item-no-profile-near')).toEqual(['Perfil do GitHub indisponível']);
    });
  });

  describe('live pushes (AC-5 to AC-7, AC-14)', () => {
    async function listing(devs) {
      searchAnswer = { devs };
      const view = await mount();
      await view.search();
      await view.toggle();
      return view;
    }

    it('new-dev adds a row in its sorted place, and its marker, without a new search', async () => {
      const view = await listing([FAR, MID]);
      expect(view.rows()).toEqual(['mid', 'far']);
      await view.push('new-dev', NEAR);
      expect(view.rows()).toEqual(['near', 'mid', 'far']);
      expect(view.markers()).toEqual(['far', 'mid', 'near']);
      expect(searches).toHaveLength(1);
    });

    it('new-dev for a listed dev replaces its row', async () => {
      const view = await listing([NEAR, MID]);
      await view.push('new-dev', { ...MID, techs: ['Elixir'] });
      expect(view.rows()).toEqual(['near', 'mid']);
      expect(view.text('nearby-item-techs-mid')).toEqual(['Elixir']);
    });

    it('dev-updated changes the row in place, never twice, and moves it if the dev moved', async () => {
      const view = await listing([NEAR, MID, FAR]);
      await view.push('dev-updated', { ...MID, name: 'Bruna', techs: ['Go', 'Rust'] });
      expect(view.rows()).toEqual(['near', 'mid', 'far']);
      expect(view.text('nearby-item-name-mid')).toEqual(['Bruna']);
      expect(view.text('nearby-item-techs-mid')).toEqual(['Go, Rust']);

      await view.push('dev-updated', { ...NEAR, location: { type: 'Point', coordinates: [-46.75, -23.65] } });
      expect(view.rows()).toEqual(['mid', 'far', 'near']);
      expect(view.markers()).toEqual(['near', 'mid', 'far']);
    });

    it('dev-updated matched by login in another letter case replaces the row (services/devList.js)', async () => {
      const view = await listing([NEAR, MID]);
      await view.push('dev-updated', { ...MID, _id: 'mid2', github_username: 'MID', techs: ['Go'] });
      expect(view.rows()).toEqual(['near', 'mid2']);
    });

    it('dev-updated for a dev not listed yet adds it', async () => {
      const view = await listing([NEAR]);
      await view.push('dev-updated', MID);
      expect(view.rows()).toEqual(['near', 'mid']);
    });

    it('dev-deleted removes the row and the marker; the last one leaves the empty text', async () => {
      const view = await listing([NEAR, MID]);
      await view.push('dev-deleted', { _id: 'mid', github_username: 'mid' });
      expect(view.rows()).toEqual(['near']);
      expect(view.markers()).toEqual(['near']);
      await view.push('dev-deleted', { _id: 'near', github_username: 'near' });
      expect(view.rows()).toEqual([]);
      expect(view.text('nearby-list-empty')).toEqual([EMPTY_TEXT]);
    });

    it.each([
      ['dev-updated without a location', 'dev-updated', { _id: 'mid', github_username: 'mid', techs: ['Go'] }],
      ['new-dev without techs', 'new-dev', { _id: 'n1', location: { type: 'Point', coordinates: [-46.6, -23.5] } }],
      ['new-dev with bad coordinates', 'new-dev', { ...MID, _id: 'n2', location: { coordinates: ['x', 1] } }],
      ['new-dev that is null', 'new-dev', null],
      ['dev-deleted that is a string', 'dev-deleted', 'mid'],
    ])('a malformed push (%s) changes nothing', async (_label, event, payload) => {
      const view = await listing([NEAR, MID]);
      await view.push(event, payload);
      expect(view.rows()).toEqual(['near', 'mid']);
      expect(view.text('nearby-item-techs-mid')).toEqual(['ReactJS']);
    });

    it('pushes while the map is shown are in the list when it opens', async () => {
      searchAnswer = { devs: [MID] };
      const view = await mount();
      await view.search();
      await view.push('new-dev', NEAR);
      await view.push('dev-deleted', { _id: 'mid', github_username: 'mid' });
      await view.toggle();
      expect(view.rows()).toEqual(['near']);
    });
  });

  describe('accessibility (AC-12)', () => {
    it('each row is one element that reads name, techs, bio and profile state; the button is its own', async () => {
      searchAnswer = { devs: [NEAR, dev('g1', [-46.64, -23.56], { name: 'Dan', techs: [], github_username: '_stale_g1', github_username_stale: true })] };
      const view = await mount();
      await view.search();
      await view.toggle();

      const [details] = view.rowDetails('near');
      expect(view.rowDetails('near')).toHaveLength(1);
      expect(details.props.accessibilityLabel).toBe('Ana. Techs: ReactJS, Go. Front-end. Perfil do GitHub disponível');
      // The button is not inside the element read as one (it would be unreachable on iOS).
      expect(details.findAll(node => node.props.testID === 'nearby-item-profile-near')).toHaveLength(0);
      const [button] = view.touchable('nearby-item-profile-near');
      expect(button.props.accessibilityRole).toBe('button');
      // Starts with the visible text "Ver perfil" (Label in Name, QA-N17-2).
      expect(button.props.accessibilityLabel).toBe('Ver perfil de Ana no GitHub');

      const [stale] = view.rowDetails('g1');
      expect(stale.props.accessibilityLabel).toBe('Dan. Nenhuma tech informada. Perfil do GitHub indisponível');
    });

    it('the profile button is at least 44x44', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      await view.toggle();
      const [button] = view.byTestId('nearby-item-profile-near');
      const style = Object.assign({}, ...[button.props.style].flat(Infinity).filter(Boolean));
      expect(style.minWidth).toBeGreaterThanOrEqual(44);
      expect(style.minHeight).toBeGreaterThanOrEqual(44);
    });

    it('the toggle is at least 44 high', async () => {
      const view = await mount();
      const [toggle] = view.byTestId('nearby-list-toggle');
      const style = Object.assign({}, ...[toggle.props.style].flat(Infinity).filter(Boolean));
      expect(style.minHeight).toBeGreaterThanOrEqual(44);
    });

    it('screen readers reach the search form and the toggle before the list; the list view has a backdrop', async () => {
      const view = await mount();
      const order = () => view.root()
        .findAll(node => typeof node.type === 'string' && ['search-input', 'search-button', 'nearby-list-toggle', 'nearby-list', 'nearby-list-backdrop'].includes(node.props.testID))
        .map(node => node.props.testID);
      expect(order()).toEqual(['search-input', 'search-button', 'nearby-list-toggle']);
      await view.toggle();
      expect(order()).toEqual(['nearby-list-backdrop', 'search-input', 'search-button', 'nearby-list-toggle', 'nearby-list']);
    });

    it('in the list view the search error stays above the rows, outside the scrolling list (QA-N17-4); back on the map it is where it was', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      await view.toggle();
      searchAnswer = { fail: httpError(500, {}) };
      await view.search();
      const [list] = view.byTestId('nearby-list');
      expect(view.byTestId('search-error')).toHaveLength(1);
      expect(list.findAll(node => node.props.testID === 'search-error' && typeof node.type === 'string')).toHaveLength(0);
      // In the list's container (the nearest host View around the list), before the list itself.
      let container = list.parent;
      while (container && typeof container.type !== 'string') container = container.parent;
      const inContainer = container.findAll(node => typeof node.type === 'string' && ['search-error', 'nearby-list'].includes(node.props.testID))
        .map(node => node.props.testID);
      expect(inContainer).toEqual(['search-error', 'nearby-list']);
      expect(view.byTestId('search-error')[0].props.accessibilityRole).toBe('alert');
      expect(view.rows()).toEqual(['near']);

      await view.toggle();
      expect(view.text('search-error')).toEqual([MESSAGES.searchFailed]);
      expect(view.hasList()).toBe(false);
    });

    it('the list container is a list', async () => {
      const view = await mount();
      await view.toggle();
      expect(view.byTestId('nearby-list')[0].props.accessibilityRole).toBe('list');
    });

    it.each([
      [[], 'Nenhum dev encontrado'],
      [[NEAR], '1 dev encontrado'],
      [[NEAR, MID, FAR], '3 devs encontrados'],
    ])('announces the result count after a search, politely, in either view (%#)', async (devs, message) => {
      searchAnswer = { devs };
      const view = await mount();
      await view.search();
      expect(announcedPolitely()).toEqual([[message, { queue: true }]]);
      await view.toggle();
      await view.search();
      expect(announcedPolitely()).toEqual([
        [message, { queue: true }],
        ['Mostrando a lista de devs', { queue: true }],
        [message, { queue: true }],
      ]);
    });

    it('announces nothing for live pushes, and never moves the focus', async () => {
      searchAnswer = { devs: [MID] };
      const view = await mount();
      await view.search();
      await view.toggle();
      const before = announcedPolitely().length;
      await view.push('new-dev', NEAR);
      await view.push('dev-updated', { ...MID, techs: ['Go'] });
      await view.push('dev-deleted', { _id: 'near', github_username: 'near' });
      expect(announcedPolitely()).toHaveLength(before);
      expect(AccessibilityInfo.setAccessibilityFocus).not.toHaveBeenCalled();
    });

    it.each([
      ['a 500', httpError(500, {}), MESSAGES.searchFailed],
      ['a 503 profile_busy', httpError(503, { code: 'profile_busy' }), MESSAGES.profileBusy],
    ])('announces a failed search\'s error politely, in either view (QA-N17-3): %s', async (_label, fail, message) => {
      const view = await mount();
      searchAnswer = { fail };
      await view.search();
      expect(announcedPolitely()).toEqual([[message, { queue: true }]]);
      await view.toggle();
      await view.search();
      expect(announcedPolitely()).toEqual([
        [message, { queue: true }],
        ['Mostrando a lista de devs', { queue: true }],
        [message, { queue: true }],
      ]);
      expect(AccessibilityInfo.setAccessibilityFocus).not.toHaveBeenCalled();
    });

    it('the map\'s wrapper is never collapsed, so the native map keeps its parent in both views (QA-N17-1)', async () => {
      const view = await mount();
      const wrapper = () => {
        let node = view.byTestId('map-view')[0].parent;
        while (node && !(typeof node.type === 'string' && node.props.importantForAccessibility !== undefined)) node = node.parent;
        return node;
      };
      expect(wrapper().props.collapsable).toBe(false);
      await view.toggle();
      expect(wrapper().props.collapsable).toBe(false);
    });
  });

  describe('session safety (AC-13)', () => {
    it('a 401 while the list is open shows no error and changes nothing (the session ends elsewhere)', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      await view.toggle();
      const announced = announcedPolitely().length;
      searchAnswer = { fail: httpError(401, { code: 'token_expired' }) };
      await view.search();
      expect(view.byTestId('search-error')).toHaveLength(0);
      expect(view.rows()).toEqual(['near']);
      expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
      expect(announcedPolitely()).toHaveLength(announced);
    });

    it('leaving the screen with the list open closes the socket and drops late pushes', async () => {
      searchAnswer = { devs: [NEAR] };
      const view = await mount();
      await view.search();
      await view.toggle();
      const registered = ['new-dev', 'dev-updated', 'dev-deleted'].map(event => [event, handlersFor(event)[0]]);
      const disconnects = fakeSocket.disconnect.mock.calls.length;
      await view.unmount();
      expect(fakeSocket.disconnect.mock.calls.length).toBeGreaterThan(disconnects);
      registered.forEach(([event, handler]) => expect(fakeSocket.off).toHaveBeenCalledWith(event, handler));

      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await act(async () => { registered[0][1](MID); });
        expect(consoleError).not.toHaveBeenCalled();
      } finally {
        consoleError.mockRestore();
      }
    });

    it('a search answered after the screen is gone opens nothing and announces nothing', async () => {
      let answer;
      api.defaults.adapter = (config) => new Promise((resolve) => {
        answer = () => resolve({ status: 200, statusText: 'OK', headers: {}, config, data: { devs: [NEAR] } });
      });
      const view = await mount();
      await view.toggle();
      await view.typeTechs('ReactJS');
      await view.press('search-button');
      await view.unmount();
      const announced = announcedPolitely().length;
      await act(async () => { answer(); await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(fakeSocket.connect).not.toHaveBeenCalled();
      expect(announcedPolitely()).toHaveLength(announced);
    });
  });

  describe('scale (AC-15)', () => {
    it('200 devs: a virtualised list renders only the first rows, nearest first', async () => {
      const many = Array.from({ length: 200 }, (_, i) => dev(`d${String(i).padStart(3, '0')}`, [-46.6333 - (199 - i) * 0.0004, -23.5505]));
      searchAnswer = { devs: many };
      const view = await mount();
      await view.search();
      await view.toggle();
      const rows = view.rows();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThan(200);
      expect(rows.slice(0, 3)).toEqual(['d199', 'd198', 'd197']);
      expect(view.markers()).toHaveLength(200);
      const [list] = view.root().findAll(node => node.props.testID === 'nearby-list' && Array.isArray(node.props.data));
      expect(list.props.data).toHaveLength(200);
      expect(list.props.keyExtractor(many[5])).toBe('d005');
    });
  });
});
