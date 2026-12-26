// src/routes.js: the "Meu perfil" entry in the map's header (spec dev/docs/14-mobile-profile-spec.md
// AC-1), and the banner, the screen and the map agreeing on my profile after every create and
// delete (delivery 2: AC-2, AC-7, AC-21, AC-28, AC-30, section 10). The real navigator,
// SessionProvider, ProfileProvider, Main and MyProfile; mocked at their boundaries (secure store,
// HTTP adapter, socket.io-client, location, maps).
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

jest.setTimeout(30000);

jest.mock('expo-secure-store', () => {
  const store = new Map();
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
    __store: store,
    getItemAsync: jest.fn(async (key) => (store.has(key) ? store.get(key) : null)),
    setItemAsync: jest.fn(async (key, value) => { store.set(key, value); }),
    deleteItemAsync: jest.fn(async (key) => { store.delete(key); }),
  };
});
// Launched on this install before: the first-launch check keeps the stored session.
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/Documents/',
  getInfoAsync: jest.fn(async () => ({ exists: true, isDirectory: false })),
  writeAsStringAsync: jest.fn(async () => {}),
}));
jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { BASE64: 'base64' },
  getRandomBytes: (count) => new Uint8Array(count),
  digestStringAsync: async () => 'AAAA',
}));
jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
}));
// The map counts its mounts: opening "Meu perfil" and going back must not re-create it.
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
jest.mock('react-native-webview', () => {
  const { View } = require('react-native');
  return { WebView: View };
});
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

const SecureStore = require('expo-secure-store');
const Location = require('expo-location');
const { lifecycle } = require('react-native-maps');
const { fakeSocket } = require('socket.io-client').default;
const { default: api } = require('../../mobile/src/services/api');
const { SessionProvider } = require('../../mobile/src/SessionContext');
const { default: Routes } = require('../../mobile/src/routes');

const TOKEN_KEY = 'devradar.session_token';
const USER = { github_id: 810438, github_username: 'gaearon', name: 'Dan Abramov', avatar_url: null };
const POSITION = { coords: { latitude: -23.5505, longitude: -46.6333 } };
const OWN_DEV = {
  _id: 'me',
  github_id: 810438,
  github_username: 'gaearon',
  techs: ['ReactJS'],
  location: { type: 'Point', coordinates: [-46.6333, -23.5505] },
};

let requests;
let renderer;

// The system font scale, as useWindowDimensions() reads it (react-native's Jest preset starts at
// 2). Restored after each test.
const DIMENSIONS = { window: Dimensions.get('window'), screen: Dimensions.get('screen') };
function setFontScale(fontScale, width = DIMENSIONS.window.width) {
  act(() => {
    Dimensions.set({ window: { ...DIMENSIONS.window, fontScale, width }, screen: { ...DIMENSIONS.screen, fontScale, width } });
  });
}
afterEach(() => {
  Dimensions.set(DIMENSIONS);
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const byTestId = (testID) => renderer.root.findAll((node) => node.props.testID === testID && typeof node.type === 'string');
/** The deepest element with this testID that takes a press. */
function touchable(testID) {
  const found = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onPress === 'function');
  if (found.length === 0) throw new Error(`Nothing to press with testID ${testID}`);
  return found[found.length - 1];
}
async function press(testID) {
  await act(async () => { touchable(testID).props.onPress(); });
  await flush();
}
const visibleText = () => renderer.root.findAll((node) => typeof node.type === 'string' && typeof node.props.children === 'string')
  .map((node) => node.props.children);

/** A screen of the stack is on top when its content is not hidden behind the next one. */
function screenOnTop(testID) {
  const [node] = byTestId(testID);
  if (!node) return false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.props && (parent.props.accessibilityElementsHidden === true || parent.props.importantForAccessibility === 'no-hide-descendants')) {
      return false;
    }
  }
  return true;
}

