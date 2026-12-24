// src/pages/MyProfile.js + src/components/TechChips.js: "Meu perfil" (spec
// dev/docs/14-mobile-profile-spec.md: entry, chips, create and edit (delivery 1), delete and what
// the map learns of each change (delivery 2)). The real api
// service (its interceptors run) with a fake HTTP adapter, the real ProfileProvider; expo-location,
// the session token and useSession are mocked. routes.test.js covers the header entry and the real
// session (401, "Sair").
import React, { useEffect, useState } from 'react';
import { StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

// A cold Jest cache on a loaded machine has pushed the first render past Jest's 5 s default.
jest.setTimeout(30000);

jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
jest.mock('../../../mobile/src/services/session', () => ({ getToken: jest.fn() }));
const mockSession = { signOut: jest.fn() };
jest.mock('../../../mobile/src/SessionContext', () => ({ useSession: () => mockSession }));

const Location = require('expo-location');
const { AccessibilityInfo, AppState, KeyboardAvoidingView, Linking, Platform } = require('react-native');
const { getToken } = require('../../../mobile/src/services/session');
const { default: api, setUnauthorizedHandler } = require('../../../mobile/src/services/api');
const {
  ProfileProvider, useMapProfile, useProfileState, useReportMapRegion, OWN_PROFILE, PROFILE_CHANGE,
} = require('../../../mobile/src/ProfileContext');
const { default: MyProfile } = require('../../../mobile/src/pages/MyProfile');
const { HeaderHeightContext } = require('@react-navigation/elements');
const { LOCATION_TIMEOUT_MS, LOCATION_ACCURACY } = require('../../../mobile/src/services/location');

const USER = { github_id: 1, github_username: 'octocat' };
const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const REGION = { latitude: -23.56, longitude: -46.64, latitudeDelta: 0.04, longitudeDelta: 0.04 };
const GRANTED = { granted: true, status: 'granted', canAskAgain: true };
const DENIED = { granted: false, status: 'denied', canAskAgain: true };
const BLOCKED = { granted: false, status: 'denied', canAskAgain: false };
const GRINNING = String.fromCodePoint(0x1f600);

const SAVED = {
  _id: 'me',
  github_id: 1,
  github_username: 'octocat',
  techs: ['ReactJS', 'Node.js', 'Go'],
  location: { type: 'Point', coordinates: [-46.7, -23.6] },
};

const NO_PROFILE = [404, { error: 'Developer not found', code: 'dev_not_found', details: ['register with POST /devs'] }];

/** What the backend stores for a create or update body (split and trimmed, GeoJSON). */
const storedFrom = (body, base = {}) => ({
  ...base,
  _id: 'me',
  github_id: 1,
  github_username: 'octocat',
  techs: String(body.techs).split(',').map((tech) => tech.trim()).filter(Boolean),
  location: { type: 'Point', coordinates: [body.longitude, body.latitude] },
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// --- Fake backend ------------------------------------------------------------------------------
// backend['GET /devs/me'] etc.: (body) => [status, data] or a promise of it. Status 0 is no
// answer, 'timeout' the client's timeout.
let backend;
let requests;

function installBackend() {
  api.defaults.adapter = async (config) => {
    const key = `${config.method.toUpperCase()} ${config.url}`;
    const body = config.data ? JSON.parse(config.data) : undefined;
    requests.push({ key, body, authorization: config.headers.Authorization });
    const handler = backend[key];
    if (!handler) throw Object.assign(new Error(`unexpected ${key}`), { config });
    const [status, data] = await handler(body);
    if (status === 0) throw Object.assign(new Error('Network Error'), { config, code: 'ERR_NETWORK' });
    if (status === 'timeout') throw Object.assign(new Error('timeout of 15000ms exceeded'), { config, code: 'ECONNABORTED' });
    const response = { status, statusText: String(status), headers: {}, config, data };
    if (status >= 400) throw Object.assign(new Error(`Request failed with status code ${status}`), { config, response });
    return response;
  };
}

const writes = () => requests.filter((request) => request.key !== 'GET /devs/me');

// --- Rendering ---------------------------------------------------------------------------------
let fakeTimers = false;
function useFakeTimers() {
  jest.useFakeTimers();
  fakeTimers = true;
}
async function settle() {
  if (fakeTimers) await jest.advanceTimersByTimeAsync(0);
  else await new Promise((resolve) => setTimeout(resolve, 0));
}

let setProbeRegion;
/** Plays the map screen: reports `region` (or none) to the ProfileProvider. */
function RegionProbe({ initial }) {
  const report = useReportMapRegion();
  const [region, setRegion] = useState(initial);
  setProbeRegion = setRegion;
  useEffect(() => { report(region); }, [report, region]);
  return null;
}
let profileState;
// What the map screen reads: the banner and the last change.
let mapState;
function StateProbe() {
  profileState = useProfileState().ownProfile;
  mapState = useMapProfile();
  return null;
}

let mounted = [];
let appStateListeners;

/** Mounts "Meu perfil" (with the map region `region`, null for none) and lets it load. */
async function mount({ region = null, headerHeight } = {}) {
  let renderer;
  const screen = (
    <ProfileProvider session={USER}>
      <RegionProbe initial={region} />
      <StateProbe />
      <MyProfile />
    </ProfileProvider>
  );
  await act(async () => {
    renderer = TestRenderer.create(
      headerHeight === undefined
        ? screen
        : <HeaderHeightContext.Provider value={headerHeight}>{screen}</HeaderHeightContext.Provider>,
      // Host refs (focus requests, AC-40) are plain objects naming the element.
      { createNodeMock: (element) => ({ testID: element.props.testID }) },
    );
  });
  mounted.push(renderer);
  const view = {
    renderer,
    async flush() {
      await act(async () => { await settle(); });
      await act(async () => { await settle(); });
    },
    async advance(ms) {
      await act(async () => { await jest.advanceTimersByTimeAsync(ms); });
    },
    byTestId: (testID) => renderer.root.findAll((node) => node.props.testID === testID && typeof node.type === 'string'),
    has: (testID) => view.byTestId(testID).length > 0,
    text: (testID) => {
      const [node] = view.byTestId(testID);
      if (!node) return undefined;
      const { children } = node.props;
      return Array.isArray(children) ? children.join('') : children;
    },
    /** The deepest element with this testID that takes a press (the Pressable itself). */
    pressable: (testID) => {
      const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
      if (found.length === 0) throw new Error(`Nothing to press with testID ${testID}`);
      return found[found.length - 1];
    },
    /** A tap as the platform delivers it: nothing happens on a disabled control. */
    async press(testID) {
      const node = view.pressable(testID);
      if (node.props.disabled) return false;
      await act(async () => { node.props.onPress(); });
      await view.flush();
      return true;
    },
    /** A tap that lands before the re-render that disables the control (a fast double tap). */
    async pressNow(testID) {
      const node = view.pressable(testID);
      await act(async () => { node.props.onPress(); });
    },
    input: () => view.byTestId('profile-tech-input')[0],
    async type(text) {
      await act(async () => { view.input().props.onChangeText(text); });
    },
    async submit() {
      await act(async () => { view.input().props.onSubmitEditing({ nativeEvent: { text: view.input().props.value } }); });
    },
    async add(text) {
      await view.type(text);
      await view.press('profile-tech-add');
    },
    /** The chips' texts, in order (each by its index testID). */
    chips: () => renderer.root
      .findAll((node) => typeof node.type === 'string' && /^profile-tech-chip-\d+$/.test(String(node.props.testID)))
      .map((node) => node.props.children),
    removeButton: (index) => view.pressable(`profile-tech-remove-${index}`),
    saveLabel: () => view.pressable('profile-save').props.accessibilityLabel,
    async unmount() {
      await act(async () => renderer.unmount());
      mounted = mounted.filter((r) => r !== renderer);
    },
  };
  await view.flush();
  return view;
}

const announced = () => AccessibilityInfo.announceForAccessibilityWithOptions.mock.calls;
const announcedTexts = () => announced().map(([message]) => message);

describe('MyProfile', () => {
  let warn;
  let consoleError;
  let unauthorized;
  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    consoleError = jest.spyOn(console, 'error');
    [
      Location.requestForegroundPermissionsAsync,
      Location.getForegroundPermissionsAsync,
      Location.getCurrentPositionAsync,
      AppState.addEventListener,
      Linking.openSettings,
      AccessibilityInfo.announceForAccessibilityWithOptions,
      AccessibilityInfo.sendAccessibilityEvent,
    ].forEach((mock) => mock.mockReset());
    Location.requestForegroundPermissionsAsync.mockResolvedValue(GRANTED);
    Location.getForegroundPermissionsAsync.mockResolvedValue(GRANTED);
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    appStateListeners = new Set();
    AppState.addEventListener.mockImplementation((event, fn) => {
      if (event === 'change') appStateListeners.add(fn);
      return { remove: jest.fn(() => { appStateListeners.delete(fn); }) };
    });
    Linking.openSettings.mockResolvedValue(undefined);
    getToken.mockReturnValue('token-1');
    mockSession.signOut = jest.fn();
    unauthorized = jest.fn();
    setUnauthorizedHandler(unauthorized);
    requests = [];
    backend = {
      'GET /devs/me': () => NO_PROFILE,
      'POST /devs': (body) => [200, storedFrom(body)],
      'PUT /devs/me': (body) => [200, storedFrom(body)],
      'DELETE /devs/me': () => [204, ''],
    };
    installBackend();
  });
  afterEach(async () => {
    for (const renderer of mounted) await act(async () => renderer.unmount());
    mounted = [];
    setUnauthorizedHandler(null);
    // No React warning (state updates after unmount, act, keys): a late answer is dropped quietly.
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
    warn.mockRestore();
    if (fakeTimers) {
      jest.useRealTimers();
      fakeTimers = false;
    }
  });

  describe('profile state (R11, AC-4, AC-5)', () => {
    it('AC-4: while GET /devs/me runs, "Carregando seu perfil..." and no form', async () => {
      const pending = deferred();
      backend['GET /devs/me'] = () => pending.promise;
      const view = await mount();
      expect(view.has('my-profile-screen')).toBe(true);
      expect(view.has('profile-loading')).toBe(true);
      const [loading] = view.byTestId('profile-loading');
      expect(loading.props.accessibilityLabel).toBe('Carregando seu perfil...');
      expect(loading.props.accessibilityState).toEqual({ busy: true });
      expect(view.has('profile-tech-input')).toBe(false);
      expect(view.has('profile-save')).toBe(false);
      // The screen's own read, and the ProfileProvider's once per session (for the map's banner).
      expect(requests.map((r) => r.key)).toEqual(['GET /devs/me', 'GET /devs/me']);
      expect(requests.every((r) => r.authorization === 'Bearer token-1')).toBe(true);
      pending.resolve(NO_PROFILE);
      await view.flush();
      expect(view.has('profile-loading')).toBe(false);
    });

    it.each([
      ['no answer', () => [0]],
      ['a timeout', () => ['timeout']],
      ['429', () => [429, { code: 'rate_limited' }]],
      ['500', () => [500, { error: 'Internal Server Error', code: 'internal_error' }]],
      ['a 404 that is not dev_not_found', () => [404, { error: 'Not Found', code: 'not_found' }]],
    ])('AC-5: %s shows "Não foi possível carregar seu perfil." with a retry, and no form', async (_, failure) => {
      backend['GET /devs/me'] = failure;
      const view = await mount();
      expect(view.text('profile-load-error')).toBe('Não foi possível carregar seu perfil.');
      expect(view.pressable('profile-load-retry').props.accessibilityLabel).toBe('Tentar novamente');
      expect(view.has('profile-tech-input')).toBe(false);
      expect(view.has('profile-save')).toBe(false);
      expect(view.has('profile-banner')).toBe(false);
      expect(announcedTexts()).toContain('Não foi possível carregar seu perfil.');
      // Unknown: no permission prompt either.
      expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
      expect(profileState.status).toBe(OWN_PROFILE.UNKNOWN);

      // The retry shows the right form: the edit form when there is a profile...
      backend['GET /devs/me'] = () => [200, SAVED];
      await view.press('profile-load-retry');
      expect(view.has('profile-load-error')).toBe(false);
      expect(view.saveLabel()).toBe('Atualizar');
      expect(view.chips()).toEqual(['ReactJS', 'Node.js', 'Go']);
    });

    it('AC-5: a retry that finds no profile shows the registration form', async () => {
      backend['GET /devs/me'] = () => [500, {}];
      const view = await mount();
      backend['GET /devs/me'] = () => NO_PROFILE;
      await view.press('profile-load-retry');
      expect(view.saveLabel()).toBe('Salvar');
      // The ProfileProvider's read, the screen's, and the retry.
      expect(requests.filter((r) => r.key === 'GET /devs/me')).toHaveLength(3);
    });

    it('a 401 goes to the session handler and shows no profile error', async () => {
      backend['GET /devs/me'] = () => [401, { code: 'token_expired' }];
      const view = await mount();
      expect(unauthorized).toHaveBeenCalledWith('token_expired', 'token-1');
      expect(view.has('profile-load-error')).toBe(false);
      expect(view.has('profile-error')).toBe(false);
    });

    it('reports the profile state it learned to ProfileContext (for the banner, spec delivery 2)', async () => {
      await mount();
      expect(profileState).toEqual({ status: OWN_PROFILE.NONE, dev: null });
      backend['GET /devs/me'] = () => [200, SAVED];
      await mount();
      expect(profileState).toEqual({ status: OWN_PROFILE.REGISTERED, dev: SAVED });
    });

    it('without a session token it loads nothing', async () => {
      getToken.mockReturnValue(null);
      const view = await mount();
      expect(requests).toEqual([]);
      expect(view.has('profile-loading')).toBe(true);
    });
  });

  describe('register (US-1)', () => {
    it('AC-6: empty field with "Adicionar", no chips, "0 de 30 techs", my position, the disclosure and "Salvar"', async () => {
      const view = await mount();
      expect(view.input().props.value).toBe('');
      expect(view.input().props.placeholder).toBe('Ex.: ReactJS');
      expect(view.pressable('profile-tech-add').findAllByProps({ children: 'Adicionar' }).length).toBeGreaterThan(0);
      expect(view.chips()).toEqual([]);
      expect(view.text('profile-tech-count')).toBe('0 de 30 techs');
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
      expect(view.text('profile-location-disclosure')).toBe('Sua localização fica visível para outros devs conectados ao DevRadar.');
      expect(view.saveLabel()).toBe('Salvar');
      // The registration form opening may ask (R10), once, with the map screen's accuracy.
      expect(Location.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(Location.getCurrentPositionAsync).toHaveBeenCalledWith({ accuracy: LOCATION_ACCURACY });
      expect(view.has('profile-delete')).toBe(false);
    });

    it('AC-6: while the position is read, "Obtendo sua localização…" (busy)', async () => {
      Location.getCurrentPositionAsync.mockReturnValue(new Promise(() => {}));
      const view = await mount();
      const [loading] = view.byTestId('profile-location-loading');
      expect(loading.props.accessibilityLabel).toBe('Obtendo sua localização…');
      expect(loading.props.accessibilityState).toEqual({ busy: true });
      expect(view.has('profile-location-value')).toBe(false);
      expect(view.pressable('profile-location-device').props.disabled).toBe(true);
    });

    it('AC-7, AC-8: "Salvar" reads "Salvando…" while saving, sends one comma-separated techs string, then edit mode with "Perfil criado"', async () => {
      const pending = deferred();
      backend['POST /devs'] = () => pending.promise;
      const view = await mount();
      await view.add('ReactJS');
      await view.add('Node.js');
      await view.press('profile-save');

      expect(view.saveLabel()).toBe('Salvando…');
      expect(view.pressable('profile-save').props.accessibilityState).toEqual({ disabled: true, busy: true });
      expect(writes()).toEqual([{
        key: 'POST /devs',
        body: { techs: 'ReactJS,Node.js', latitude: -23.5505, longitude: -46.6333 },
        authorization: 'Bearer token-1',
      }]);

      pending.resolve([200, storedFrom(writes()[0].body)]);
      await view.flush();
      expect(view.saveLabel()).toBe('Atualizar');
      expect(view.text('profile-notice')).toBe('Perfil criado');
      expect(view.chips()).toEqual(['ReactJS', 'Node.js']);
      expect(view.text('profile-location-value')).toBe('Localização salva: -23.5505, -46.6333');
      expect(view.has('profile-error')).toBe(false);
      expect(announced()).toContainEqual(['Perfil criado', { queue: true }]);
      expect(profileState.status).toBe(OWN_PROFILE.REGISTERED);

      // Edit mode now: the next save is an update.
      await view.press('profile-save');
      expect(writes().map((w) => w.key)).toEqual(['POST /devs', 'PUT /devs/me']);
    });

    it('AC-9: no chips and no usable text: nothing is sent, "Informe pelo menos uma tech."', async () => {
      const view = await mount();
      await view.press('profile-save');
      await view.type(' , ,');
      await view.press('profile-save');
      expect(writes()).toEqual([]);
      expect(view.text('profile-techs-error')).toBe('Informe pelo menos uma tech.');
      expect(announced()).toContainEqual(['Informe pelo menos uma tech.', { queue: true }]);
    });

    it('AC-10: no location: nothing is sent, "Defina sua localização antes de salvar."', async () => {
      Location.requestForegroundPermissionsAsync.mockResolvedValue(DENIED);
      const view = await mount();
      await view.add('ReactJS');
      await view.press('profile-save');
      expect(writes()).toEqual([]);
      expect(view.text('profile-location-error')).toContain('Defina sua localização antes de salvar.');
      expect(announced()).toContainEqual(['Defina sua localização antes de salvar.', { queue: true }]);
      // Both problems at once are both said.
      await view.press('profile-tech-remove-0');
      AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
      await view.press('profile-save');
      expect(announcedTexts()).toEqual(['Informe pelo menos uma tech. Defina sua localização antes de salvar.']);
    });

    it('AC-11: denied: the message with "Tentar novamente"; chips and field text stay through a retry', async () => {
      Location.requestForegroundPermissionsAsync.mockResolvedValue(DENIED);
      const view = await mount();
      expect(view.text('profile-location-error')).toBe('Permita o acesso à localização para usar sua posição atual.');
      expect(view.has('profile-open-settings')).toBe(false);
      expect(view.has('profile-location-value')).toBe(false);
      await view.add('ReactJS');
      await view.type('Go');

      await view.press('profile-location-retry');
      expect(Location.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(2);
      expect(view.chips()).toEqual(['ReactJS']);
      expect(view.input().props.value).toBe('Go');

      Location.requestForegroundPermissionsAsync.mockResolvedValue(GRANTED);
      await view.press('profile-location-retry');
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
      expect(view.has('profile-location-error')).toBe(false);
      expect(view.chips()).toEqual(['ReactJS']);
    });

    it('AC-11: blocked: "Abrir configurações" opens the settings, plus "Tentar novamente"', async () => {
      Location.requestForegroundPermissionsAsync.mockResolvedValue(BLOCKED);
      const view = await mount();
      expect(view.text('profile-location-error')).toBe('A localização está bloqueada para o DevRadar. Ative-a nas configurações do aparelho.');
      expect(view.pressable('profile-open-settings').props.accessibilityLabel).toBe('Abrir configurações');
      expect(view.has('profile-location-retry')).toBe(true);
      await view.press('profile-open-settings');
      expect(Linking.openSettings).toHaveBeenCalledTimes(1);
      // A failure to open them is logged, and the screen stays.
      Linking.openSettings.mockRejectedValue(new Error('no settings'));
      await view.press('profile-open-settings');
      expect(view.has('profile-open-settings')).toBe(true);
    });

    it('AC-12: back from the settings, the position is read without a new prompt', async () => {
      Location.requestForegroundPermissionsAsync.mockResolvedValue(BLOCKED);
      const view = await mount();
      expect(appStateListeners.size).toBe(1);
      Location.getForegroundPermissionsAsync.mockResolvedValue(GRANTED);
      await act(async () => { appStateListeners.forEach((fn) => fn('active')); });
      await view.flush();
      expect(Location.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(Location.getForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
      // No permission message any more: no listener either.
      expect(appStateListeners.size).toBe(0);
    });

    it('AC-12: still denied on return: the message stays; "background" changes check nothing', async () => {
      Location.requestForegroundPermissionsAsync.mockResolvedValue(DENIED);
      const view = await mount();
      Location.getForegroundPermissionsAsync.mockResolvedValue(DENIED);
      await act(async () => { appStateListeners.forEach((fn) => fn('background')); });
      expect(Location.getForegroundPermissionsAsync).not.toHaveBeenCalled();
      await act(async () => { appStateListeners.forEach((fn) => fn('active')); });
      await view.flush();
      expect(Location.getForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(view.text('profile-location-error')).toBe('Permita o acesso à localização para usar sua posição atual.');
    });

    it('AC-13: no position within 15 s is "unavailable" with a retry that works', async () => {
      useFakeTimers();
      Location.getCurrentPositionAsync.mockReturnValueOnce(new Promise(() => {}));
      const view = await mount();
      expect(view.has('profile-location-loading')).toBe(true);
      await view.advance(LOCATION_TIMEOUT_MS - 1);
      expect(view.has('profile-location-loading')).toBe(true);
      await view.advance(1);
      expect(view.text('profile-location-error')).toBe('Não foi possível obter sua localização. Verifique se ela está ativada e tente novamente');
      expect(view.has('profile-location-loading')).toBe(false);
      await view.press('profile-location-retry');
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
    });

    it('AC-13: location services off is "unavailable"', async () => {
      Location.getCurrentPositionAsync.mockRejectedValue(new Error('Location services are disabled'));
      const view = await mount();
      expect(view.text('profile-location-error')).toBe('Não foi possível obter sua localização. Verifique se ela está ativada e tente novamente');
      expect(view.has('profile-location-retry')).toBe(true);
      expect(view.pressable('profile-location-device').props.disabled).toBe(false);
    });

    it('R10: a read that answers after its timeout still counts, unless another location was chosen meanwhile', async () => {
      useFakeTimers();
      const late = deferred();
      Location.getCurrentPositionAsync.mockReturnValueOnce(late.promise);
      const view = await mount({ region: REGION });
      await view.advance(LOCATION_TIMEOUT_MS);
      expect(view.has('profile-location-error')).toBe(true);
      late.resolve(POSITION);
      await view.flush();
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');

      // Again, but the map's centre is chosen before the late answer: it is kept.
      const later = deferred();
      Location.getCurrentPositionAsync.mockReturnValueOnce(later.promise);
      await view.press('profile-location-device');
      await view.advance(LOCATION_TIMEOUT_MS);
      await view.press('profile-location-map');
      later.resolve({ coords: { latitude: 1, longitude: 2 } });
      await view.flush();
      expect(view.text('profile-location-value')).toBe('Centro do mapa: -23.56, -46.64');
    });

    it('R9: the position is sent as read, without rounding', async () => {
      Location.getCurrentPositionAsync.mockResolvedValue({ coords: { latitude: -23.550512345678, longitude: -46.633398765432 } });
      const view = await mount();
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.550512, -46.633399');
      await view.add('Go');
      await view.press('profile-save');
      expect(writes()[0].body).toEqual({ techs: 'Go', latitude: -23.550512345678, longitude: -46.633398765432 });
    });

    it('R9: "Usar o centro do mapa" is offered only while the map has a region', async () => {
      const view = await mount();
      expect(view.has('profile-location-map')).toBe(false);
      await act(async () => { setProbeRegion(REGION); });
      expect(view.pressable('profile-location-map').props.accessibilityLabel).toBe('Usar o centro do mapa');
      await act(async () => { setProbeRegion(null); });
      expect(view.has('profile-location-map')).toBe(false);
    });

    it('R9, R10: the map centre chosen while the device read runs is never overwritten, and is what is sent', async () => {
      const read = deferred();
      Location.getCurrentPositionAsync.mockReturnValue(read.promise);
      const view = await mount({ region: REGION });
      expect(view.has('profile-location-loading')).toBe(true);
      await view.press('profile-location-map');
      expect(view.text('profile-location-value')).toBe('Centro do mapa: -23.56, -46.64');
      expect(view.has('profile-location-loading')).toBe(false);
      expect(announced()).toContainEqual(['Centro do mapa: -23.56, -46.64', { queue: true }]);
      read.resolve(POSITION);
      await view.flush();
      expect(view.text('profile-location-value')).toBe('Centro do mapa: -23.56, -46.64');
      await view.add('Go');
      await view.press('profile-save');
      expect(writes()[0].body).toEqual({ techs: 'Go', latitude: -23.56, longitude: -46.64 });
    });

    it('QA-MP1-3: "Defina sua localização antes de salvar." goes once the read in flight at Salvar arrives', async () => {
      const read = deferred();
      Location.getCurrentPositionAsync.mockReturnValue(read.promise);
      const view = await mount();
      await view.add('Go');
      await view.press('profile-save');
      expect(writes()).toEqual([]);
      expect(view.text('profile-location-error')).toContain('Defina sua localização antes de salvar.');
      read.resolve(POSITION);
      await view.flush();
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
      expect(view.has('profile-location-error')).toBe(false);
      await view.press('profile-save');
      expect(writes()[0].body).toEqual({ techs: 'Go', latitude: -23.5505, longitude: -46.6333 });
    });

    it('R9: nothing is stored until "Salvar"', async () => {
      const view = await mount({ region: REGION });
      await view.add('Go');
      await view.press('profile-location-map');
      await view.press('profile-location-device');
      expect(writes()).toEqual([]);
    });

    it('AC-14: "Salvar" answered with a profile that differs: edit mode, my chips and location kept, "Você já tinha um perfil."', async () => {
      backend['POST /devs'] = () => [200, SAVED];
      const view = await mount();
      await view.add('Rust, Elm');
      await view.press('profile-save');
      expect(view.saveLabel()).toBe('Atualizar');
      expect(view.chips()).toEqual(['Rust', 'Elm']);
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
      expect(view.text('profile-notice')).toBe('Você já tinha um perfil. Seus dados continuam no formulário: toque em "Atualizar" para salvar.');
      expect(profileState).toEqual({ status: OWN_PROFILE.REGISTERED, dev: SAVED });
      // One tap from saving them.
      await view.press('profile-save');
      expect(writes()[1]).toMatchObject({ key: 'PUT /devs/me', body: { techs: 'Rust,Elm', latitude: -23.5505, longitude: -46.6333 } });
      expect(view.text('profile-notice')).toBe('Perfil atualizado');
    });

    it('AC-14: if what it answers matches what I sent, it behaves as AC-7', async () => {
      backend['POST /devs'] = (body) => [200, storedFrom(body, { name: 'Already there' })];
      const view = await mount();
      await view.add('Go');
      await view.press('profile-save');
      expect(view.text('profile-notice')).toBe('Perfil criado');
    });

    it('AC-25: a create whose answer was lost: the retry ends as AC-7, never a dead end', async () => {
      let stored = null;
      backend['POST /devs'] = (body) => {
        if (!stored) {
          stored = storedFrom(body);
          return [0]; // stored, but the answer never arrived
        }
        return [200, stored];
      };
      const view = await mount();
      await view.add('Go');
      await view.press('profile-save');
      expect(view.text('profile-error')).toBe('Não foi possível falar com o servidor, verifique sua conexão e tente novamente.');
      expect(view.saveLabel()).toBe('Salvar');
      await view.press('profile-save');
      expect(view.text('profile-notice')).toBe('Perfil criado');
      expect(view.has('profile-error')).toBe(false);
    });
  });

  describe('edit (US-2)', () => {
    beforeEach(() => {
      backend['GET /devs/me'] = () => [200, SAVED];
    });

    it('AC-15, AC-T9: saved chips in stored order, empty field, the saved location, "Atualizar", no prompt', async () => {
      const view = await mount();
      expect(view.chips()).toEqual(['ReactJS', 'Node.js', 'Go']);
      expect(view.input().props.value).toBe('');
      expect(view.text('profile-tech-count')).toBe('3 de 30 techs');
      expect(view.text('profile-location-value')).toBe('Localização salva: -23.6, -46.7');
      expect(view.saveLabel()).toBe('Atualizar');
      expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
      expect(Location.getForegroundPermissionsAsync).not.toHaveBeenCalled();
      expect(Location.getCurrentPositionAsync).not.toHaveBeenCalled();
    });

    it('AC-16: only chips changed: the saved coordinates are resent unchanged, "Perfil atualizado" (location never asked)', async () => {
      Location.requestForegroundPermissionsAsync.mockResolvedValue(BLOCKED);
      const view = await mount();
      await view.press('profile-tech-remove-1');
      await view.add('Rust');
      await view.press('profile-save');
      expect(writes()).toEqual([{
        key: 'PUT /devs/me',
        body: { techs: 'ReactJS,Go,Rust', latitude: -23.6, longitude: -46.7 },
        authorization: 'Bearer token-1',
      }]);
      expect(view.text('profile-notice')).toBe('Perfil atualizado');
      expect(view.chips()).toEqual(['ReactJS', 'Go', 'Rust']);
      expect(announced()).toContainEqual(['Perfil atualizado', { queue: true }]);
      expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    });

    it('AC-17: a new location from the device is saved', async () => {
      const view = await mount();
      await view.press('profile-location-device');
      expect(Location.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
      await view.press('profile-save');
      expect(writes()[0].body).toEqual({ techs: 'ReactJS,Node.js,Go', latitude: -23.5505, longitude: -46.6333 });
      expect(view.text('profile-location-value')).toBe('Localização salva: -23.5505, -46.6333');
    });

    it('AC-17: a new location from the map centre is saved', async () => {
      const view = await mount({ region: REGION });
      await view.press('profile-location-map');
      await view.press('profile-save');
      expect(writes()[0].body).toEqual({ techs: 'ReactJS,Node.js,Go', latitude: -23.56, longitude: -46.64 });
    });

    it('editing keeps the saved location when the device read fails', async () => {
      Location.requestForegroundPermissionsAsync.mockResolvedValue(DENIED);
      const view = await mount();
      await view.press('profile-location-device');
      expect(view.text('profile-location-error')).toBe('Permita o acesso à localização para usar sua posição atual.');
      expect(view.text('profile-location-value')).toBe('Localização salva: -23.6, -46.7');
      await view.press('profile-save');
      expect(writes()[0].body).toMatchObject({ latitude: -23.6, longitude: -46.7 });
    });

    it('a save while the device is still being read sends the location shown, and the read is dropped', async () => {
      const read = deferred();
      Location.getCurrentPositionAsync.mockReturnValue(read.promise);
      const view = await mount();
      await view.press('profile-location-device');
      expect(view.has('profile-location-loading')).toBe(true);
      await view.press('profile-save');
      expect(writes()[0].body).toMatchObject({ latitude: -23.6, longitude: -46.7 });
      expect(view.has('profile-location-loading')).toBe(false);
      read.resolve(POSITION);
      await view.flush();
      expect(view.text('profile-location-value')).toBe('Localização salva: -23.6, -46.7');
    });

    it('AC-18: "Atualizar" answered 404 dev_not_found: registration mode, chips and location kept, "Seu perfil não existe mais"', async () => {
      backend['PUT /devs/me'] = () => NO_PROFILE;
      const view = await mount();
      await view.add('Rust');
      await view.press('profile-save');
      expect(view.saveLabel()).toBe('Salvar');
      expect(view.chips()).toEqual(['ReactJS', 'Node.js', 'Go', 'Rust']);
      expect(view.text('profile-location-value')).toBe('Localização salva: -23.6, -46.7');
      expect(view.text('profile-error')).toBe('Seu perfil não existe mais, cadastre-se novamente');
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
      // No device read starts by itself: the kept location stays.
      expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
      await view.press('profile-save');
      expect(writes().map((w) => w.key)).toEqual(['PUT /devs/me', 'POST /devs']);
      expect(writes()[1].body).toEqual({ techs: 'ReactJS,Node.js,Go,Rust', latitude: -23.6, longitude: -46.7 });
      expect(view.text('profile-notice')).toBe('Perfil criado');
    });

    it('AC-T9, R7: stored duplicates and over-cap data are all shown; saving is refused until fixed', async () => {
      const long = 'x'.repeat(51);
      const techs = ['Go', 'Go', long, ...Array.from({ length: 29 }, (_, i) => `t${i}`)];
      backend['GET /devs/me'] = () => [200, { ...SAVED, techs }];
      const view = await mount();
      expect(view.chips()).toEqual(techs);
      expect(view.text('profile-tech-count')).toBe('32 de 30 techs');
      await view.press('profile-save');
      expect(writes()).toEqual([]);
      expect(view.text('profile-techs-error')).toBe('Informe no máximo 30 techs. Cada tech pode ter no máximo 50 caracteres.');
      // Remove the long one: still 31.
      await view.press('profile-tech-remove-2');
      await view.press('profile-save');
      expect(view.text('profile-techs-error')).toBe('Informe no máximo 30 techs.');
      expect(writes()).toEqual([]);
      // Remove one duplicate: 30, saved (the other duplicate stays: duplicates never block).
      await view.press('profile-tech-remove-1');
      await view.press('profile-save');
      expect(writes()).toHaveLength(1);
      expect(writes()[0].body.techs.split(',')).toEqual(['Go', ...Array.from({ length: 29 }, (_, i) => `t${i}`)]);
    });

    it('R8: a saved profile without valid coordinates counts as having no location', async () => {
      backend['GET /devs/me'] = () => [200, { ...SAVED, location: { type: 'Point', coordinates: [200, 0] } }];
      const view = await mount();
      expect(view.has('profile-location-value')).toBe(false);
      await view.press('profile-save');
      expect(writes()).toEqual([]);
      expect(view.text('profile-location-error')).toBe('Defina sua localização antes de salvar.');
    });
  });

  describe('tech chips (US-6)', () => {
    it('AC-T1: "Adicionar" adds a chip, empties the field, counts it, announces it and keeps the keyboard', async () => {
      const view = await mount();
      await view.add('ReactJS');
      expect(view.chips()).toEqual(['ReactJS']);
      expect(view.input().props.value).toBe('');
      expect(view.text('profile-tech-count')).toBe('1 de 30 techs');
      expect(announced()).toContainEqual(['ReactJS adicionada. 1 de 30 techs.', { queue: true }]);
      // Nothing moves the focus or closes the keyboard on an add.
      expect(AccessibilityInfo.sendAccessibilityEvent).not.toHaveBeenCalled();
    });

    it('AC-T1, R3: the return key adds the same way, keeping the keyboard open and the focus in the field', async () => {
      const view = await mount();
      const input = view.input();
      expect(input.props.submitBehavior).toBe('submit');
      expect(input.props.returnKeyType).toBe('done');
      expect(input.props.autoCorrect).toBe(false);
      expect(input.props.autoCapitalize).toBe('none');
      expect(input.props.spellCheck).toBe(false);
      await view.type('Go');
      await view.submit();
      expect(view.chips()).toEqual(['Go']);
      expect(view.input().props.value).toBe('');
    });

    it('AC-T2: " ReactJS, ,Go " becomes ReactJS and Go, in that order', async () => {
      const view = await mount();
      await view.add(' ReactJS, ,Go ');
      expect(view.chips()).toEqual(['ReactJS', 'Go']);
      expect(view.text('profile-tech-count')).toBe('2 de 30 techs');
      expect(announced()).toContainEqual(['2 techs adicionadas. 2 de 30 techs.', { queue: true }]);
    });

    it('AC-T3: blank text or only commas adds nothing and shows no error', async () => {
      const view = await mount();
      for (const text of ['', '   ', ',,', ' , ']) {
        await view.add(text);
        expect(view.chips()).toEqual([]);
        expect(view.has('profile-techs-error')).toBe(false);
      }
      expect(announcedTexts().filter((t) => /adicionada|repetida|caracteres|máximo/.test(t))).toEqual([]);
    });

    it('AC-T4: an exact duplicate is refused and the field clears; a case variant is added', async () => {
      const view = await mount();
      await view.add('ReactJS');
      await view.add('ReactJS');
      expect(view.chips()).toEqual(['ReactJS']);
      expect(view.input().props.value).toBe('');
      expect(view.text('profile-techs-error')).toBe('ReactJS já está na lista.');
      await view.add('reactjs');
      expect(view.chips()).toEqual(['ReactJS', 'reactjs']);
    });

    it('AC-T5: 51 characters stay in the field with the length message; 50 (two-unit characters too) are added', async () => {
      const view = await mount();
      await view.add('b'.repeat(51));
      expect(view.chips()).toEqual([]);
      expect(view.input().props.value).toBe('b'.repeat(51));
      expect(view.text('profile-techs-error')).toBe('Cada tech pode ter no máximo 50 caracteres.');
      await view.add(GRINNING.repeat(50));
      expect(view.chips()).toEqual([GRINNING.repeat(50)]);
    });

    it('AC-T6: with 29 chips, "A, B" adds A, keeps B in the field, shows the limit message and announces reaching 30', async () => {
      backend['GET /devs/me'] = () => [200, { ...SAVED, techs: Array.from({ length: 29 }, (_, i) => `t${i}`) }];
      const view = await mount();
      await view.add('A, B');
      expect(view.chips()).toHaveLength(30);
      expect(view.chips()[29]).toBe('A');
      expect(view.input().props.value).toBe('B');
      expect(view.text('profile-techs-error')).toBe('Informe no máximo 30 techs.');
      expect(view.text('profile-tech-count')).toBe('30 de 30 techs');
      expect(announced()).toContainEqual(['A adicionada. 30 de 30 techs. Limite de 30 techs atingido. Informe no máximo 30 techs.', { queue: true }]);
      // At 30, any further add is refused the same way.
      await view.add('C');
      expect(view.chips()).toHaveLength(30);
      expect(view.input().props.value).toBe('C');
      expect(view.text('profile-techs-error')).toBe('Informe no máximo 30 techs.');
    });

    it('R4: the message clears when the field text or the chip list changes', async () => {
      const view = await mount();
      await view.add('Go');
      await view.add('Go');
      expect(view.has('profile-techs-error')).toBe(true);
      await view.type('R');
      expect(view.has('profile-techs-error')).toBe(false);
      await view.add('Go');
      expect(view.has('profile-techs-error')).toBe(true);
      await view.press('profile-tech-remove-0');
      expect(view.has('profile-techs-error')).toBe(false);
    });

    it('AC-T7: removing a middle chip removes only it; the others keep their order; no confirmation', async () => {
      const view = await mount();
      await view.add('A, B, C, D');
      await view.press('profile-tech-remove-1');
      expect(view.chips()).toEqual(['A', 'C', 'D']);
      expect(view.text('profile-tech-count')).toBe('3 de 30 techs');
      expect(view.removeButton(1).props.accessibilityLabel).toBe('Remover C');
      expect(announced()).toContainEqual(['B removida. 3 de 30 techs.', { queue: true }]);
      expect(writes()).toEqual([]);
    });

    it('AC-T7: the chip text takes no tap; only its remove control does', async () => {
      const view = await mount();
      await view.add('Go');
      const chipText = view.renderer.root.findAll((node) => node.props.testID === 'profile-tech-chip-0');
      chipText.forEach((node) => expect(node.props.onPress).toBeUndefined());
    });

    it('stored duplicates: removing one removes only that one, by position', async () => {
      backend['GET /devs/me'] = () => [200, { ...SAVED, techs: ['Go', 'Rust', 'Go'] }];
      const view = await mount();
      await view.press('profile-tech-remove-2');
      expect(view.chips()).toEqual(['Go', 'Rust']);
      await view.press('profile-tech-remove-0');
      expect(view.chips()).toEqual(['Rust']);
    });

    it('keeps "C++", "C#" and "Node.js" as typed, in chips and in the request', async () => {
      const view = await mount();
      await view.add('C++, C#');
      await view.add('Node.js');
      expect(view.chips()).toEqual(['C++', 'C#', 'Node.js']);
      await view.press('profile-save');
      expect(writes()[0].body.techs).toBe('C++,C#,Node.js');
    });

    it('AC-T8: text not added yet is added at save and sent', async () => {
      const view = await mount();
      await view.add('ReactJS');
      await view.type('Go, Rust');
      await view.press('profile-save');
      expect(view.chips()).toEqual(['ReactJS', 'Go', 'Rust']);
      expect(writes()[0].body.techs).toBe('ReactJS,Go,Rust');
    });

    it('AC-T8: the pending text alone is enough to save', async () => {
      const view = await mount();
      await view.type('Go');
      await view.press('profile-save');
      expect(writes()[0].body.techs).toBe('Go');
    });

    it('AC-T8: a pending part refused as over-long sends nothing (the valid parts become chips)', async () => {
      const view = await mount();
      await view.type(`Go, ${'z'.repeat(51)}`);
      await view.press('profile-save');
      expect(writes()).toEqual([]);
      expect(view.chips()).toEqual(['Go']);
      expect(view.input().props.value).toBe('z'.repeat(51));
      expect(view.text('profile-techs-error')).toBe('Cada tech pode ter no máximo 50 caracteres.');
    });

    it('AC-T8: a pending part over the limit sends nothing', async () => {
      backend['GET /devs/me'] = () => [200, { ...SAVED, techs: Array.from({ length: 30 }, (_, i) => `t${i}`) }];
      const view = await mount();
      await view.type('Extra');
      await view.press('profile-save');
      expect(writes()).toEqual([]);
      expect(view.text('profile-techs-error')).toBe('Informe no máximo 30 techs.');
    });

    it('R6: a pending duplicate does not block the save', async () => {
      const view = await mount();
      await view.add('Go');
      await view.type('Go');
      await view.press('profile-save');
      expect(writes()).toHaveLength(1);
      expect(writes()[0].body.techs).toBe('Go');
      expect(view.input().props.value).toBe('');
    });

    it('AC-38: each chip is one stop: a button "Remover <tech>", the text hidden from screen readers', async () => {
      const view = await mount();
      await view.add('C++, Node.js');
      [['C++', 0], ['Node.js', 1]].forEach(([tech, index]) => {
        const remove = view.removeButton(index);
        expect(remove.props.accessibilityRole).toBe('button');
        expect(remove.props.accessibilityLabel).toBe(`Remover ${tech}`);
        const [text] = view.byTestId(`profile-tech-chip-${index}`);
        expect(text.props.children).toBe(tech);
        expect(text.props.importantForAccessibility).toBe('no');
        expect(text.props.accessibilityElementsHidden).toBe(true);
      });
    });

    describe('AC-40: screen-reader focus after a removal', () => {
      const focused = () => AccessibilityInfo.sendAccessibilityEvent.mock.calls.map(([node, event]) => [
        node.testID || (node.props && node.props.testID), event,
      ]);

      it('moves to the next chip', async () => {
        const view = await mount();
        await view.add('A, B, C');
        await view.press('profile-tech-remove-1');
        // C is now at index 1.
        expect(focused()).toEqual([['profile-tech-remove-1', 'focus']]);
        expect(view.removeButton(1).props.accessibilityLabel).toBe('Remover C');
      });

      it('else the previous one', async () => {
        const view = await mount();
        await view.add('A, B, C');
        await view.press('profile-tech-remove-2');
        expect(focused()).toEqual([['profile-tech-remove-1', 'focus']]);
        expect(view.removeButton(1).props.accessibilityLabel).toBe('Remover B');
      });

      it('else the tech field', async () => {
        const view = await mount();
        await view.add('A');
        await view.press('profile-tech-remove-0');
        expect(focused()).toEqual([['profile-tech-input', 'focus']]);
      });

      it('with stored duplicates, the right one', async () => {
        backend['GET /devs/me'] = () => [200, { ...SAVED, techs: ['Go', 'Go', 'Rust'] }];
        const view = await mount();
        await view.press('profile-tech-remove-0');
        expect(focused()).toEqual([['profile-tech-remove-0', 'focus']]);
        expect(view.chips()).toEqual(['Go', 'Rust']);
      });
    });
  });

  describe('errors (AC-23 to AC-27)', () => {
    async function failedSave({ action, answer }) {
      if (action === 'update') backend['GET /devs/me'] = () => [200, SAVED];
      backend[action === 'update' ? 'PUT /devs/me' : 'POST /devs'] = answer;
      const view = await mount({ region: REGION });
      await view.add('Rust');
      await view.press('profile-location-map');
      AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
      await view.press('profile-save');
      return view;
    }

    it.each([
      ['create', '400', () => [400, { error: 'Invalid request', details: ['techs is required (comma-separated string)'] }],
        'O servidor recusou os dados. Revise as techs e a localização.'],
      ['update', '400', () => [400, { error: 'Invalid request', details: ['latitude must be a number between -90 and 90'] }],
        'O servidor recusou os dados. Revise as techs e a localização.'],
      ['update', '429 rate_limited', () => [429, { error: 'Too many requests', code: 'rate_limited', details: [] }],
        'Muitas alterações em pouco tempo, tente novamente em alguns minutos.'],
      ['create', '503 profile_busy', () => [503, { error: 'Profile busy', code: 'profile_busy', details: [] }],
        'Perfil ocupado, tente novamente.'],
      ['update', '503 profile_busy', () => [503, { error: 'Profile busy', code: 'profile_busy', details: [] }],
        'Perfil ocupado, tente novamente.'],
      ['create', 'no response', () => [0], 'Não foi possível falar com o servidor, verifique sua conexão e tente novamente.'],
      ['update', 'a timeout', () => ['timeout'], 'Não foi possível falar com o servidor, verifique sua conexão e tente novamente.'],
      ['create', '500', () => [500, { error: 'Internal Server Error', code: 'internal_error', details: [] }],
        'Não foi possível salvar o perfil, tente novamente.'],
      ['update', '500', () => [500, { error: 'Internal Server Error', code: 'internal_error', details: [] }],
        'Não foi possível salvar o perfil, tente novamente.'],
      ['update', 'an unexpected 404', () => [404, { error: 'Not Found', code: 'not_found' }],
        'Não foi possível salvar o perfil, tente novamente.'],
      ['create', '409 without the conflict code', () => [409, { error: 'Conflict' }],
        'Não foi possível salvar o perfil, tente novamente.'],
    ])('%s answered %s: the message, input kept, controls back, no retry by itself', async (action, _, answer, message) => {
      const view = await failedSave({ action, answer });
      expect(view.text('profile-error')).toBe(message);
      expect(announcedTexts()).toEqual([message]);
      // The server's English text is never shown.
      expect(JSON.stringify(view.renderer.toJSON())).not.toMatch(/Invalid request|Internal Server Error|Too many|Profile busy|Not Found/);
      expect(view.chips()).toEqual(action === 'update' ? ['ReactJS', 'Node.js', 'Go', 'Rust'] : ['Rust']);
      expect(view.text('profile-location-value')).toBe('Centro do mapa: -23.56, -46.64');
      expect(view.saveLabel()).toBe(action === 'update' ? 'Atualizar' : 'Salvar');
      expect(view.pressable('profile-save').props.disabled).toBe(false);
      expect(view.pressable('profile-tech-add').props.disabled).toBe(false);
      expect(view.input().props.editable).toBe(true);
      expect(view.has('profile-conflict-sign-out')).toBe(false);
      expect(view.has('profile-notice')).toBe(false);
      expect(mockSession.signOut).not.toHaveBeenCalled();
      expect(writes()).toHaveLength(1);
      // Never retried by itself, not even after the 503's Retry-After: 1.
      const wait = message === 'Perfil ocupado, tente novamente.' ? 1200 : 50;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, wait)); });
      expect(writes()).toHaveLength(1);
    });

    it('503 profile_busy: a manual retry is available at once and can succeed; never signs out', async () => {
      let busy = true;
      const view = await failedSave({
        action: 'update',
        answer: (body) => (busy ? [503, { code: 'profile_busy' }] : [200, storedFrom(body)]),
      });
      expect(view.text('profile-error')).toBe('Perfil ocupado, tente novamente.');
      busy = false;
      await view.press('profile-save');
      expect(writes()).toHaveLength(2);
      expect(view.text('profile-notice')).toBe('Perfil atualizado');
      expect(view.has('profile-error')).toBe(false);
      expect(unauthorized).not.toHaveBeenCalled();
    });

    it('409 github_username_conflict: the conflict message and a "Sair" that signs out; the session is otherwise kept', async () => {
      const view = await failedSave({
        action: 'create',
        answer: () => [409, { error: 'Another DevRadar profile uses this GitHub login', code: 'github_username_conflict', details: ['...'] }],
      });
      expect(view.text('profile-error')).toBe('O DevRadar associa este login do GitHub a outra conta. Saia e entre novamente.');
      const signOut = view.pressable('profile-conflict-sign-out');
      expect(signOut.props.accessibilityLabel).toBe('Sair');
      expect(signOut.props.accessibilityRole).toBe('button');
      expect(mockSession.signOut).not.toHaveBeenCalled();
      expect(view.chips()).toEqual(['Rust']);
      await view.press('profile-conflict-sign-out');
      expect(mockSession.signOut).toHaveBeenCalledTimes(1);
    });

    it('the conflict action goes away with the next save', async () => {
      let conflict = true;
      const view = await failedSave({
        action: 'create',
        answer: (body) => (conflict ? [409, { code: 'github_username_conflict' }] : [200, storedFrom(body)]),
      });
      conflict = false;
      await view.press('profile-save');
      expect(view.has('profile-conflict-sign-out')).toBe(false);
    });

    it.each(['create', 'update'])('401 on %s: the session handler ends the session, no profile error is shown', async (action) => {
      const view = await failedSave({ action, answer: () => [401, { code: 'token_invalid' }] });
      expect(unauthorized).toHaveBeenCalledWith('token_invalid', 'token-1');
      expect(view.has('profile-error')).toBe(false);
      expect(announcedTexts()).toEqual([]);
    });

    it('AC-24: offline, then the same tap works once back online', async () => {
      let online = false;
      const view = await failedSave({ action: 'create', answer: (body) => (online ? [200, storedFrom(body)] : [0]) });
      expect(view.text('profile-error')).toBe('Não foi possível falar com o servidor, verifique sua conexão e tente novamente.');
      online = true;
      await view.press('profile-save');
      expect(view.text('profile-notice')).toBe('Perfil criado');
    });

    it('AC-25: an update whose answer was lost saves again on retry', async () => {
      let lost = true;
      const view = await failedSave({ action: 'update', answer: (body) => (lost ? ['timeout'] : [200, storedFrom(body)]) });
      lost = false;
      await view.press('profile-save');
      expect(writes().map((w) => w.key)).toEqual(['PUT /devs/me', 'PUT /devs/me']);
      expect(view.text('profile-notice')).toBe('Perfil atualizado');
    });

    it('logs a failed save with its status only (no token, no body)', async () => {
      await failedSave({ action: 'update', answer: () => [500, { error: 'secret detail' }] });
      expect(warn).toHaveBeenCalledWith('Could not save your profile:', 500);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/token-1|secret detail/);
    });

    it('AC-26, R12: while saving, every control is disabled and a fast double tap sends one request', async () => {
      const pending = deferred();
      backend['GET /devs/me'] = () => [200, SAVED];
      backend['PUT /devs/me'] = () => pending.promise;
      const view = await mount({ region: REGION });
      await view.press('profile-location-device');
      Location.requestForegroundPermissionsAsync.mockResolvedValue(DENIED);
      await view.press('profile-location-device');
      // Two taps in the same frame, before the re-render that disables the button.
      await act(async () => {
        view.pressable('profile-save').props.onPress();
        view.pressable('profile-save').props.onPress();
      });
      expect(writes()).toHaveLength(1);

      // Everything is disabled, including the field, "Adicionar" and each chip's remove.
      ['profile-save', 'profile-tech-add', 'profile-tech-remove-0', 'profile-tech-remove-2', 'profile-location-device',
        'profile-location-map', 'profile-location-retry'].forEach((testID) => {
        const control = view.pressable(testID);
        expect([testID, control.props.disabled]).toEqual([testID, true]);
        expect(control.props.accessibilityState).toMatchObject({ disabled: true });
      });
      expect(view.input().props.editable).toBe(false);
      expect(view.input().props.accessibilityState).toEqual({ disabled: true });

      // Taps that land anyway change nothing and send nothing.
      await view.type('Elm');
      await view.pressNow('profile-tech-add');
      await view.submit();
      await view.pressNow('profile-tech-remove-0');
      await view.pressNow('profile-save');
      await view.pressNow('profile-location-map');
      expect(view.chips()).toEqual(['ReactJS', 'Node.js', 'Go']);
      expect(writes()).toHaveLength(1);
      expect(writes()[0].body).toMatchObject({ latitude: -23.5505, longitude: -46.6333 });
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
      // Coming back to the app while saving reads nothing either.
      await act(async () => { appStateListeners.forEach((fn) => fn('active')); });
      expect(Location.getForegroundPermissionsAsync).not.toHaveBeenCalled();

      pending.resolve([200, storedFrom(writes()[0].body)]);
      await view.flush();
      expect(view.pressable('profile-save').props.disabled).toBe(false);
      expect(view.input().props.editable).toBe(true);
      expect(writes()).toHaveLength(1);
    });

    it('AC-27, R13: leaving the screen while a write is in flight: nothing crashes, and reopening shows the server state', async () => {
      const pending = deferred();
      backend['POST /devs'] = () => pending.promise;
      const view = await mount();
      await view.add('Go');
      await view.press('profile-save');
      await view.unmount();
      const stored = storedFrom(writes()[0].body);
      pending.resolve([200, stored]);
      await act(async () => { await settle(); });
      expect(announcedTexts()).not.toContain('Perfil criado');

      backend['GET /devs/me'] = () => [200, stored];
      const again = await mount();
      expect(again.saveLabel()).toBe('Atualizar');
      expect(again.chips()).toEqual(['Go']);
      // Unsaved input never survives leaving.
      expect(again.input().props.value).toBe('');
    });

    it('R13: a write answered after a sign-out or a session change is ignored', async () => {
      const pending = deferred();
      backend['POST /devs'] = () => pending.promise;
      const view = await mount();
      await view.add('Go');
      await view.press('profile-save');
      getToken.mockReturnValue('token-2');
      pending.resolve([500, {}]);
      await view.flush();
      expect(view.has('profile-error')).toBe(false);
      expect(view.has('profile-notice')).toBe(false);
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
      // The form is usable again.
      expect(view.pressable('profile-save').props.disabled).toBe(false);
    });

    it('R13: a success answered for another session is ignored too', async () => {
      const pending = deferred();
      backend['POST /devs'] = () => pending.promise;
      const view = await mount();
      await view.add('Go');
      await view.press('profile-save');
      getToken.mockReturnValue(null);
      pending.resolve([200, storedFrom(writes()[0].body)]);
      await view.flush();
      expect(view.has('profile-notice')).toBe(false);
      expect(view.saveLabel()).toBe('Salvar');
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
    });

    it('R13: GET /devs/me answered after leaving or for another session is dropped', async () => {
      const first = deferred();
      backend['GET /devs/me'] = () => first.promise;
      const view = await mount();
      await view.unmount();
      first.resolve([200, SAVED]);
      await act(async () => { await settle(); });
      expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();

      const second = deferred();
      backend['GET /devs/me'] = () => second.promise;
      const other = await mount();
      getToken.mockReturnValue('token-2');
      second.resolve(NO_PROFILE);
      await other.flush();
      expect(other.has('profile-loading')).toBe(true);
      expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    });

    it('a device read that answers after leaving the screen changes nothing', async () => {
      const read = deferred();
      Location.getCurrentPositionAsync.mockReturnValue(read.promise);
      const view = await mount();
      await view.unmount();
      read.resolve(POSITION);
      await act(async () => { await settle(); });
      expect(announcedTexts()).not.toContain('Sua posição atual: -23.5505, -46.6333');
    });
  });

  describe('delete (US-3)', () => {
    const focused = () => AccessibilityInfo.sendAccessibilityEvent.mock.calls.map(([node, event]) => [
      node.testID || (node.props && node.props.testID), event,
    ]);
    const deletes = () => requests.filter((request) => request.key === 'DELETE /devs/me');

    async function editForm(options) {
      backend['GET /devs/me'] = () => [200, SAVED];
      return mount(options);
    }
    async function openConfirmation(view) {
      await view.press('profile-delete');
      expect(view.has('profile-delete-confirmation')).toBe(true);
    }

    it('AC-15: edit mode offers "Excluir meu perfil" after the save button; registration does not', async () => {
      const view = await editForm();
      const button = view.pressable('profile-delete');
      expect(button.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: 'Excluir meu perfil' });
      expect(button.props.accessibilityState).toEqual({ disabled: false, busy: false });
      expect(button.findAllByProps({ children: 'Excluir meu perfil' }).length).toBeGreaterThan(0);
      const order = view.renderer.root
        .findAll((node) => typeof node.type === 'string' && typeof node.props.testID === 'string')
        .map((node) => node.props.testID);
      expect(order.indexOf('profile-save')).toBeLessThan(order.indexOf('profile-delete'));
      expect(view.has('profile-delete-confirmation')).toBe(false);

      backend['GET /devs/me'] = () => NO_PROFILE;
      const create = await mount();
      expect(create.has('profile-delete')).toBe(false);
    });

    it('AC-19, AC-34: the in-screen confirmation, announced once, focus on "Cancelar"; nothing is sent', async () => {
      const view = await editForm();
      AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
      await openConfirmation(view);
      const [confirmation] = view.byTestId('profile-delete-confirmation');
      expect(confirmation.findAllByProps({ children: 'Excluir seu perfil do DevRadar? Ele deixa de aparecer para outros devs.' }).length)
        .toBeGreaterThan(0);
      expect(view.pressable('profile-delete-confirm').props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: 'Confirmar exclusão' });
      expect(view.pressable('profile-delete-cancel').props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: 'Cancelar' });
      // The confirmation takes the button's place.
      expect(view.has('profile-delete')).toBe(false);
      expect(announced()).toEqual([['Excluir seu perfil do DevRadar? Ele deixa de aparecer para outros devs.', { queue: true }]]);
      expect(focused()).toEqual([['profile-delete-cancel', 'focus']]);
      expect(writes()).toEqual([]);
    });

    it('AC-20: "Cancelar" closes it; nothing is sent or changed, and the focus goes back to "Excluir meu perfil"', async () => {
      const view = await editForm();
      await view.add('Rust');
      await openConfirmation(view);
      AccessibilityInfo.sendAccessibilityEvent.mockClear();
      await view.press('profile-delete-cancel');
      expect(view.has('profile-delete-confirmation')).toBe(false);
      expect(view.has('profile-delete')).toBe(true);
      expect(focused()).toEqual([['profile-delete', 'focus']]);
      expect(writes()).toEqual([]);
      expect(view.chips()).toEqual(['ReactJS', 'Node.js', 'Go', 'Rust']);
      expect(view.saveLabel()).toBe('Atualizar');
      expect(profileState.status).toBe(OWN_PROFILE.REGISTERED);
      expect(mapState.profileChange).toBeNull();
    });

    it.each([
      ['204', () => [204, '']],
      ['404 dev_not_found (already gone)', () => NO_PROFILE],
    ])('AC-21: confirmed and answered %s: registration mode, nothing filled in, "Perfil excluído"; the map and banner learn it', async (_, answer) => {
      const pending = deferred();
      backend['DELETE /devs/me'] = () => pending.promise;
      const view = await editForm({ region: REGION });
      await view.add('Rust');
      await view.type('Elm');
      await openConfirmation(view);
      AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
      await view.press('profile-delete-confirm');

      // In flight: "Excluindo…", busy.
      expect(deletes()).toHaveLength(1);
      expect(deletes()[0].authorization).toBe('Bearer token-1');
      expect(deletes()[0].body).toBeUndefined();
      const confirm = view.pressable('profile-delete-confirm');
      expect(confirm.props.accessibilityLabel).toBe('Excluindo…');
      expect(confirm.props.accessibilityState).toEqual({ disabled: true, busy: true });
      expect(confirm.findAllByProps({ children: 'Excluindo…' }).length).toBeGreaterThan(0);

      pending.resolve(answer());
      await view.flush();
      expect(view.saveLabel()).toBe('Salvar');
      expect(view.chips()).toEqual([]);
      expect(view.input().props.value).toBe('');
      expect(view.text('profile-tech-count')).toBe('0 de 30 techs');
      expect(view.text('profile-notice')).toBe('Perfil excluído');
      expect(view.has('profile-error')).toBe(false);
      expect(view.has('profile-delete')).toBe(false);
      expect(view.has('profile-delete-confirmation')).toBe(false);
      expect(announcedTexts()).toContain('Perfil excluído');
      expect(announcedTexts().filter((text) => text === 'Perfil excluído')).toHaveLength(1);
      // "Excluir meu perfil" is gone: the screen reader goes on at the tech field.
      expect(focused()).toContainEqual(['profile-tech-input', 'focus']);
      // The banner comes back, and the map removes my entry (by the deleted profile's ids).
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
      expect(mapState.bannerVisible).toBe(true);
      expect(mapState.profileChange).toEqual({ kind: PROFILE_CHANGE.DELETED, dev: SAVED });
      // A new registration starts from the device position, without a prompt (R10).
      expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
      expect(Location.getForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(view.text('profile-location-value')).toBe('Sua posição atual: -23.5505, -46.6333');
      // Nothing is registered again without a new "Salvar".
      expect(writes().map((w) => w.key)).toEqual(['DELETE /devs/me']);
      await view.press('profile-save');
      expect(writes().map((w) => w.key)).toEqual(['DELETE /devs/me']);
      expect(view.text('profile-techs-error')).toBe('Informe pelo menos uma tech.');
    });

    it('AC-21: after the delete, a new registration works', async () => {
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      await view.add('Elixir');
      await view.press('profile-save');
      expect(writes().map((w) => w.key)).toEqual(['DELETE /devs/me', 'POST /devs']);
      expect(writes()[1].body).toEqual({ techs: 'Elixir', latitude: -23.5505, longitude: -46.6333 });
      expect(view.text('profile-notice')).toBe('Perfil criado');
      expect(view.has('profile-delete')).toBe(true);
    });

    it('AC-21: the device read after the delete only reads the permission: denied shows its message, never a prompt', async () => {
      Location.getForegroundPermissionsAsync.mockResolvedValue(DENIED);
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      expect(view.saveLabel()).toBe('Salvar');
      expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
      expect(view.has('profile-location-value')).toBe(false);
      expect(view.text('profile-location-error')).toBe('Permita o acesso à localização para usar sua posição atual.');
    });

    it.each([
      ['429 rate_limited', () => [429, { error: 'Too many requests', code: 'rate_limited', details: [] }],
        'Muitas alterações em pouco tempo, tente novamente em alguns minutos.'],
      ['503 profile_busy', () => [503, { error: 'Profile busy', code: 'profile_busy', details: [] }], 'Perfil ocupado, tente novamente.'],
      ['no response', () => [0], 'Não foi possível falar com o servidor, verifique sua conexão e tente novamente.'],
      ['a timeout', () => ['timeout'], 'Não foi possível falar com o servidor, verifique sua conexão e tente novamente.'],
      ['500', () => [500, { error: 'Internal Server Error', code: 'internal_error', details: [] }],
        'Não foi possível excluir o perfil, tente novamente.'],
      ['400', () => [400, { error: 'Invalid request', details: [] }], 'Não foi possível excluir o perfil, tente novamente.'],
      ['an unexpected 404', () => [404, { error: 'Not Found', code: 'not_found' }], 'Não foi possível excluir o perfil, tente novamente.'],
    ])('AC-22, AC-23: answered %s: the confirmation closes, my profile stays, the message; no retry by itself', async (_, answer, message) => {
      backend['DELETE /devs/me'] = answer;
      const view = await editForm({ region: REGION });
      await view.add('Rust');
      await view.press('profile-location-map');
      await openConfirmation(view);
      AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
      AccessibilityInfo.sendAccessibilityEvent.mockClear();
      await view.press('profile-delete-confirm');

      expect(view.has('profile-delete-confirmation')).toBe(false);
      expect(view.text('profile-error')).toBe(message);
      expect(announcedTexts()).toEqual([message]);
      expect(focused()).toEqual([['profile-delete', 'focus']]);
      expect(JSON.stringify(view.renderer.toJSON())).not.toMatch(/Invalid request|Internal Server Error|Too many|Profile busy|Not Found/);
      // My profile and my unsaved input are still shown, and the controls are back.
      expect(view.saveLabel()).toBe('Atualizar');
      expect(view.chips()).toEqual(['ReactJS', 'Node.js', 'Go', 'Rust']);
      expect(view.text('profile-location-value')).toBe('Centro do mapa: -23.56, -46.64');
      expect(view.pressable('profile-delete').props.disabled).toBe(false);
      expect(view.pressable('profile-save').props.disabled).toBe(false);
      expect(view.has('profile-notice')).toBe(false);
      expect(profileState.status).toBe(OWN_PROFILE.REGISTERED);
      expect(mapState.profileChange).toBeNull();
      expect(mockSession.signOut).not.toHaveBeenCalled();
      expect(unauthorized).not.toHaveBeenCalled();
      const wait = message === 'Perfil ocupado, tente novamente.' ? 1200 : 50;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, wait)); });
      expect(deletes()).toHaveLength(1);
    });

    it('503 profile_busy: a manual retry is available at once and can succeed', async () => {
      let busy = true;
      backend['DELETE /devs/me'] = () => (busy ? [503, { code: 'profile_busy' }] : [204, '']);
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      expect(view.text('profile-error')).toBe('Perfil ocupado, tente novamente.');
      busy = false;
      await openConfirmation(view);
      // Opening the confirmation again clears the old error.
      expect(view.has('profile-error')).toBe(false);
      await view.press('profile-delete-confirm');
      expect(view.text('profile-notice')).toBe('Perfil excluído');
      expect(deletes()).toHaveLength(2);
    });

    it('401: the session handler ends the session; no profile error is shown', async () => {
      backend['DELETE /devs/me'] = () => [401, { code: 'token_expired' }];
      const view = await editForm();
      await openConfirmation(view);
      AccessibilityInfo.announceForAccessibilityWithOptions.mockClear();
      await view.press('profile-delete-confirm');
      expect(unauthorized).toHaveBeenCalledWith('token_expired', 'token-1');
      expect(view.has('profile-error')).toBe(false);
      expect(announcedTexts()).toEqual([]);
      expect(profileState.status).toBe(OWN_PROFILE.REGISTERED);
    });

    it('AC-24: offline, then the same taps work once back online', async () => {
      let online = false;
      backend['DELETE /devs/me'] = () => (online ? [204, ''] : [0]);
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      expect(view.text('profile-error')).toBe('Não foi possível falar com o servidor, verifique sua conexão e tente novamente.');
      expect(mapState.profileChange).toBeNull();
      online = true;
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      expect(view.text('profile-notice')).toBe('Perfil excluído');
    });

    it('AC-25: a delete whose answer was lost: the retry is answered 404 dev_not_found and ends as AC-21', async () => {
      let lost = true;
      backend['DELETE /devs/me'] = () => (lost ? ['timeout'] : NO_PROFILE);
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      lost = false;
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      expect(view.saveLabel()).toBe('Salvar');
      expect(view.text('profile-notice')).toBe('Perfil excluído');
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
    });

    it('AC-26, R12: while deleting, every control is disabled and a fast double tap sends one request', async () => {
      const pending = deferred();
      backend['DELETE /devs/me'] = () => pending.promise;
      Location.requestForegroundPermissionsAsync.mockResolvedValue(DENIED);
      const view = await editForm({ region: REGION });
      await view.press('profile-location-device');
      await openConfirmation(view);
      await act(async () => {
        view.pressable('profile-delete-confirm').props.onPress();
        view.pressable('profile-delete-confirm').props.onPress();
      });
      expect(deletes()).toHaveLength(1);

      ['profile-delete-confirm', 'profile-delete-cancel', 'profile-save', 'profile-tech-add', 'profile-tech-remove-0',
        'profile-location-device', 'profile-location-map', 'profile-location-retry'].forEach((testID) => {
        const control = view.pressable(testID);
        expect([testID, control.props.disabled]).toEqual([testID, true]);
        expect(control.props.accessibilityState).toMatchObject({ disabled: true });
      });
      expect(view.input().props.editable).toBe(false);

      // Taps that land anyway change nothing and send nothing.
      await view.type('Elm');
      await view.pressNow('profile-tech-add');
      await view.pressNow('profile-tech-remove-0');
      await view.pressNow('profile-save');
      await view.pressNow('profile-delete-cancel');
      await view.pressNow('profile-location-map');
      expect(view.chips()).toEqual(['ReactJS', 'Node.js', 'Go']);
      expect(view.has('profile-delete-confirmation')).toBe(true);
      expect(writes().map((w) => w.key)).toEqual(['DELETE /devs/me']);
      await act(async () => { appStateListeners.forEach((fn) => fn('active')); });
      expect(Location.getForegroundPermissionsAsync).not.toHaveBeenCalled();

      pending.resolve([204, '']);
      await view.flush();
      expect(writes().map((w) => w.key)).toEqual(['DELETE /devs/me']);
      expect(view.pressable('profile-save').props.disabled).toBe(false);
    });

    it('a device read in flight when the delete is confirmed is dropped', async () => {
      const read = deferred();
      const view = await editForm();
      Location.getCurrentPositionAsync.mockReturnValue(read.promise);
      await view.press('profile-location-device');
      expect(view.has('profile-location-loading')).toBe(true);
      Location.getForegroundPermissionsAsync.mockResolvedValue(DENIED);
      await openConfirmation(view);
      backend['DELETE /devs/me'] = () => [500, {}];
      await view.press('profile-delete-confirm');
      read.resolve({ coords: { latitude: 1, longitude: 2 } });
      await view.flush();
      expect(view.text('profile-location-value')).toBe('Localização salva: -23.6, -46.7');
    });

    it('AC-27: leaving while the delete is in flight: nothing crashes, the map and banner still learn it, reopening shows the server', async () => {
      const pending = deferred();
      backend['DELETE /devs/me'] = () => pending.promise;
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      await view.unmount();
      pending.resolve([204, '']);
      await act(async () => { await settle(); });
      expect(announcedTexts()).not.toContain('Perfil excluído');

      backend['GET /devs/me'] = () => NO_PROFILE;
      const again = await mount();
      expect(again.saveLabel()).toBe('Salvar');
      expect(again.has('profile-delete')).toBe(false);
    });

    it('AC-27: the outcome of a delete answered after leaving reaches the context (same session)', async () => {
      const pending = deferred();
      backend['DELETE /devs/me'] = () => pending.promise;
      backend['GET /devs/me'] = () => [200, SAVED];
      let renderer;
      let showScreen;
      function Host() {
        const [shown, setShown] = useState(true);
        showScreen = setShown;
        return shown ? <MyProfile /> : null;
      }
      await act(async () => {
        renderer = TestRenderer.create(
          <ProfileProvider session={USER}><StateProbe /><Host /></ProfileProvider>,
          { createNodeMock: (element) => ({ testID: element.props.testID }) },
        );
      });
      mounted.push(renderer);
      await act(async () => { await settle(); });
      await act(async () => { await settle(); });
      const pressable = (testID) => {
        const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
        return found[found.length - 1];
      };
      await act(async () => { pressable('profile-delete').props.onPress(); });
      await act(async () => { pressable('profile-delete-confirm').props.onPress(); });
      await act(async () => { showScreen(false); });
      pending.resolve([204, '']);
      await act(async () => { await settle(); });
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
      expect(mapState.profileChange).toEqual({ kind: PROFILE_CHANGE.DELETED, dev: SAVED });
    });

    it('R13: a delete answered after a sign-out or a session change is ignored', async () => {
      const pending = deferred();
      backend['DELETE /devs/me'] = () => pending.promise;
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      getToken.mockReturnValue('token-2');
      pending.resolve([204, '']);
      await view.flush();
      expect(view.has('profile-notice')).toBe(false);
      expect(view.saveLabel()).toBe('Atualizar');
      expect(profileState.status).toBe(OWN_PROFILE.REGISTERED);
      expect(mapState.profileChange).toBeNull();
      expect(view.pressable('profile-save').props.disabled).toBe(false);
    });

    it('QA-MP2-2, R12: "Meu perfil" opened while an earlier one\'s write runs shows no form and reads only after it', async () => {
      const pending = deferred();
      backend['GET /devs/me'] = () => [200, SAVED];
      backend['DELETE /devs/me'] = () => pending.promise;
      let renderer;
      let setScreen;
      function Host() {
        const [screen, show] = useState(1);
        setScreen = show;
        return screen ? <MyProfile key={screen} /> : null;
      }
      await act(async () => {
        renderer = TestRenderer.create(
          <ProfileProvider session={USER}><StateProbe /><Host /></ProfileProvider>,
          { createNodeMock: (element) => ({ testID: element.props.testID }) },
        );
      });
      mounted.push(renderer);
      await act(async () => { await settle(); });
      await act(async () => { await settle(); });
      const pressable = (testID) => {
        const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
        return found[found.length - 1];
      };
      const has = (testID) => renderer.root.findAll((node) => node.props.testID === testID && typeof node.type === 'string').length > 0;
      await act(async () => { pressable('profile-delete').props.onPress(); });
      await act(async () => { pressable('profile-delete-confirm').props.onPress(); });
      // Left, then opened again while the delete runs.
      await act(async () => { setScreen(0); });
      const reads = requests.filter((r) => r.key === 'GET /devs/me').length;
      await act(async () => { setScreen(2); });
      await act(async () => { await settle(); });
      expect(has('profile-loading')).toBe(true);
      expect(has('profile-save')).toBe(false);
      expect(requests.filter((r) => r.key === 'GET /devs/me')).toHaveLength(reads);

      backend['GET /devs/me'] = () => NO_PROFILE;
      pending.resolve([204, '']);
      await act(async () => { await settle(); });
      await act(async () => { await settle(); });
      expect(requests.filter((r) => r.key === 'GET /devs/me')).toHaveLength(reads + 1);
      expect(pressable('profile-save').props.accessibilityLabel).toBe('Salvar');
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
      expect(writes().map((w) => w.key)).toEqual(['DELETE /devs/me']);
    });

    it('QA-MP2-2: a write outcome reported while the screen\'s own read runs makes it read again', async () => {
      const first = deferred();
      let reads = 0;
      backend['GET /devs/me'] = () => {
        reads += 1;
        return reads === 2 ? first.promise : [200, SAVED];
      };
      let reporter;
      function Reporter() {
        reporter = useProfileState();
        return null;
      }
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ProfileProvider session={USER}><StateProbe /><Reporter /><MyProfile /></ProfileProvider>,
          { createNodeMock: (element) => ({ testID: element.props.testID }) },
        );
      });
      mounted.push(renderer);
      await act(async () => { await settle(); });
      // The screen's read (the second GET) is in flight; a delete elsewhere is reported.
      await act(async () => { reporter.reportProfileDeleted(SAVED); });
      backend['GET /devs/me'] = () => NO_PROFILE;
      first.resolve([200, SAVED]);
      await act(async () => { await settle(); });
      await act(async () => { await settle(); });
      const found = renderer.root.findAll((node) => node.props.testID === 'profile-save' && typeof node.props.onPress === 'function');
      expect(found[found.length - 1].props.accessibilityLabel).toBe('Salvar');
      expect(profileState.status).toBe(OWN_PROFILE.NONE);
    });

    it('QA-MP2-3, R10: a device read running when the delete succeeds does not stop the form from reading the position', async () => {
      const view = await editForm();
      const slow = deferred();
      Location.getCurrentPositionAsync.mockReturnValueOnce(slow.promise);
      await view.press('profile-location-device');
      expect(view.has('profile-location-loading')).toBe(true);
      const readsBefore = Location.getCurrentPositionAsync.mock.calls.length;
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      expect(view.pressable('profile-save').props.accessibilityLabel).toBe('Salvar');
      // A new read started at once, without a prompt; the dropped one's answer changes nothing.
      expect(Location.getCurrentPositionAsync.mock.calls.length).toBe(readsBefore + 1);
      expect(view.text('profile-location-value')).toMatch(/^Sua posição atual/);
      await act(async () => { slow.resolve({ coords: { latitude: 1, longitude: 2 } }); });
      await act(async () => { await settle(); });
      expect(view.text('profile-location-value')).toMatch(/^Sua posição atual/);
    });

    it('logs a failed delete with its status only (no token, no body)', async () => {
      backend['DELETE /devs/me'] = () => [500, { error: 'secret detail' }];
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-delete-confirm');
      expect(warn).toHaveBeenCalledWith('Could not delete your profile:', 500);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/token-1|secret detail/);
    });

    it('"Atualizar" while the confirmation is open closes it and saves', async () => {
      const view = await editForm();
      await openConfirmation(view);
      await view.press('profile-save');
      expect(view.has('profile-delete-confirmation')).toBe(false);
      expect(writes().map((w) => w.key)).toEqual(['PUT /devs/me']);
      expect(view.text('profile-notice')).toBe('Perfil atualizado');
    });

    it('AC-36: the delete controls are at least 44 pt high', async () => {
      const view = await editForm();
      const height = (testID) => StyleSheet.flatten(view.pressable(testID).props.style({ pressed: false })).minHeight;
      expect(height('profile-delete')).toBeGreaterThanOrEqual(44);
      await openConfirmation(view);
      expect(height('profile-delete-confirm')).toBeGreaterThanOrEqual(44);
      expect(height('profile-delete-cancel')).toBeGreaterThanOrEqual(44);
    });
  });

  describe('what the map learns of a save (AC-28 to AC-31)', () => {
    it('a create or update that stored my values is a "saved" change with the stored dev', async () => {
      const view = await mount();
      await view.add('Go');
      await view.press('profile-save');
      const created = storedFrom(writes()[0].body);
      expect(mapState.profileChange).toEqual({ kind: PROFILE_CHANGE.SAVED, dev: created });
      expect(mapState.bannerVisible).toBe(false);
      const first = mapState.profileChange;
      await view.add('Rust');
      await view.press('profile-save');
      expect(mapState.profileChange).not.toBe(first);
      expect(mapState.profileChange).toEqual({ kind: PROFILE_CHANGE.SAVED, dev: storedFrom(writes()[1].body) });
    });

    it('AC-14: "Salvar" answered with my existing profile changes nothing on the map (no refresh)', async () => {
      backend['POST /devs'] = () => [200, SAVED];
      const view = await mount();
      await view.add('Rust');
      await view.press('profile-save');
      expect(view.text('profile-notice')).toContain('Você já tinha um perfil.');
      expect(profileState).toEqual({ status: OWN_PROFILE.REGISTERED, dev: SAVED });
      expect(mapState.profileChange).toBeNull();
      expect(mapState.bannerVisible).toBe(false);
    });

    it('AC-18: an update answered 404 dev_not_found is a "deleted" change: the map removes my entry, the banner returns', async () => {
      backend['GET /devs/me'] = () => [200, SAVED];
      backend['PUT /devs/me'] = () => NO_PROFILE;
      const view = await mount();
      await view.press('profile-save');
      expect(view.text('profile-error')).toBe('Seu perfil não existe mais, cadastre-se novamente');
      expect(mapState.profileChange).toEqual({ kind: PROFILE_CHANGE.DELETED, dev: SAVED });
      expect(mapState.bannerVisible).toBe(true);
    });

    it('a failed save is no change', async () => {
      backend['GET /devs/me'] = () => [200, SAVED];
      backend['PUT /devs/me'] = () => [500, {}];
      const view = await mount();
      await view.press('profile-save');
      expect(mapState.profileChange).toBeNull();
    });

    it('AC-27: a save answered after leaving still reaches the map (same session only)', async () => {
      const pending = deferred();
      backend['POST /devs'] = () => pending.promise;
      let renderer;
      let showScreen;
      function Host() {
        const [shown, setShown] = useState(true);
        showScreen = setShown;
        return shown ? <MyProfile /> : null;
      }
      await act(async () => {
        renderer = TestRenderer.create(
          <ProfileProvider session={USER}><StateProbe /><Host /></ProfileProvider>,
          { createNodeMock: (element) => ({ testID: element.props.testID }) },
        );
      });
      mounted.push(renderer);
      await act(async () => { await settle(); });
      await act(async () => { await settle(); });
      const [input] = renderer.root.findAll((node) => node.props.testID === 'profile-tech-input' && typeof node.type === 'string');
      await act(async () => { input.props.onChangeText('Go'); });
      const presses = renderer.root.findAll((node) => node.props.testID === 'profile-save' && typeof node.props.onPress === 'function');
      await act(async () => { presses[presses.length - 1].props.onPress(); });
      await act(async () => { showScreen(false); });
      const stored = storedFrom(writes()[0].body);
      pending.resolve([200, stored]);
      await act(async () => { await settle(); });
      expect(mapState.profileChange).toEqual({ kind: PROFILE_CHANGE.SAVED, dev: stored });
      expect(profileState.status).toBe(OWN_PROFILE.REGISTERED);
    });
  });

  describe('keyboard and accessibility (AC-32 to AC-36)', () => {
    it('AC-32: the form scrolls above the keyboard and a tap works with it open', async () => {
      const view = await mount();
      const [scroll] = view.byTestId('my-profile-screen');
      expect(scroll.props.keyboardShouldPersistTaps).toBe('handled');
      expect(scroll.props.automaticallyAdjustKeyboardInsets).toBe(true);
      // iOS: the ScrollView's insets do it; no second adjustment around it.
      const [avoiding] = view.renderer.root.findAll((node) => node.type === KeyboardAvoidingView);
      expect(avoiding.props.enabled).toBe(false);
    });

    it('AC-32, QA-MP1-2: on Android (edge-to-edge: the window is not resized) the form shrinks by the keyboard', async () => {
      const os = Platform.OS;
      Platform.OS = 'android';
      try {
        const view = await mount();
        const [avoiding] = view.renderer.root.findAll((node) => node.type === KeyboardAvoidingView);
        expect(avoiding.props).toMatchObject({ behavior: 'height', enabled: true, style: expect.anything() });
        expect(StyleSheet.flatten(avoiding.props.style)).toEqual({ flex: 1 });
        expect(avoiding.findAll((node) => node.props.testID === 'my-profile-screen').length).toBeGreaterThan(0);
      } finally {
        Platform.OS = os;
      }
    });

    it('AC-32, QA-MP1-5: the keyboard offset is the stack header\'s height (0 outside a navigator)', async () => {
      const os = Platform.OS;
      Platform.OS = 'android';
      try {
        const offset = async (options) => {
          const view = await mount(options);
          const [avoiding] = view.renderer.root.findAll((node) => node.type === KeyboardAvoidingView);
          return avoiding.props.keyboardVerticalOffset;
        };
        expect(await offset({ headerHeight: 80 })).toBe(80);
        expect(await offset({ headerHeight: 104.5 })).toBe(104.5);
        expect(await offset()).toBe(0);
      } finally {
        Platform.OS = os;
      }
    });

    it('AC-33: roles, labels and the Techs and Localização associations', async () => {
      const view = await mount({ region: REGION });
      await view.add('Go');
      expect(view.input().props.accessibilityLabel).toBe('Techs');
      expect(view.input().props.accessibilityHint).toBe('Adicione uma tech por vez. Até 30, com até 50 caracteres cada.');
      expect(view.pressable('profile-tech-add').props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: 'Adicionar tech' });
      const [locationHeader] = view.renderer.root.findAll((node) => typeof node.type === 'string' && node.props.accessibilityRole === 'header');
      expect(locationHeader.props.children).toBe('Localização');
      const [value] = view.byTestId('profile-location-value');
      expect(value.props.accessibilityLabel).toBe('Localização: Sua posição atual: -23.5505, -46.6333');
      ['profile-location-device', 'profile-location-map', 'profile-save'].forEach((testID) => {
        expect(view.pressable(testID).props.accessibilityRole).toBe('button');
        expect(view.pressable(testID).props.accessibilityState).toEqual({ disabled: false, busy: false });
      });
      expect(view.pressable('profile-location-device').props.accessibilityLabel).toBe('Usar minha localização atual');
    });

    it('AC-33: reading order follows the visual order: field, "Adicionar", counter, chips, location, save', async () => {
      const view = await mount({ region: REGION });
      await view.add('A, B');
      const order = view.renderer.root
        .findAll((node) => typeof node.type === 'string' && typeof node.props.testID === 'string')
        .map((node) => node.props.testID)
        .filter((id, index, all) => all.indexOf(id) === index);
      const positions = ['profile-tech-input', 'profile-tech-add', 'profile-tech-count', 'profile-tech-remove-0',
        'profile-tech-remove-1', 'profile-location-value', 'profile-location-device', 'profile-location-map',
        'profile-location-disclosure', 'profile-save'].map((id) => order.indexOf(id));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    });

    it('AC-34: success, errors, validation and location results are each announced once, politely', async () => {
      const read = deferred();
      Location.getCurrentPositionAsync.mockReturnValue(read.promise);
      const view = await mount({ region: REGION });
      read.resolve(POSITION);
      await view.flush();
      await view.press('profile-location-map');
      await view.press('profile-save');
      await view.add('Go');
      backend['POST /devs'] = () => [500, {}];
      await view.press('profile-save');
      backend['POST /devs'] = (body) => [200, storedFrom(body)];
      await view.press('profile-save');
      expect(announced().every(([, options]) => options && options.queue === true)).toBe(true);
      const texts = announcedTexts();
      const once = (text) => expect(texts.filter((t) => t === text)).toHaveLength(1);
      once('Obtendo sua localização…');
      once('Sua posição atual: -23.5505, -46.6333');
      once('Centro do mapa: -23.56, -46.64');
      once('Informe pelo menos uma tech.');
      once('Go adicionada. 1 de 30 techs.');
      once('Não foi possível salvar o perfil, tente novamente.');
      once('Perfil criado');
      // The old announcement API (not polite) is not used here.
      expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();
    });

    it('AC-34: each location problem is announced once', async () => {
      Location.requestForegroundPermissionsAsync.mockResolvedValue(BLOCKED);
      await mount();
      expect(announcedTexts().filter((t) => t.startsWith('A localização está bloqueada'))).toHaveLength(1);
    });

    it('AC-35, AC-36: chips wrap, a long chip wraps its text, and every control is at least 44 x 44 pt', async () => {
      const view = await mount({ region: REGION });
      await view.add('x'.repeat(50));
      const [list] = view.byTestId('profile-tech-list');
      expect(StyleSheet.flatten(list.props.style)).toMatchObject({ flexDirection: 'row', flexWrap: 'wrap' });
      const [chipText] = view.byTestId('profile-tech-chip-0');
      expect(chipText.props.numberOfLines).toBeUndefined();
      expect(StyleSheet.flatten(chipText.props.style).flexShrink).toBe(1);
      const remove = StyleSheet.flatten(view.removeButton(0).props.style({ pressed: false }));
      expect(remove.width).toBeGreaterThanOrEqual(44);
      expect(remove.minHeight).toBeGreaterThanOrEqual(44);
      expect(remove.flexShrink).toBe(0);
      ['profile-tech-add', 'profile-location-device', 'profile-location-map', 'profile-save'].forEach((testID) => {
        const style = StyleSheet.flatten(view.pressable(testID).props.style({ pressed: false }));
        expect(style.minHeight).toBeGreaterThanOrEqual(44);
      });
    });
  });
});
