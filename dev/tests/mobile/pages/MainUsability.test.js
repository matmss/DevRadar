// src/pages/Main.js, src/components/NearbyList.js and src/components/ProfileBanner.js: the map
// screen's usability fixes (spec dev/docs/16-map-screen-usability-spec.md): the empty search
// (R19 to R22), the keyboard (R16 to R18), the text size caps (R1 to R3), the list rows at large
// text (R14), the layout without fixed offsets (R11) and the banner's height bound (R4 to R6).
// Jest computes no layout: what a device shows (AC-1, AC-3, AC-5, AC-9, AC-10) is checked on a
// simulator / emulator (qa/mobile-tests/e2e/large-text.feature); here the props that produce it.
// The real ProfileProvider (its GET /devs/me) and api service (a fake HTTP adapter), as in
// MainProfile.test.js.
import React from 'react';
import { Dimensions, Keyboard, StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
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
const { MESSAGES } = require('../../../mobile/src/services/authErrors');
const { ProfileProvider, useProfileState } = require('../../../mobile/src/ProfileContext');
const { default: Main } = require('../../../mobile/src/pages/Main');
const { default: ProfileBanner, bannerScrollMaxHeight } = require('../../../mobile/src/components/ProfileBanner');
const textScale = require('../../../mobile/src/services/textScale');

const USER = { github_id: 810438, github_username: 'gaearon' };
const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const SEARCHED_AT = { latitude: -23.5505, longitude: -46.6333 };
const NEEDS_TECH = 'Digite pelo menos uma tech para buscar. Ex.: ReactJS';
const NOT_FOUND = [404, { error: 'Developer not found', code: 'dev_not_found', details: [] }];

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
const ME = dev('me', [-46.634, -23.551], { github_id: 810438, github_username: 'gaearon', name: 'Dan' });
const ANA = dev('ana', [-46.64, -23.56], { name: 'Ana', bio: 'Front-end, mobile and a very long story about it' });
const BRUNO = dev('bruno', [-46.7, -23.6], { name: 'Bruno', github_username: '_stale_bruno', github_username_stale: true });

// The system font scale, as useWindowDimensions() reads it (react-native's Jest preset starts at
// 2). Restored after each test.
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

let reports;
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
    text: (testID) => view.byTestId(testID).map((node) => node.props.children),
    pressable: (testID) => {
      const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
      if (found.length === 0) throw new Error(`Nothing to press with testID ${testID}`);
      return found[found.length - 1];
    },
    async press(testID) {
      await act(async () => { view.pressable(testID).props.onPress(); });
      await view.flush();
    },
    input: () => renderer.root.findAll((node) => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function')[0],
    async type(text) {
      await act(async () => { view.input().props.onChangeText(text); });
    },
    /** The keyboard's search key: the field's onSubmitEditing. */
    async submit() {
      await act(async () => { view.input().props.onSubmitEditing({ nativeEvent: { text: view.input().props.value } }); });
      await view.flush();
    },
    async search(text) {
      await view.type(text);
      await view.press('search-button');
    },
    async report(kind, value) {
      await act(async () => { reports[kind](value); });
      await view.flush();
    },
    async layoutScreen(height) {
      // The screen's View is the nearest host View holding the map area and the banner.
      const [screen] = renderer.root.findAll((node) => typeof node.type === 'string' && typeof node.props.onLayout === 'function'
        && node.findAll((inner) => inner.props.testID === 'map-view').length > 0);
      await act(async () => { screen.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 402, height } } }); });
    },
    rows: () => renderer.root
      .findAll((node) => typeof node.type === 'string' && /^nearby-item-[^-]+$/.test(String(node.props.testID)))
      .map((node) => node.props.testID.slice('nearby-item-'.length)),
    markers: () => renderer.root
      .findAll((node) => typeof node.type !== 'string' && typeof node.props.testID === 'string' && node.props.testID.startsWith('marker-'))
      .map((node) => node.props.testID.slice('marker-'.length)),
  };
  await view.flush();
  return view;
}

const announced = () => AccessibilityInfo.announceForAccessibilityWithOptions.mock.calls.map(([message]) => message);
const flat = (node) => StyleSheet.flatten(node.props.style) || {};