describe('routes: "Meu perfil" in the map header (spec 14 AC-1)', () => {
  let warn;
  beforeEach(async () => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    SecureStore.__store.clear();
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    lifecycle.mounts = 0;
    lifecycle.unmounts = 0;
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    requests = [];
    api.defaults.adapter = async (config) => {
      requests.push(`${config.method.toUpperCase()} ${config.url}`);
      const answer = (status, data) => ({ status, statusText: String(status), headers: {}, config, data });
      if (config.url === '/auth/me') return answer(200, USER);
      if (config.url === '/search') return answer(200, { devs: [] });
      if (config.url === '/devs/me') return answer(200, OWN_DEV);
      throw Object.assign(new Error(`unexpected ${config.url}`), { config });
    };
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    warn.mockRestore();
  });

  async function launch() {
    await act(async () => {
      renderer = TestRenderer.create(<SessionProvider><Routes /></SessionProvider>);
    });
    await flush();
    await flush();
  }

  it('the header offers "Meu perfil" (a button with that label) next to "Sair", in every location state', async () => {
    // Default text size: the login is in the header (spec 16 R9).
    setFontScale(1);
    // Locating: the position never arrives.
    Location.getCurrentPositionAsync.mockReturnValue(new Promise(() => {}));
    await launch();
    expect(byTestId('location-loading')).toHaveLength(1);
    const button = touchable('my-profile-button');
    expect(button.props.accessibilityRole).toBe('button');
    expect(button.props.accessibilityLabel).toBe('Meu perfil');
    expect(button.findAllByProps({ children: 'Meu perfil' }).length).toBeGreaterThan(0);
    expect(byTestId('sign-out-button')).toHaveLength(1);
    // AC-35, AC-36: both header buttons keep at least 44 x 44 pt and never shrink; only the login
    // truncates (one line).
    ['my-profile-button', 'sign-out-button'].forEach((testID) => {
      const style = StyleSheet.flatten(touchable(testID).props.style);
      expect(style.minHeight).toBeGreaterThanOrEqual(44);
      expect(style.minWidth).toBeGreaterThanOrEqual(44);
      expect(style.flexShrink).toBe(0);
    });
    const [login] = byTestId('signed-in-username');
    expect(login.props.numberOfLines).toBe(1);
    expect(StyleSheet.flatten(login.props.style).flexShrink).toBe(1);
  });

  it.each([
    ['denied', { granted: false, canAskAgain: true }, 'location-error'],
    ['blocked', { granted: false, canAskAgain: false }, 'open-settings'],
  ])('%s: "Meu perfil" is offered and opens the screen', async (_, permission, shown) => {
    Location.requestForegroundPermissionsAsync.mockResolvedValue(permission);
    await launch();
    expect(byTestId(shown).length).toBeGreaterThan(0);
    await press('my-profile-button');
    expect(byTestId('my-profile-screen')).toHaveLength(1);
  });

  it('unavailable: "Meu perfil" is offered', async () => {
    Location.getCurrentPositionAsync.mockRejectedValue(new Error('Location services are off'));
    await launch();
    expect(byTestId('location-retry-button')).toHaveLength(1);
    expect(touchable('my-profile-button')).toBeTruthy();
  });

  it('opens the "Meu perfil" screen (not the GitHub Profile), and back finds the map, its search and its subscription unchanged', async () => {
    await launch();
    expect(byTestId('map-view')).toHaveLength(1);
    // A search: text typed, results shown, the live subscription opened.
    const [input] = renderer.root.findAll((node) => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function');
    await act(async () => { input.props.onChangeText('ReactJS'); });
    await press('search-button');
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    const disconnects = fakeSocket.disconnect.mock.calls.length; // connect() starts with one
    // The list view, too.
    await press('nearby-list-toggle');
    expect(byTestId('nearby-list')).toHaveLength(1);

    await press('my-profile-button');
    expect(byTestId('my-profile-screen')).toHaveLength(1);
    expect(screenOnTop('my-profile-screen')).toBe(true);
    expect(byTestId('profile-webview')).toHaveLength(0);
    expect(visibleText()).toContain('Meu perfil'); // the screen's title
    expect(requests).toContain('GET /devs/me');

    // The map stays mounted underneath: nothing re-created, searched or reconnected.
    expect(byTestId('map-view')).toHaveLength(1);
    expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
    expect(fakeSocket.disconnect).toHaveBeenCalledTimes(disconnects);

    // Back (the header's back button calls goBack).
    const navigation = renderer.root.findAll((node) => node.props.navigation && node.props.route && node.props.route.name === 'MyProfile')[0].props.navigation;
    await act(async () => { navigation.goBack(); });
    await flush();
    expect(byTestId('my-profile-screen')).toHaveLength(0);
    expect(byTestId('map-view')).toHaveLength(1);
    expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    expect(fakeSocket.disconnect).toHaveBeenCalledTimes(disconnects);
    expect(requests.filter((request) => request === 'GET /search')).toHaveLength(1);
    const [searchInput] = renderer.root.findAll((node) => node.props.testID === 'search-input' && typeof node.props.onChangeText === 'function');
    expect(searchInput.props.value).toBe('ReactJS');
    expect(byTestId('nearby-list')).toHaveLength(1);
  });

  it('"Usar o centro do mapa" is offered once the map has a region, with the region the map shows', async () => {
    await launch();
    const [map] = renderer.root.findAll((node) => node.props.testID === 'map-view' && typeof node.props.onRegionChangeComplete === 'function');
    await act(async () => { map.props.onRegionChangeComplete({ latitude: -23.6, longitude: -46.7, latitudeDelta: 0.04, longitudeDelta: 0.04 }); });
    await press('my-profile-button');
    await press('profile-location-map');
    const [value] = byTestId('profile-location-value');
    expect(value.props.children).toBe('Centro do mapa: -23.6, -46.7');
  });

  it('no "Usar o centro do mapa" while the map has no region', async () => {
    Location.getCurrentPositionAsync.mockReturnValue(new Promise(() => {}));
    await launch();
    await press('my-profile-button');
    expect(byTestId('my-profile-screen')).toHaveLength(1);
    expect(byTestId('profile-location-device')).toHaveLength(1);
    expect(byTestId('profile-location-map')).toHaveLength(0);
  });

  it('a 401 on "Atualizar" ends the session the usual way: the sign-in screen with its message, no profile error', async () => {
    const adapter = api.defaults.adapter;
    api.defaults.adapter = async (config) => {
      if (config.method === 'put') {
        requests.push('PUT /devs/me');
        const response = { status: 401, statusText: '401', headers: {}, config, data: { code: 'token_invalid' } };
        throw Object.assign(new Error('Request failed with status code 401'), { config, response });
      }
      return adapter(config);
    };
    await launch();
    await press('my-profile-button');
    await press('profile-save');
    expect(requests).toContain('PUT /devs/me');
    expect(byTestId('sign-in-screen')).toHaveLength(1);
    const [notice] = byTestId('sign-in-notice');
    expect(notice.props.children).toBe('Sua sessão não é mais válida, entre novamente');
    expect(byTestId('my-profile-screen')).toHaveLength(0);
    expect(byTestId('profile-error')).toHaveLength(0);
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
  });

  it('the conflict\'s "Sair" is the session\'s own sign-out: back to sign-in, the stored session and the unsaved input gone', async () => {
    const adapter = api.defaults.adapter;
    api.defaults.adapter = async (config) => {
      if (config.url === '/devs/me' && config.method === 'get') {
        const response = { status: 404, statusText: '404', headers: {}, config, data: { code: 'dev_not_found' } };
        throw Object.assign(new Error('Request failed with status code 404'), { config, response });
      }
      if (config.method === 'post' && config.url === '/devs') {
        const response = { status: 409, statusText: '409', headers: {}, config, data: { code: 'github_username_conflict' } };
        throw Object.assign(new Error('Request failed with status code 409'), { config, response });
      }
      return adapter(config);
    };
    await launch();
    await press('my-profile-button');
    const [techInput] = renderer.root.findAll((node) => node.props.testID === 'profile-tech-input' && typeof node.type === 'string');
    await act(async () => { techInput.props.onChangeText('Go'); });
    await press('profile-save');
    expect(byTestId('profile-conflict-sign-out')).toHaveLength(1);
    // The session is otherwise kept until "Sair".
    expect(SecureStore.__store.get(TOKEN_KEY)).toBe('stored-token');
    await press('profile-conflict-sign-out');
    expect(byTestId('sign-in-screen')).toHaveLength(1);
    expect(byTestId('sign-in-notice')).toHaveLength(0);
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
    expect(byTestId('my-profile-screen')).toHaveLength(0);
    expect(byTestId('profile-tech-chip-0')).toHaveLength(0);
  });
});

describe('routes: the banner, "Meu perfil" and the map agree on my profile (spec 14 delivery 2)', () => {
  let warn;
  // My profile as the fake backend stores it (null: none), and the devs /search finds besides me.
  let stored;
  const OTHER = {
    _id: 'other',
    github_id: 42,
    github_username: 'ana',
    name: 'Ana',
    techs: ['ReactJS'],
    location: { type: 'Point', coordinates: [-46.634, -23.551] },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    SecureStore.__store.clear();
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    lifecycle.mounts = 0;
    lifecycle.unmounts = 0;
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    requests = [];
    stored = null;
    api.defaults.adapter = async (config) => {
      const key = `${config.method.toUpperCase()} ${config.url}`;
      requests.push(key);
      const answer = (status, data) => ({ status, statusText: String(status), headers: {}, config, data });
      const fail = (status, data) => {
        throw Object.assign(new Error(`Request failed with status code ${status}`), { config, response: answer(status, data) });
      };
      const body = config.data ? JSON.parse(config.data) : null;
      const fromBody = () => ({
        _id: 'me',
        github_id: USER.github_id,
        github_username: USER.github_username,
        name: USER.name,
        techs: body.techs.split(',').map((tech) => tech.trim()),
        location: { type: 'Point', coordinates: [body.longitude, body.latitude] },
      });
      switch (key) {
        case 'GET /auth/me': return answer(200, USER);
        case 'GET /devs/me': return stored ? answer(200, stored) : fail(404, { code: 'dev_not_found' });
        case 'POST /devs': stored = stored || fromBody(); return answer(200, stored);
        case 'PUT /devs/me': if (!stored) fail(404, { code: 'dev_not_found' }); stored = fromBody(); return answer(200, stored);
        case 'DELETE /devs/me': if (!stored) fail(404, { code: 'dev_not_found' }); stored = null; return answer(204, '');
        case 'GET /search': {
          const techs = String(config.params.techs).split(',');
          const devs = [OTHER, stored].filter((dev) => dev && dev.techs.some((tech) => techs.includes(tech)));
          return answer(200, { devs });
        }
        default: throw Object.assign(new Error(`unexpected ${key}`), { config });
      }
    };
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    warn.mockRestore();
  });

  async function launch() {
    await act(async () => {
      renderer = TestRenderer.create(<SessionProvider><Routes /></SessionProvider>);
    });
    await flush();
    await flush();
  }
  async function back() {
    const navigation = renderer.root.findAll((node) => node.props.navigation && node.props.route && node.props.route.name === 'MyProfile')[0].props.navigation;
    await act(async () => { navigation.goBack(); });
    await flush();
  }
  async function typeIn(testID, text) {
    const [input] = renderer.root.findAll((node) => node.props.testID === testID && typeof node.props.onChangeText === 'function');
    await act(async () => { input.props.onChangeText(text); });
  }
  const rows = () => renderer.root
    .findAll((node) => typeof node.type === 'string' && /^nearby-item-[^-]+$/.test(String(node.props.testID)))
    .map((node) => node.props.testID.slice('nearby-item-'.length));
  const notice = () => {
    const [node] = byTestId('profile-notice');
    return node && node.props.children;
  };

  it('AC-2, AC-7: no profile: the banner\'s "Criar perfil" opens "Meu perfil"; after "Salvar" the banner is gone', async () => {
    await launch();
    expect(byTestId('map-view')).toHaveLength(1);
    expect(byTestId('profile-banner')).toHaveLength(1);
    expect(requests.filter((request) => request === 'GET /devs/me')).toHaveLength(1);

    await press('profile-banner-create');
    expect(screenOnTop('my-profile-screen')).toBe(true);
    await typeIn('profile-tech-input', 'ReactJS');
    await press('profile-tech-add');
    await press('profile-save');
    expect(notice()).toBe('Perfil criado');
    // The banner is gone already, under "Meu perfil".
    expect(byTestId('profile-banner')).toHaveLength(0);
    // No search yet: none runs (AC-29).
    expect(requests).not.toContain('GET /search');

    await back();
    expect(byTestId('profile-banner')).toHaveLength(0);
    expect(lifecycle).toEqual({ mounts: 1, unmounts: 0 });
  });

  it('AC-28, AC-21, AC-30: after a search, an update refreshes it silently; a delete removes my row and brings the banner back', async () => {
    stored = {
      _id: 'me',
      github_id: USER.github_id,
      github_username: USER.github_username,
      techs: ['Go'],
      location: { type: 'Point', coordinates: [-46.6333, -23.5505] },
    };
    await launch();
    expect(byTestId('profile-banner')).toHaveLength(0);
    await typeIn('search-input', 'ReactJS');
    await press('search-button');
    await press('nearby-list-toggle');
    expect(rows()).toEqual(['other']);
    const connects = fakeSocket.connect.mock.calls.length;

    // Update: now I match "ReactJS", and appear without a new tap on search.
    await press('my-profile-button');
    await typeIn('profile-tech-input', 'ReactJS');
    await press('profile-tech-add');
    await press('profile-save');
    expect(notice()).toBe('Perfil atualizado');
    expect(requests.filter((request) => request === 'GET /search')).toHaveLength(2);
    expect(rows().sort()).toEqual(['me', 'other']);
    expect(fakeSocket.connect).toHaveBeenCalledTimes(connects);

    // Delete, confirmed: my row is gone at once (no live event in this test) and the banner returns.
    await press('profile-delete');
    await press('profile-delete-confirm');
    expect(notice()).toBe('Perfil excluído');
    expect(rows()).toEqual(['other']);
    expect(byTestId('profile-banner')).toHaveLength(1);
    expect(requests.filter((request) => request === 'GET /search')).toHaveLength(2);
    await back();
    expect(rows()).toEqual(['other']);
    expect(byTestId('profile-banner')).toHaveLength(1);
    expect(byTestId('search-input')).toHaveLength(1);
  });

  it('"Agora não" hides the banner; a sign-out and a new session start over (section 10)', async () => {
    await launch();
    await press('profile-banner-dismiss');
    expect(byTestId('profile-banner')).toHaveLength(0);
    await press('sign-out-button');
    expect(byTestId('sign-in-screen')).toHaveLength(1);
    expect(byTestId('profile-banner')).toHaveLength(0);
    // The next launch with a stored session (a new process: a new SessionProvider) shows it again.
    await act(async () => renderer.unmount());
    renderer = null;
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    await launch();
    expect(byTestId('profile-banner')).toHaveLength(1);
  });
});