describe('Main: map screen usability (spec 16)', () => {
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
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    lifecycle.mounts = 0;
    lifecycle.unmounts = 0;
    searches = [];
    meAnswer = () => NOT_FOUND;
    searchAnswer = () => [200, { devs: [] }];
    installBackend();
    setUnauthorizedHandler(jest.fn());
    setFontScale(1);
  });
  afterEach(async () => {
    for (const renderer of renderers) await act(async () => renderer.unmount());
    renderers = [];
    setUnauthorizedHandler(null);
    dismiss.mockRestore();
    warn.mockRestore();
    Dimensions.set(DIMENSIONS);
  });

  describe('the empty search (R19 to R22)', () => {
    it.each([
      ['empty', ''],
      ['only spaces', '   '],
      ['only commas', ',,,'],
      ['a mix', ' , ,  '],
    ])('%s field, "Buscar": no request, the tech message in search-error, announced politely, keyboard closed (AC-17)', async (_label, text) => {
      const view = await mount();
      await view.type(text);
      await view.press('search-button');
      expect(searches).toHaveLength(0);
      expect(view.text('search-error')).toEqual([NEEDS_TECH]);
      expect(MESSAGES.searchNeedsTech).toBe(NEEDS_TECH);
      expect(announced()).toEqual([NEEDS_TECH]);
      expect(AccessibilityInfo.announceForAccessibilityWithOptions).toHaveBeenCalledWith(NEEDS_TECH, { queue: true });
      expect(dismiss).toHaveBeenCalledTimes(1);
    });

    it.each([['empty', ''], ['a mix', ' , ,  ']])('%s field, the keyboard\'s search key: the same (AC-17)', async (_label, text) => {
      const view = await mount();
      await view.type(text);
      await view.submit();
      expect(searches).toHaveLength(0);
      expect(view.text('search-error')).toEqual([NEEDS_TECH]);
      expect(announced()).toEqual([NEEDS_TECH]);
      expect(dismiss).toHaveBeenCalledTimes(1);
    });

    it('announced once per attempt, also when the message is already shown', async () => {
      const view = await mount();
      await view.press('search-button');
      await view.press('search-button');
      expect(announced()).toEqual([NEEDS_TECH, NEEDS_TECH]);
      expect(view.text('search-error')).toEqual([NEEDS_TECH]);
    });

    it('keeps the results, the markers, the subscription and the list order, and announces no count (AC-18)', async () => {
      searchAnswer = () => [200, { devs: [ANA, ME] }];
      const view = await mount();
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      const rows = view.rows();
      const markers = view.markers();
      const connects = fakeSocket.connect.mock.calls.length;
      const disconnects = fakeSocket.disconnect.mock.calls.length;
      AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();

      await view.search(' , ');
      expect(searches).toHaveLength(1);
      expect(view.rows()).toEqual(rows);
      expect(view.markers()).toEqual(markers);
      expect(fakeSocket.connect).toHaveBeenCalledTimes(connects);
      expect(fakeSocket.disconnect).toHaveBeenCalledTimes(disconnects);
      expect(announced()).toEqual([NEEDS_TECH]);
      expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
    });

    it('keeps the remembered last search: a profile save afterwards refreshes it with its own techs', async () => {
      meAnswer = () => [200, ME];
      searchAnswer = () => [200, { devs: [ANA, ME] }];
      const view = await mount();
      await view.search('ReactJS');
      await view.search('');
      await view.report('reportProfileSaved', { ...ME, techs: ['ReactJS', 'Go'] });
      expect(searches).toEqual([{ ...SEARCHED_AT, techs: 'ReactJS' }, { ...SEARCHED_AT, techs: 'ReactJS' }]);
      // The silent refresh does not touch the keyboard (R18): only the two searches closed it.
      expect(dismiss).toHaveBeenCalledTimes(2);
    });

    it('typing alone does not clear the message; a valid search does, and runs as usual (R20, AC-19)', async () => {
      searchAnswer = () => [200, { devs: [ANA] }];
      const view = await mount();
      await view.press('search-button');
      await view.type('React');
      expect(view.text('search-error')).toEqual([NEEDS_TECH]);
      const pending = deferred();
      searchAnswer = () => pending.promise;
      await view.type('ReactJS');
      await view.press('search-button');
      // Cleared when the search starts, before its answer.
      expect(view.has('search-error')).toBe(false);
      pending.resolve([200, { devs: [ANA] }]);
      await view.flush();
      expect(view.has('search-error')).toBe(false);
      expect(searches).toEqual([{ ...SEARCHED_AT, techs: 'ReactJS' }]);
      expect(announced()).toEqual([NEEDS_TECH, '1 dev encontrado']);
      expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    });

    it('shown in both views (AC-20)', async () => {
      const view = await mount();
      await view.press('search-button');
      expect(view.text('search-error')).toEqual([NEEDS_TECH]);
      await view.press('nearby-list-toggle');
      expect(view.text('search-error')).toEqual([NEEDS_TECH]);
      await view.press('nearby-list-toggle');
      expect(view.text('search-error')).toEqual([NEEDS_TECH]);
    });

    describe('an older search answering after a newer attempt (QA-MS-2)', () => {
      it('its failure does not replace a newer valid search\'s clean slate or announce itself', async () => {
        const first = deferred();
        const second = deferred();
        const pending = [first, second];
        searchAnswer = () => pending.shift().promise;
        const view = await mount();
        await view.search('ReactJS');
        await view.search('Go');
        expect(searches.map((params) => params.techs)).toEqual(['ReactJS', 'Go']);
        AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
        first.resolve([500, {}]);
        await view.flush();
        expect(view.has('search-error')).toBe(false);
        expect(announced()).toEqual([]);
        second.resolve([200, { devs: [ANA] }]);
        await view.flush();
        expect(announced()).toEqual(['1 dev encontrado']);
        expect(view.markers()).toEqual(['ana']);
      });

      it('after an empty attempt its results still apply, silently, and the tech message stays', async () => {
        const inFlight = deferred();
        searchAnswer = () => inFlight.promise;
        const view = await mount();
        await view.search('ReactJS');
        await view.search(' ');
        AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
        inFlight.resolve([200, { devs: [ANA] }]);
        await view.flush();
        expect(view.markers()).toEqual(['ana']);
        expect(view.text('search-error')).toEqual([NEEDS_TECH]);
        expect(announced()).toEqual([]);
        expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
      });

      it('the latest attempt\'s own failure still shows and is announced', async () => {
        searchAnswer = () => [500, {}];
        const view = await mount();
        await view.search('');
        await view.search('ReactJS');
        expect(view.text('search-error')).toEqual([MESSAGES.searchFailed]);
        expect(announced()).toEqual([NEEDS_TECH, MESSAGES.searchFailed]);
      });

      it('the silent refresh after a save still runs with the search that answered (spec 14 AC-28)', async () => {
        meAnswer = () => [200, ME];
        const inFlight = deferred();
        searchAnswer = () => inFlight.promise;
        const view = await mount();
        await view.search('ReactJS');
        await view.search('');
        inFlight.resolve([200, { devs: [ANA, ME] }]);
        await view.flush();
        searchAnswer = () => [200, { devs: [ANA, ME] }];
        AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
        await view.report('reportProfileSaved', { ...ME, techs: ['ReactJS', 'Go'] });
        expect(searches).toEqual([{ ...SEARCHED_AT, techs: 'ReactJS' }, { ...SEARCHED_AT, techs: 'ReactJS' }]);
        expect(announced()).toEqual([]);
        expect(view.text('search-error')).toEqual([NEEDS_TECH]);
      });
    });

    describe('an older valid search answering after a newer valid search answered (QA-MS-4)', () => {
      const GUI = { ...ANA, _id: 'gui', github_username: 'gui', name: 'Gui', techs: ['Go'] };

      async function olderAnswersLast(view, older) {
        await view.search('ReactJS');
        await view.search('Go');
        expect(view.markers()).toContain('gui');
        expect(view.markers()).not.toContain('ana');
        AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
        fakeSocket.connect.mockClear();
        older.resolve([200, { devs: [ANA] }]);
        await view.flush();
      }

      it('is dropped: the newer results, subscription and silence stay', async () => {
        const older = deferred();
        searchAnswer = (params) => (params.techs === 'ReactJS' ? older.promise : [200, { devs: [GUI] }]);
        const view = await mount();
        await olderAnswersLast(view, older);
        expect(view.markers()).toEqual(['gui']);
        expect(fakeSocket.io.opts.query.techs).toBe('Go');
        expect(fakeSocket.connect).not.toHaveBeenCalled();
        expect(announced()).toEqual([]);
        expect(view.has('search-error')).toBe(false);
      });

      it('does not become the last search: a save refreshes the newer techs (spec 14 AC-28)', async () => {
        meAnswer = () => [200, ME];
        const older = deferred();
        searchAnswer = (params) => (params.techs === 'ReactJS' ? older.promise : [200, { devs: [GUI, ME] }]);
        const view = await mount();
        await olderAnswersLast(view, older);
        searches.length = 0;
        await view.report('reportProfileSaved', { ...ME, techs: ['Go'] });
        expect(searches).toEqual([{ ...SEARCHED_AT, techs: 'Go' }]);
      });

      it('an older search that answers first still shows until the newer one answers', async () => {
        const older = deferred();
        const newer = deferred();
        searchAnswer = (params) => (params.techs === 'ReactJS' ? older.promise : newer.promise);
        const view = await mount();
        await view.search('ReactJS');
        await view.search('Go');
        older.resolve([200, { devs: [ANA] }]);
        await view.flush();
        expect(view.markers()).toEqual(['ana']);
        newer.resolve([200, { devs: [GUI] }]);
        await view.flush();
        expect(view.markers()).toEqual(['gui']);
        expect(fakeSocket.io.opts.query.techs).toBe('Go');
        expect(announced()).toEqual(['1 dev encontrado']);
      });
    });

    it('the search key searches the field\'s own text (onSubmitEditing\'s nativeEvent.text)', async () => {
      const view = await mount();
      await view.type('');
      // The field already holds "Go" when the key is pressed, before the state caught up.
      await act(async () => { view.input().props.onSubmitEditing({ nativeEvent: { text: 'Go' } }); });
      await view.flush();
      expect(searches).toEqual([{ ...SEARCHED_AT, techs: 'Go' }]);
    });

    it('" ReactJS, " is a valid search, sent as typed (AC-21, R21)', async () => {
      const view = await mount();
      await view.search(' ReactJS, ');
      expect(searches).toEqual([{ ...SEARCHED_AT, techs: ' ReactJS, ' }]);
      expect(view.has('search-error')).toBe(false);
    });

    it.each([
      ['a 500', [500, { code: 'internal_error' }], MESSAGES.searchFailed],
      ['a network error', [0, null], MESSAGES.searchFailed],
      ['a 503 profile_busy', [503, { code: 'profile_busy' }], MESSAGES.profileBusy],
    ])('a valid search that gets %s keeps today\'s message (AC-22)', async (_label, answer, message) => {
      searchAnswer = () => answer;
      const view = await mount();
      await view.search('ReactJS');
      expect(view.text('search-error')).toEqual([message]);
      expect(announced()).toEqual([message]);
    });

    it('the search button stays enabled with an empty field (R22, Q3)', async () => {
      const view = await mount();
      const button = view.pressable('search-button');
      expect(button.props.disabled).toBeFalsy();
      expect(button.props.accessibilityState).toBeUndefined();
    });
  });

  describe('the keyboard (R16 to R18)', () => {
    it('the field shows a search return key (R16)', async () => {
      const view = await mount();
      expect(view.input().props.returnKeyType).toBe('search');
    });

    it('"Buscar" and the search key each run one search, with the same request, and close the keyboard (AC-13, AC-14)', async () => {
      searchAnswer = () => [200, { devs: [ANA] }];
      const view = await mount();
      await view.search('ReactJS');
      expect(searches).toEqual([{ ...SEARCHED_AT, techs: 'ReactJS' }]);
      expect(dismiss).toHaveBeenCalledTimes(1);

      await view.submit();
      expect(searches).toEqual([{ ...SEARCHED_AT, techs: 'ReactJS' }, { ...SEARCHED_AT, techs: 'ReactJS' }]);
      expect(dismiss).toHaveBeenCalledTimes(2);
      expect(view.markers()).toEqual(['ana']);
    });

    it('closes the keyboard at once, before the answer, and also when the search fails (R17, AC-15)', async () => {
      const pending = deferred();
      searchAnswer = () => pending.promise;
      const view = await mount();
      await view.type('ReactJS');
      await view.submit();
      expect(searches).toHaveLength(1);
      expect(dismiss).toHaveBeenCalledTimes(1);
      pending.resolve([500, {}]);
      await view.flush();
      expect(view.text('search-error')).toEqual([MESSAGES.searchFailed]);
      expect(dismiss).toHaveBeenCalledTimes(1);
    });

    it('a row\'s "Ver perfil" takes the first tap with the keyboard open (AC-16)', async () => {
      searchAnswer = () => [200, { devs: [ANA] }];
      const view = await mount();
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      const [list] = view.renderer.root.findAll((node) => node.props.testID === 'nearby-list' && Array.isArray(node.props.data));
      expect(list.props.keyboardShouldPersistTaps).toBe('handled');
      await view.press('nearby-item-profile-ana');
      expect(view.navigate).toHaveBeenCalledWith('Profile', { github_username: 'ana' });
    });

    it('the banner\'s buttons take the first tap with the keyboard open', async () => {
      const view = await mount();
      const [scroll] = view.renderer.root.findAll((node) => node.props.testID === 'profile-banner-scroll' && node.props.keyboardShouldPersistTaps);
      expect(scroll.props.keyboardShouldPersistTaps).toBe('handled');
    });
  });

  describe('text size caps (R1 to R3)', () => {
    /** Every host Text and TextInput on screen: [what, maxFontSizeMultiplier, allowFontScaling]. */
    const caps = (view) => view.renderer.root
      .findAll((node) => node.type === 'Text' || node.type === 'TextInput')
      .map((node) => [node.props.testID || [node.props.children].flat().join(''), node.props.maxFontSizeMultiplier, node.props.allowFontScaling]);

    it('2.0 on the search field, the toggle, the map view\'s error and the banner; nothing else in the map view', async () => {
      const view = await mount();
      await view.press('search-button');
      expect(caps(view)).toEqual([
        ['search-input', 2, undefined],
        ['Ver lista', 2, undefined],
        ['search-error', 2, undefined],
        ['profile-banner-text', 2, undefined],
        ['Criar perfil', 2, undefined],
        ['Agora não', 2, undefined],
      ]);
    });

    it('in the list view the error is capped at 2.0; rows and the empty state have no cap (R2)', async () => {
      searchAnswer = () => [200, { devs: [ANA, BRUNO] }];
      const view = await mount();
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      await view.search('');
      const found = caps(view);
      expect(found.filter(([, cap]) => cap !== undefined)).toEqual([
        ['search-input', 2, undefined],
        ['Ver mapa', 2, undefined],
        ['search-error', 2, undefined],
        ['profile-banner-text', 2, undefined],
        ['Criar perfil', 2, undefined],
        ['Agora não', 2, undefined],
      ]);
      const rowTexts = found.filter(([what]) => /^nearby-item-|^Ver perfil$/.test(what));
      expect(rowTexts.map(([what]) => what)).toEqual([
        'nearby-item-name-ana', 'nearby-item-techs-ana', 'nearby-item-bio-ana', 'Ver perfil',
        'nearby-item-name-bruno', 'nearby-item-techs-bruno', 'nearby-item-no-profile-bruno',
      ]);
      // Font scaling stays on everywhere (R1).
      expect(found.every(([, , allow]) => allow === undefined)).toBe(true);

      searchAnswer = () => [200, { devs: [] }];
      await view.search('Go');
      expect(caps(view).find(([what]) => what === 'nearby-list-empty')).toEqual(['nearby-list-empty', undefined, undefined]);
    });

    it('the caps are the spec\'s numbers', () => {
      expect(textScale.CONTROL_TEXT_CAP).toBe(2);
      expect(textScale.HEADER_TEXT_CAP).toBe(1.5);
      expect(textScale.BANNER_MAX_SHARE).toBe(0.4);
    });
  });

  describe('list rows at large text (R14)', () => {
    async function listed(scale) {
      setFontScale(scale);
      searchAnswer = () => [200, { devs: [ANA] }];
      const view = await mount();
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      return view;
    }

    it.each([[1], [1.3], [1.49]])('font scale %s: "Ver perfil" beside the details, the bio at most 3 lines', async (scale) => {
      const view = await listed(scale);
      const [row] = view.byTestId('nearby-item-ana');
      expect(flat(row).flexDirection).toBe('row');
      expect(view.byTestId('nearby-item-bio-ana')[0].props.numberOfLines).toBe(3);
      expect(flat(view.byTestId('nearby-item-profile-ana')[0]).marginLeft).toBe(10);
    });

    it.each([[1.5], [2], [3.1]])('font scale %s: "Ver perfil" below the details, which keep the full width; the whole bio (AC-11)', async (scale) => {
      const view = await listed(scale);
      const [row] = view.byTestId('nearby-item-ana');
      expect(flat(row).flexDirection).toBe('column');
      const [details] = row.findAll((node) => typeof node.type === 'string' && node.props.accessible === true && node.props.accessibilityRole !== 'button');
      expect(flat(details).flex).toBeUndefined();
      expect(flat(details).alignSelf).toBe('stretch');
      expect(view.byTestId('nearby-item-bio-ana')[0].props.numberOfLines).toBeUndefined();
      const button = flat(view.byTestId('nearby-item-profile-ana')[0]);
      expect(button).toMatchObject({ marginTop: 10, alignSelf: 'flex-start' });
      expect(button.minHeight).toBeGreaterThanOrEqual(44);
      expect(button.minWidth).toBeGreaterThanOrEqual(44);
      // Still the only way to the profile, and it opens it.
      await view.press('nearby-item-profile-ana');
      expect(view.navigate).toHaveBeenCalledWith('Profile', { github_username: 'ana' });
    });

    it('follows a text size change while the list is open (R10)', async () => {
      const view = await listed(1);
      expect(flat(view.byTestId('nearby-item-ana')[0]).flexDirection).toBe('row');
      setFontScale(2);
      await view.flush();
      expect(flat(view.byTestId('nearby-item-ana')[0]).flexDirection).toBe('column');
    });
  });

  // QA-MS-6: on iOS a live text size change left the capped texts in their old boxes, clipped, so
  // those pieces mount again at a new scale (a new host instance), and nothing else does.
  describe('a text size change while the app is open remounts only the capped pieces (R10, QA-MS-6)', () => {
    // The host instance react-test-renderer keeps for a node: a new one means a new mount.
    // Exactly one node per testID: a key shared by siblings left old copies on screen (QA-MS-7).
    const hostOf = (view, testID) => {
      const nodes = view.byTestId(testID);
      if (nodes.length !== 1) throw new Error(`${nodes.length} nodes with ${testID}, expected 1`);
      return nodes[0]._fiber.stateNode;
    };
    let consoleError;
    beforeEach(() => { consoleError = jest.spyOn(console, 'error'); });
    afterEach(() => {
      const duplicateKeys = consoleError.mock.calls.filter((args) => args.some((arg) => /same key/.test(String(arg))));
      consoleError.mockRestore();
      expect(duplicateKeys).toEqual([]);
    });
    const CAPPED = ['nearby-list-toggle', 'search-error', 'profile-banner', 'profile-banner-text', 'profile-banner-create'];
    const KEPT = ['map-view', 'search-input', 'map-overlay', 'nearby-list', 'nearby-item-ana'];

    async function onTheList() {
      searchAnswer = (params) => (params.techs === 'ReactJS' ? [200, { devs: [ANA] }] : [500, {}]);
      const view = await mount();
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      await view.search('Go');
      await view.type('Go, Vue');
      expect(view.text('search-error')).toEqual([MESSAGES.searchFailed]);
      return view;
    }

    it.each([[1, 2], [2, 3.1], [1, 1.3]])('from %s to %s: the toggle, the search error and the banner mount again, once each', async (before, after) => {
      setFontScale(before);
      const view = await onTheList();
      const capped = Object.fromEntries(CAPPED.map((testID) => [testID, hostOf(view, testID)]));
      setFontScale(after);
      await view.flush();
      CAPPED.forEach((testID) => {
        expect([testID, hostOf(view, testID) === capped[testID]]).toEqual([testID, false]);
      });
      // And back: still one of each.
      setFontScale(before);
      await view.flush();
      CAPPED.forEach((testID) => expect([testID, view.byTestId(testID).length]).toEqual([testID, 1]));
    });

    it('the map, the search field, the list and the screen\'s state stay as they are', async () => {
      const view = await onTheList();
      const kept = Object.fromEntries(KEPT.map((testID) => [testID, hostOf(view, testID)]));
      const searchesBefore = searches.length;
      setFontScale(2);
      await view.flush();
      KEPT.forEach((testID) => {
        expect([testID, hostOf(view, testID) === kept[testID]]).toEqual([testID, true]);
      });
      expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
      expect(view.input().props.value).toBe('Go, Vue');
      expect(view.rows()).toEqual(['ana']);
      expect(view.has('nearby-list')).toBe(true);
      expect(view.text('search-error')).toEqual([MESSAGES.searchFailed]);
      expect(searches.length).toBe(searchesBefore);
      expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    });

    it('the map view\'s search error mounts again too, and the same scale remounts nothing', async () => {
      searchAnswer = () => [500, {}];
      const view = await mount();
      await view.search('ReactJS');
      const error = hostOf(view, 'search-error');
      const toggle = hostOf(view, 'nearby-list-toggle');
      setFontScale(1);
      await view.flush();
      expect(hostOf(view, 'search-error')).toBe(error);
      expect(hostOf(view, 'nearby-list-toggle')).toBe(toggle);
      setFontScale(1.5);
      await view.flush();
      expect(hostOf(view, 'search-error')).not.toBe(error);
      expect(hostOf(view, 'nearby-list-toggle')).not.toBe(toggle);
      expect(view.text('search-error')).toEqual([MESSAGES.searchFailed]);
      // A second change with the map's error up: still exactly one toggle and one error (QA-MS-7).
      setFontScale(2);
      await view.flush();
      ['nearby-list-toggle', 'search-error', 'map-view', 'search-input'].forEach((testID) => {
        expect([testID, view.byTestId(testID).length]).toEqual([testID, 1]);
      });
      expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
    });
  });

  describe('layout without fixed offsets (R11, R12, R13, R15)', () => {
    // QA-MS-5: both spread StyleSheet.absoluteFillObject, which React Native 0.86 no longer has, so
    // they were laid out under the map instead of over it.
    it('the overlay and the list backdrop each cover the whole map area', async () => {
      const view = await mount();
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      ['map-overlay', 'nearby-list-backdrop'].forEach((testID) => {
        const style = flat(view.byTestId(testID)[0]);
        expect([testID, style.position, style.top, style.left, style.right, style.bottom])
          .toEqual([testID, 'absolute', 0, 0, 0, 0]);
      });
    });

    it('search form, toggle and error in one column over the map, then the list; none has a fixed position', async () => {
      searchAnswer = () => [200, { devs: [ANA] }];
      const view = await mount();
      await view.search('');
      const [overlay] = view.byTestId('map-overlay');
      expect(overlay.props.pointerEvents).toBe('box-none');
      const ids = ['search-input', 'search-button', 'nearby-list-toggle', 'search-error'];
      const inOverlay = () => overlay.findAll((node) => typeof node.type === 'string'
        && [...ids, 'nearby-list'].includes(node.props.testID)).map((node) => node.props.testID);
      expect(inOverlay()).toEqual(ids);
      ids.forEach((testID) => {
        const style = flat(view.byTestId(testID)[0]);
        expect([testID, style.position, style.top]).toEqual([testID, undefined, undefined]);
      });
      // The error wraps onto as many lines as it needs (R13).
      expect(view.byTestId('search-error')[0].props.numberOfLines).toBeUndefined();

      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      await view.search(',');
      expect(inOverlay()).toEqual(['search-input', 'search-button', 'nearby-list-toggle', 'search-error', 'nearby-list']);
      // The list's container follows the controls in the column, with a gap of at least 8 pt.
      const [list] = view.byTestId('nearby-list');
      let container = list.parent;
      while (container && !(typeof container.type === 'string' && container.findAll((node) => node.props.testID === 'search-error').length > 0)) {
        container = container.parent;
      }
      const containerStyle = flat(container);
      expect(containerStyle.position).toBeUndefined();
      expect(containerStyle.top).toBeUndefined();
      expect(containerStyle.flex).toBe(1);
      expect(containerStyle.marginTop).toBeGreaterThanOrEqual(8);
      expect(view.byTestId('search-error')[0].props.numberOfLines).toBeUndefined();
    });

    it('the field and the button grow with the text, 50 pt at least (R12)', async () => {
      const view = await mount();
      const input = flat(view.byTestId('search-input')[0]);
      expect(input.minHeight).toBe(50);
      expect(input.height).toBeUndefined();
      const button = flat(view.pressable('search-button'));
      expect(button.minHeight).toBe(50);
      expect(button.height).toBeUndefined();
    });

    it('screen readers: field, button, toggle, error, rows, banner (R15)', async () => {
      searchAnswer = () => [200, { devs: [ANA] }];
      const view = await mount();
      await view.search('ReactJS');
      await view.press('nearby-list-toggle');
      await view.search('');
      const order = view.renderer.root
        .findAll((node) => typeof node.type === 'string' && ['search-input', 'search-button', 'nearby-list-toggle', 'search-error',
          'nearby-item-ana', 'profile-banner'].includes(node.props.testID))
        .map((node) => node.props.testID);
      expect(order).toEqual(['search-input', 'search-button', 'nearby-list-toggle', 'search-error', 'nearby-item-ana', 'profile-banner']);
    });
  });

  describe('the banner\'s height bound (R4 to R6)', () => {
    it('at most 40% of the map screen, safe area included, following its laid-out height (AC-1)', async () => {
      const view = await mount({ insets: { top: 0, left: 0, right: 0, bottom: 34 } });
      await view.layoutScreen(768);
      const [banner] = view.byTestId('profile-banner');
      expect(flat(banner).maxHeight).toBe(307); // floor(768 * 0.4)
      const [scroll] = view.byTestId('profile-banner-scroll');
      // 307 - 12 (top padding) - 12 (bottom padding) - 1 (border) - 34 (home indicator)
      expect(flat(scroll).maxHeight).toBe(248);
      expect(flat(banner).paddingBottom).toBe(46);

      await view.layoutScreen(500);
      expect(flat(view.byTestId('profile-banner')[0]).maxHeight).toBe(200);
      expect(flat(view.byTestId('profile-banner-scroll')[0]).maxHeight).toBe(141);
    });

    it('before the first layout, bounded by the window\'s height', async () => {
      const view = await mount();
      const [banner] = view.byTestId('profile-banner');
      expect(flat(banner).maxHeight).toBe(Math.floor(Dimensions.get('window').height * 0.4));
    });

    it('scrolls inside itself, never truncating its text; it does not bounce while everything fits (R5, AC-2, AC-4)', async () => {
      const view = await mount();
      const [scroll] = view.renderer.root.findAll((node) => node.props.testID === 'profile-banner-scroll' && node.props.alwaysBounceVertical !== undefined);
      expect(scroll.props.alwaysBounceVertical).toBe(false);
      expect(flat(scroll).flexGrow).toBe(0);
      const [text] = view.byTestId('profile-banner-text');
      expect(text.props.numberOfLines).toBeUndefined();
      expect(text.props.ellipsizeMode).toBeUndefined();
      // Its texts, actions and testIDs are those of spec 14 (R6).
      ['profile-banner-create', 'profile-banner-dismiss'].forEach((testID) => {
        expect(scroll.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function').length).toBeGreaterThan(0);
      });
      await view.press('profile-banner-create');
      expect(view.navigate).toHaveBeenCalledWith('MyProfile');
    });

    it('bannerScrollMaxHeight: no bound without a maxHeight; never less than one button', () => {
      expect(bannerScrollMaxHeight(undefined, 34)).toBeUndefined();
      expect(bannerScrollMaxHeight(400, 0)).toBe(375);
      expect(bannerScrollMaxHeight(60, 34)).toBe(44);
      expect(textScale.bannerMaxHeight(874)).toBe(349);
    });

    it('the banner alone, without a bound, has no maxHeight (as in spec 14)', () => {
      let renderer;
      act(() => {
        renderer = TestRenderer.create(<ProfileBanner onCreate={() => {}} onDismiss={() => {}} />);
      });
      const [banner] = renderer.root.findAll((node) => node.props.testID === 'profile-banner' && typeof node.type === 'string');
      expect(flat(banner).maxHeight).toBeUndefined();
      act(() => renderer.unmount());
    });
  });

  describe('header thresholds (R9)', () => {
    it('the username shows up to font scale 1.3 and not above', () => {
      expect([1, 1.15, 1.3].map(textScale.headerShowsUsername)).toEqual([true, true, true]);
      expect([1.31, 1.5, 2, 3.1].map(textScale.headerShowsUsername)).toEqual([false, false, false, false]);
      expect([1.49, 1.5].map(textScale.rowIsStacked)).toEqual([false, true]);
    });
  });
});