// Spec 16 (dev/docs/16-map-screen-usability-spec.md) R7 to R10: the map's header at large text.
describe('routes: the map header at every text size (spec 16)', () => {
  let warn;
  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    SecureStore.__store.clear();
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    Location.requestForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    Location.getCurrentPositionAsync.mockResolvedValue(POSITION);
    requests = [];
    api.defaults.adapter = async (config) => {
      requests.push(`${config.method.toUpperCase()} ${config.url}`);
      const answer = (status, data) => ({ status, statusText: String(status), headers: {}, config, data });
      if (config.url === '/auth/me') return answer(200, USER);
      if (config.url === '/search') return answer(200, { devs: [] });
      if (config.url === '/devs/me') return answer(200, OWN_DEV);
      throw Object.assign(new Error(`unexpected ${config.url}`), { config });
    };
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    warn.mockRestore();
  });

  async function launch() {
    await act(async () => {
      renderer = TestRenderer.create(<SessionProvider><Routes /></SessionProvider>);
    });
    await flush();
    await flush();
  }
  /** The Text inside the touchable with this testID. */
  const buttonText = (testID) => touchable(testID).findAll((node) => typeof node.type === 'string' && node.type === 'Text');

  it.each([[1], [1.15], [1.3]])('font scale %s: the header shows the login under signed-in-username (AC-7)', async (scale) => {
    setFontScale(scale);
    await launch();
    const [login] = byTestId('signed-in-username');
    expect(login.props.children).toBe('gaearon');
    expect(login.props.numberOfLines).toBe(1);
    expect(login.props.maxFontSizeMultiplier).toBe(1.5);
  });

  it.each([[1.31], [1.5], [2], [3.1]])('font scale %s: no username in the header (AC-6)', async (scale) => {
    setFontScale(scale);
    await launch();
    expect(byTestId('map-view')).toHaveLength(1);
    expect(byTestId('signed-in-username')).toHaveLength(0);
    expect(byTestId('my-profile-button')).toHaveLength(1);
    expect(byTestId('sign-out-button')).toHaveLength(1);
  });

  it('the title "DevRadar" and both buttons grow up to 1.5x, on one line for the title; the buttons never shrink (R3, R7, R8)', async () => {
    setFontScale(1);
    await launch();
    const [title] = byTestId('map-header-title');
    expect(title.props.children).toBe('DevRadar');
    expect(title.props.numberOfLines).toBe(1);
    expect(title.props.maxFontSizeMultiplier).toBe(1.5);
    expect(StyleSheet.flatten(title.props.style).flexShrink).toBe(1);
    ['my-profile-button', 'sign-out-button'].forEach((testID) => {
      const texts = buttonText(testID);
      expect(texts).toHaveLength(1);
      expect(texts[0].props.maxFontSizeMultiplier).toBe(1.5);
      expect(texts[0].props.numberOfLines).toBeUndefined();
      const style = StyleSheet.flatten(touchable(testID).props.style);
      expect(style).toMatchObject({ flexShrink: 0 });
      expect(style.minWidth).toBeGreaterThanOrEqual(44);
      expect(style.minHeight).toBeGreaterThanOrEqual(44);
    });
  });

  // Models iOS (R10, AC-8 are iOS only): on Android the change re-creates the activity and the
  // tree mounts again at the new size (user decision 2026-12-26, spec 16 section 7).
  it('a text size change while the app is open applies without a relaunch (R10, AC-8, iOS)', async () => {
    setFontScale(1);
    await launch();
    expect(byTestId('signed-in-username')).toHaveLength(1);
    setFontScale(2);
    await flush();
    expect(byTestId('signed-in-username')).toHaveLength(0);
    expect(byTestId('map-view')).toHaveLength(1);
    setFontScale(1.3);
    await flush();
    expect(byTestId('signed-in-username')).toHaveLength(1);
  });

  // QA-MS-6: on iOS the capped header texts kept their old boxes after a live change ("Dev",
  // "Meu pe...", "Sai"), so the title and the right side mount again (a new host instance); the map
  // screen under them does not, and nothing is read again.
  it.each([[1, 1.15], [1, 2], [1.5, 3.1]])('from font scale %s to %s the title and the right side mount again, the map does not (R10, QA-MS-6)', async (before, after) => {
    setFontScale(before);
    await launch();
    // Exactly one node per testID (QA-MS-7).
    const hostOf = (testID) => {
      const nodes = byTestId(testID);
      if (nodes.length !== 1) throw new Error(`${nodes.length} nodes with ${testID}, expected 1`);
      return nodes[0]._fiber.stateNode;
    };
    const header = ['map-header-title', 'my-profile-button', 'sign-out-button'];
    if (byTestId('signed-in-username').length > 0 && after <= 1.3) header.push('signed-in-username');
    const old = Object.fromEntries([...header, 'map-view', 'search-input'].map((testID) => [testID, hostOf(testID)]));
    const requestsBefore = [...requests];
    setFontScale(after);
    await flush();
    header.forEach((testID) => {
      expect([testID, hostOf(testID) === old[testID]]).toEqual([testID, false]);
    });
    ['map-view', 'search-input'].forEach((testID) => {
      expect([testID, hostOf(testID) === old[testID]]).toEqual([testID, true]);
    });
    expect(byTestId('map-header-title')[0].props.children).toBe('DevRadar');
    expect(requests).toEqual(requestsBefore);
    setFontScale(before);
    await flush();
    [...header, 'map-view', 'search-input'].forEach((testID) => expect([testID, byTestId(testID).length]).toEqual([testID, 1]));
  });

  it.each([[1], [2]])('font scale %s: "Meu perfil" says "Conectado como <login>", whole, wrapping and uncapped (R9, AC-6)', async (scale) => {
    setFontScale(scale);
    await launch();
    await press('my-profile-button');
    const [line] = byTestId('profile-signed-in-as');
    expect(line.props.children).toBe('Conectado como gaearon');
    expect(line.props.numberOfLines).toBeUndefined();
    expect(line.props.maxFontSizeMultiplier).toBeUndefined();
  });

  it.each([
    // [window width, font scale, the username's maximum width (0: not shown)]
    [375, 1, 100],
    [375, 1.15, 70],
    [375, 1.3, 41],
    [411, 1.3, 77],
    [402, 1, 120],
    [320, 1.3, 0],
  ])('%s wide at font scale %s: the username is at most %s wide, leaving "DevRadar" and the buttons their room (R8)', async (width, scale, maxWidth) => {
    setFontScale(scale, width);
    await launch();
    const [login] = byTestId('signed-in-username');
    if (maxWidth === 0) {
      expect(login).toBeUndefined();
    } else {
      expect(StyleSheet.flatten(login.props.style).maxWidth).toBe(maxWidth);
      expect(login.props.numberOfLines).toBe(1);
    }
    // The buttons are there whatever the width.
    expect(byTestId('my-profile-button')).toHaveLength(1);
    expect(byTestId('sign-out-button')).toHaveLength(1);
  });

  it('"Meu perfil" says who is signed in also when GET /devs/me fails (QA-MS-3)', async () => {
    setFontScale(2);
    const adapter = api.defaults.adapter;
    api.defaults.adapter = async (config) => {
      if (config.url === '/devs/me') {
        throw Object.assign(new Error('Request failed with status code 500'), {
          config, response: { status: 500, statusText: '500', headers: {}, config, data: { code: 'internal_error' } },
        });
      }
      return adapter(config);
    };
    await launch();
    await press('my-profile-button');
    expect(byTestId('profile-load-error')).toHaveLength(1);
    expect(byTestId('profile-signed-in-as')[0].props.children).toBe('Conectado como gaearon');
  });

  it('"Sair" still signs out at the largest text', async () => {
    setFontScale(2);
    await launch();
    await press('sign-out-button');
    expect(byTestId('sign-in-screen')).toHaveLength(1);
  });
});
