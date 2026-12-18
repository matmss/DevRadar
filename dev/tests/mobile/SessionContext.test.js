// src/SessionContext.js: restoring the session at launch, and going back to the sign-in screen on
// an auth failure from the API or the socket (US-7). Services are mocked at their boundaries
// (secure store, HTTP adapter, socket.io-client, system auth session).
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { NativeModules, Platform, Settings } from 'react-native';

// react-native's iOS Settings (read by an E2E build for its launch token) needs its native module.
jest.mock('react-native/Libraries/Settings/NativeSettingsManager', () => ({
  __esModule: true,
  default: { getConstants: () => ({ settings: {} }), setValues: jest.fn(), deleteValues: jest.fn() },
}));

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
// These tests launch an app that has run on this install before: the install marker exists, so the
// first-launch check keeps the stored session. A fresh install is in SessionContext.install.test.js.
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/Documents/',
  getInfoAsync: jest.fn(async () => ({ exists: true, isDirectory: false })),
  writeAsStringAsync: jest.fn(async () => {}),
}));
jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }));
jest.mock('expo-crypto', () => {
  const crypto = require('crypto');
  return {
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
    CryptoEncoding: { BASE64: 'base64' },
    getRandomBytes: (count) => new Uint8Array(crypto.randomBytes(count)),
    digestStringAsync: async (algorithm, data, options) => crypto.createHash('sha256').update(data, 'utf8').digest(options.encoding),
  };
});
jest.mock('socket.io-client', () => {
  const listeners = {};
  const fakeSocket = {
    auth: undefined,
    io: { opts: {} },
    on: (event, fn) => { (listeners[event] = listeners[event] || []).push(fn); },
    off: (event, fn) => { listeners[event] = (listeners[event] || []).filter((l) => l !== fn); },
    connect: jest.fn(),
    disconnect: jest.fn(),
    emitLocal: (event, payload) => (listeners[event] || []).forEach((fn) => fn(payload)),
  };
  const factory = () => fakeSocket;
  factory.fakeSocket = fakeSocket;
  return { __esModule: true, default: factory };
});

const SecureStore = require('expo-secure-store');
const WebBrowser = require('expo-web-browser');
const { fakeSocket } = require('socket.io-client').default;
const { default: api } = require('../../mobile/src/services/api');
const socketService = require('../../mobile/src/services/socket');
const { SessionProvider, useSession } = require('../../mobile/src/SessionContext');
const { getToken } = require('../../mobile/src/services/session');
const { AUTH_REDIRECT_URI } = require('../../mobile/src/config');

const TOKEN_KEY = 'devradar.session_token';
const USER = { github_id: 810438, github_username: 'gaearon', name: 'Dan Abramov', avatar_url: null };

let routes; // path -> (config) => [status, data]

/** Fake backend: answers through the real api instance (so its interceptors run). */
function installBackend() {
  api.defaults.adapter = async (config) => {
    const answer = routes[`${config.method.toUpperCase()} ${config.url}`];
    if (!answer) throw Object.assign(new Error(`unexpected ${config.method} ${config.url}`), { config });
    const [status, data] = answer(config);
    const response = { status, data, headers: {}, config, statusText: String(status) };
    if (status === 0) throw Object.assign(new Error('Network Error'), { config });
    if (status >= 400) throw Object.assign(new Error(`status ${status}`), { config, response });
    return response;
  };
}

let session;
function Probe() {
  session = useSession();
  return null;
}

/**
 * Starts the app. With `launchArgs.e2eSessionToken`, the Android launch arguments hold that value:
 * a fake of the in-app module DevRadarE2ELaunchArgs (android/app/.../E2ELaunchArgs.kt) hands it
 * over once, as the native one does.
 * @param {{ e2eSessionToken?: unknown }} [launchArgs]
 */
async function launch(launchArgs) {
  if (launchArgs) {
    let pending = launchArgs.e2eSessionToken;
    NativeModules.DevRadarE2ELaunchArgs = {
      takeSessionToken: jest.fn(async () => {
        const token = pending === undefined ? null : pending;
        pending = undefined;
        return token;
      }),
    };
  } else {
    delete NativeModules.DevRadarE2ELaunchArgs;
  }
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(<SessionProvider><Probe /></SessionProvider>);
  });
  return renderer;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('SessionProvider', () => {
  let warn;
  let renderer;
  beforeEach(() => {
    SecureStore.__store.clear();
    jest.clearAllMocks();
    routes = {};
    installBackend();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    warn.mockRestore();
  });

  it('shows the sign-in screen when nothing is stored', async () => {
    renderer = await launch();
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: null });
  });

  it('lands on the map with a stored, valid session (relaunch)', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    routes['GET /auth/me'] = (config) => [config.headers.Authorization === 'Bearer stored-token' ? 200 : 401, USER];
    renderer = await launch();
    expect(session.state).toEqual({ status: 'signedIn', user: USER, notice: null });
  });

  it('goes to the sign-in screen with "Sessão expirada" when the stored token has expired', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'expired-token');
    routes['GET /auth/me'] = () => [401, { error: 'Session expired, sign in again', code: 'token_expired', details: [] }];
    renderer = await launch();
    await flush();
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: 'Sessão expirada, entre novamente' });
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
  });

  // Auth slice 6 (Q10): tokens stored by earlier versions (subject = login, no GitHub id) are
  // answered token_invalid. The app goes to the sign-in screen (never an empty map), forgets the
  // token, and signing in again works.
  it('goes to the sign-in screen when the stored token predates GitHub ids, and signing in again works', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'pre-slice-6-token');
    routes['GET /auth/me'] = (config) => (config.headers.Authorization === 'Bearer fresh-token'
      ? [200, USER]
      : [401, { error: 'Invalid session token', code: 'token_invalid', details: [] }]);
    renderer = await launch();
    await flush();
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: 'Sua sessão não é mais válida, entre novamente' });
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
    expect(getToken()).toBeNull();

    WebBrowser.openAuthSessionAsync.mockResolvedValue({ type: 'success', url: `${AUTH_REDIRECT_URI}?code=c` });
    routes['POST /auth/token'] = () => [200, { token: 'fresh-token', user: USER }];
    await act(async () => session.signIn());
    expect(session.state).toEqual({ status: 'signedIn', user: USER, notice: null });
    expect(SecureStore.__store.get(TOKEN_KEY)).toBe('fresh-token');
  });

  it('keeps the token and offers a retry when the server is unreachable', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    routes['GET /auth/me'] = () => [0];
    renderer = await launch();
    expect(session.state.status).toBe('unavailable');
    expect(SecureStore.__store.get(TOKEN_KEY)).toBe('stored-token');

    routes['GET /auth/me'] = () => [200, USER];
    await act(async () => session.retry());
    expect(session.state.status).toBe('signedIn');
  });

  it('returns to the sign-in screen with a message when /search answers 401', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    routes['GET /auth/me'] = () => [200, USER];
    routes['GET /search'] = () => [401, { error: 'Invalid session token', code: 'token_invalid', details: [] }];
    renderer = await launch();

    await act(async () => {
      await api.get('/search', { params: { latitude: 1, longitude: 2, techs: 'Go' } }).catch(() => {});
    });
    await flush();
    expect(session.state.status).toBe('signedOut');
    expect(session.state.notice).toBe('Sua sessão não é mais válida, entre novamente');
    expect(getToken()).toBeNull();
    expect(fakeSocket.disconnect).toHaveBeenCalled();
  });

  it('returns to the sign-in screen with "Sessão expirada" when the socket handshake is refused as expired', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    routes['GET /auth/me'] = () => [200, USER];
    renderer = await launch();
    socketService.connect(1, 2, 'Go', getToken());

    await act(async () => {
      fakeSocket.emitLocal('connect_error', Object.assign(new Error('Session expired, sign in again'), {
        data: { code: 'token_expired', details: ['The session token has expired'] },
      }));
    });
    await flush();
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: 'Sessão expirada, entre novamente' });
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
  });

  it('returns to the sign-in screen when the socket handshake is refused as invalid (a token without a GitHub id)', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    routes['GET /auth/me'] = () => [200, USER];
    renderer = await launch();
    socketService.connect(1, 2, 'Go', getToken());

    await act(async () => {
      fakeSocket.emitLocal('connect_error', Object.assign(new Error('Invalid session token'), {
        data: { code: 'token_invalid', details: ['The session token is malformed or its signature is invalid'] },
      }));
    });
    await flush();
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: 'Sua sessão não é mais válida, entre novamente' });
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
  });

  it('ignores a late 401 for an older token after signing in again', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'old-token');
    routes['GET /auth/me'] = () => [200, USER];
    renderer = await launch();

    // A search sent with the old token is answered only after the user signed out and back in.
    let answerSearch;
    routes['GET /search'] = () => [401, { code: 'token_expired' }];
    const pending = new Promise((resolve) => { answerSearch = resolve; });
    const realAdapter = api.defaults.adapter;
    api.defaults.adapter = async (config) => {
      if (config.url === '/search') await pending;
      return realAdapter(config);
    };
    let search;
    await act(async () => {
      search = api.get('/search').catch(() => {});
    });

    await act(async () => session.signOut());
    WebBrowser.openAuthSessionAsync.mockResolvedValue({ type: 'success', url: `${AUTH_REDIRECT_URI}?code=c` });
    routes['POST /auth/token'] = () => [200, { token: 'new-token', user: USER }];
    await act(async () => session.signIn());
    expect(session.state.status).toBe('signedIn');

    await act(async () => {
      answerSearch();
      await search;
    });
    await flush();
    expect(session.state.status).toBe('signedIn');
    expect(getToken()).toBe('new-token');
    expect(SecureStore.__store.get(TOKEN_KEY)).toBe('new-token');
  });

  it('signs in through the system auth session and stores the token in secure storage', async () => {
    renderer = await launch();
    WebBrowser.openAuthSessionAsync.mockResolvedValue({ type: 'success', url: `${AUTH_REDIRECT_URI}?code=c` });
    routes['POST /auth/token'] = () => [200, { token: 'fresh-token', user: USER }];
    await act(async () => session.signIn());
    expect(session.state).toEqual({ status: 'signedIn', user: USER, notice: null });
    expect(SecureStore.__store.get(TOKEN_KEY)).toBe('fresh-token');
  });

  it('ignores a socket refusal for a handshake sent without a token after "Sair" (QA-AUTH4-1)', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    routes['GET /auth/me'] = () => [200, USER];
    renderer = await launch();
    await act(async () => session.signOut());

    // As if a late anonymous handshake still went out and the backend refused it.
    fakeSocket.auth = { token: null };
    await act(async () => {
      fakeSocket.emitLocal('connect_error', Object.assign(new Error('Authentication required'), {
        data: { code: 'token_missing', details: ['x'] },
      }));
    });
    await flush();
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: null });
  });

  it('ignores a 401 for a request sent without a token while signed out', async () => {
    renderer = await launch();
    routes['GET /search'] = () => [401, { code: 'token_missing' }];
    await act(async () => {
      await api.get('/search').catch(() => {});
    });
    await flush();
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: null });
  });

  it('runs one sign-in at a time when "Entrar com GitHub" is tapped twice', async () => {
    renderer = await launch();
    let finish;
    WebBrowser.openAuthSessionAsync.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    routes['POST /auth/token'] = () => [200, { token: 'fresh-token', user: USER }];

    let first;
    let second;
    await act(async () => {
      first = session.signIn();
      second = session.signIn();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(WebBrowser.openAuthSessionAsync).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish({ type: 'success', url: `${AUTH_REDIRECT_URI}?code=c` });
      await Promise.all([first, second]);
    });
    expect(session.state.status).toBe('signedIn');

    // The guard is released afterwards: signing in again later works.
    await act(async () => session.signOut());
    WebBrowser.openAuthSessionAsync.mockResolvedValue({ type: 'cancel' });
    await act(async () => session.signIn());
    expect(WebBrowser.openAuthSessionAsync).toHaveBeenCalledTimes(2);
  });

  it('shows "Login cancelado" when the user closes the auth session', async () => {
    renderer = await launch();
    WebBrowser.openAuthSessionAsync.mockResolvedValue({ type: 'cancel' });
    await act(async () => session.signIn());
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: 'Login cancelado' });
  });

  it('"Sair" clears secure storage and closes the socket', async () => {
    SecureStore.__store.set(TOKEN_KEY, 'stored-token');
    routes['GET /auth/me'] = () => [200, USER];
    renderer = await launch();
    socketService.connect(1, 2, 'Go', getToken());

    await act(async () => session.signOut());
    expect(session.state).toEqual({ status: 'signedOut', user: null, notice: null });
    expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
    expect(fakeSocket.disconnect).toHaveBeenCalled();
    expect(fakeSocket.auth).toEqual({});
  });
});

// E2E test builds only (src/services/e2eLaunchSession.js): a session token passed at launch is
// stored through saveToken and the app starts signed in. Without EXPO_PUBLIC_E2E=1 (any release
// build) the same launch is signed out and nothing is stored or requested.
describe('SessionProvider with an E2E launch token', () => {
  const LAUNCH_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMDAwMDAxIn0.ZTJlLWxhdW5jaA';
  const originalFlag = process.env.EXPO_PUBLIC_E2E;
  const originalOS = Platform.OS;
  let renderer;
  let logs;

  beforeEach(() => {
    SecureStore.__store.clear();
    jest.clearAllMocks();
    routes = {};
    installBackend();
    Platform.OS = 'android';
    logs = ['log', 'info', 'warn', 'error', 'debug'].map((level) => jest.spyOn(console, level).mockImplementation(() => {}));
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_E2E;
    else process.env.EXPO_PUBLIC_E2E = originalFlag;
    Platform.OS = originalOS;
    logs.forEach((spy) => spy.mockRestore());
  });

  /** Every console call so far, as text. */
  function logged() {
    return logs.flatMap((spy) => spy.mock.calls).map((args) => args.map(String).join(' ')).join('\n');
  }

  describe('without EXPO_PUBLIC_E2E=1', () => {
    beforeEach(() => {
      delete process.env.EXPO_PUBLIC_E2E;
    });

    it('ignores the launch token: signed out, nothing stored, no request', async () => {
      routes['GET /auth/me'] = () => [200, USER];
      renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
      expect(session.state).toEqual({ status: 'signedOut', user: null, notice: null });
      expect(NativeModules.DevRadarE2ELaunchArgs.takeSessionToken).not.toHaveBeenCalled();
      expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
      expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
      expect(getToken()).toBeNull();
    });

    it('keeps a stored session as it is', async () => {
      SecureStore.__store.set(TOKEN_KEY, 'stored-token');
      routes['GET /auth/me'] = (config) => [config.headers.Authorization === 'Bearer stored-token' ? 200 : 401, USER];
      renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
      expect(session.state.status).toBe('signedIn');
      expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
      expect(SecureStore.__store.get(TOKEN_KEY)).toBe('stored-token');
    });

    it('ignores it on iOS too (never reads the launch arguments)', async () => {
      Platform.OS = 'ios';
      const settingsGet = jest.spyOn(Settings, 'get').mockReturnValue(LAUNCH_TOKEN);
      try {
        renderer = await launch();
        expect(session.state.status).toBe('signedOut');
        expect(settingsGet).not.toHaveBeenCalled();
        expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
      } finally {
        settingsGet.mockRestore();
      }
    });
  });

  describe('with EXPO_PUBLIC_E2E=1', () => {
    beforeEach(() => {
      process.env.EXPO_PUBLIC_E2E = '1';
    });

    it('stores the launch token in secure storage and lands signed in', async () => {
      routes['GET /auth/me'] = (config) => [config.headers.Authorization === `Bearer ${LAUNCH_TOKEN}` ? 200 : 401, USER];
      renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
      expect(session.state).toEqual({ status: 'signedIn', user: USER, notice: null });
      expect(SecureStore.setItemAsync).toHaveBeenCalledWith(TOKEN_KEY, LAUNCH_TOKEN, { keychainAccessible: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY' });
      expect(getToken()).toBe(LAUNCH_TOKEN);
      expect(logged()).not.toContain(LAUNCH_TOKEN);
    });

    it('replaces a stored session', async () => {
      SecureStore.__store.set(TOKEN_KEY, 'stored-token');
      routes['GET /auth/me'] = (config) => [config.headers.Authorization === `Bearer ${LAUNCH_TOKEN}` ? 200 : 401, USER];
      renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
      expect(session.state.status).toBe('signedIn');
      expect(SecureStore.__store.get(TOKEN_KEY)).toBe(LAUNCH_TOKEN);
    });

    it('takes it from the launch arguments on iOS', async () => {
      Platform.OS = 'ios';
      const settingsGet = jest.spyOn(Settings, 'get').mockReturnValue(LAUNCH_TOKEN);
      try {
        routes['GET /auth/me'] = () => [200, USER];
        renderer = await launch();
        expect(session.state.status).toBe('signedIn');
        expect(SecureStore.__store.get(TOKEN_KEY)).toBe(LAUNCH_TOKEN);
      } finally {
        settingsGet.mockRestore();
      }
    });

    it('goes through the normal checks: a token the backend refuses ends on the sign-in screen and is forgotten', async () => {
      routes['GET /auth/me'] = () => [401, { error: 'Invalid session token', code: 'token_invalid', details: [] }];
      renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
      await flush();
      expect(session.state).toEqual({ status: 'signedOut', user: null, notice: 'Sua sessão não é mais válida, entre novamente' });
      expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
      expect(logged()).not.toContain(LAUNCH_TOKEN);
    });

    it('uses the launch token once: "Tentar novamente" after "Sair" does not sign back in', async () => {
      routes['GET /auth/me'] = () => [0];
      renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
      expect(session.state.status).toBe('unavailable');

      await act(async () => session.signOut());
      routes['GET /auth/me'] = () => [200, USER];
      await act(async () => session.retry());
      expect(session.state.status).toBe('signedOut');
      expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
      expect(NativeModules.DevRadarE2ELaunchArgs.takeSessionToken).toHaveBeenCalledTimes(1);
    });

    it('uses the launch token once on iOS too, where the launch arguments stay readable', async () => {
      Platform.OS = 'ios';
      const settingsGet = jest.spyOn(Settings, 'get').mockReturnValue(LAUNCH_TOKEN);
      try {
        routes['GET /auth/me'] = () => [0];
        renderer = await launch();
        expect(session.state.status).toBe('unavailable');
        await act(async () => session.signOut());
        routes['GET /auth/me'] = () => [200, USER];
        await act(async () => session.retry());
        expect(session.state.status).toBe('signedOut');
        expect(settingsGet.mock.calls.filter(([key]) => key === 'e2eSessionToken')).toHaveLength(1);
      } finally {
        settingsGet.mockRestore();
      }
    });

    it('iOS: a JS reload after "Sair" does not take the same launch argument again (QA-E2E-3)', async () => {
      Platform.OS = 'ios';
      // NSUserDefaults: the argument domain holds the launch token for the whole process; the app's
      // own defaults get the "taken" digest.
      const defaults = {};
      const settingsGet = jest.spyOn(Settings, 'get').mockImplementation((key) => (key === 'e2eSessionToken' ? LAUNCH_TOKEN : defaults[key]));
      const settingsSet = jest.spyOn(Settings, 'set').mockImplementation((values) => Object.assign(defaults, values));
      try {
        routes['GET /auth/me'] = () => [200, USER];
        renderer = await launch();
        expect(session.state.status).toBe('signedIn');
        // A digest, never the token itself.
        expect(Object.keys(defaults)).toEqual(['e2eSessionTokenTaken']);
        expect(defaults.e2eSessionTokenTaken).not.toContain(LAUNCH_TOKEN);
        expect(LAUNCH_TOKEN).not.toContain(defaults.e2eSessionTokenTaken);
        await act(async () => session.signOut());
        await act(async () => renderer.unmount());

        renderer = await launch(); // a new SessionProvider: what a JS reload mounts
        expect(session.state.status).toBe('signedOut');
        expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
      } finally {
        settingsGet.mockRestore();
        settingsSet.mockRestore();
      }
    });

    it('iOS: a different token is taken even after an earlier one', async () => {
      Platform.OS = 'ios';
      const OTHER = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMDAwMDAyIn0.b3RoZXI';
      const defaults = {};
      let arg = LAUNCH_TOKEN;
      const settingsGet = jest.spyOn(Settings, 'get').mockImplementation((key) => (key === 'e2eSessionToken' ? arg : defaults[key]));
      const settingsSet = jest.spyOn(Settings, 'set').mockImplementation((values) => Object.assign(defaults, values));
      try {
        routes['GET /auth/me'] = () => [200, USER];
        renderer = await launch();
        await act(async () => renderer.unmount());
        arg = OTHER; // the next launch, with a newly minted token
        renderer = await launch();
        expect(session.state.status).toBe('signedIn');
        expect(SecureStore.__store.get(TOKEN_KEY)).toBe(OTHER);
      } finally {
        settingsGet.mockRestore();
        settingsSet.mockRestore();
      }
    });

    it('is inert in a release bundle (__DEV__ false) even with EXPO_PUBLIC_E2E=1 (QA-E2E-1)', async () => {
      const originalDev = global.__DEV__;
      global.__DEV__ = false;
      try {
        SecureStore.__store.set(TOKEN_KEY, 'stored-token');
        routes['GET /auth/me'] = (config) => [config.headers.Authorization === 'Bearer stored-token' ? 200 : 401, USER];
        renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
        expect(session.state.status).toBe('signedIn');
        expect(NativeModules.DevRadarE2ELaunchArgs.takeSessionToken).not.toHaveBeenCalled();
        expect(SecureStore.__store.get(TOKEN_KEY)).toBe('stored-token');
      } finally {
        global.__DEV__ = originalDev;
      }
    });

    it('a launch argument that is no token ends signed out, the stored session removed (QA-E2E-4)', async () => {
      SecureStore.__store.set(TOKEN_KEY, 'stored-token');
      routes['GET /auth/me'] = () => [200, USER];
      renderer = await launch({ e2eSessionToken: 'not a token' });
      expect(session.state).toEqual({ status: 'signedOut', user: null, notice: null });
      expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
      expect(getToken()).toBeNull();
      expect(logged()).toContain('Ignored an E2E launch argument that is not a session token.');
      expect(logged()).not.toContain('not a token');
    });

    it('a launch token secure storage refuses ends signed out, the stored session removed (QA-E2E-4)', async () => {
      SecureStore.__store.set(TOKEN_KEY, 'stored-token');
      SecureStore.setItemAsync.mockImplementationOnce(async () => { throw new Error('Keystore unavailable'); });
      routes['GET /auth/me'] = () => [200, USER];
      renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
      expect(session.state.status).toBe('signedOut');
      expect(SecureStore.__store.has(TOKEN_KEY)).toBe(false);
      expect(logged()).not.toContain(LAUNCH_TOKEN);
    });

    it('even if the stored session cannot be removed, it is not used (QA-E2E-4)', async () => {
      SecureStore.__store.set(TOKEN_KEY, 'stored-token');
      SecureStore.deleteItemAsync.mockImplementationOnce(async () => { throw new Error('Keystore unavailable'); });
      routes['GET /auth/me'] = () => [200, USER];
      renderer = await launch({ e2eSessionToken: 'not a token' });
      expect(session.state.status).toBe('signedOut');
      expect(getToken()).toBeNull();
    });

    it('starts signed out when secure storage refuses the token, without logging it', async () => {
      SecureStore.setItemAsync.mockImplementationOnce(async () => { throw new Error('Keystore unavailable'); });
      renderer = await launch({ e2eSessionToken: LAUNCH_TOKEN });
      expect(session.state.status).toBe('signedOut');
      expect(logged()).toContain('Could not store the E2E launch session: Keystore unavailable');
      expect(logged()).not.toContain(LAUNCH_TOKEN);
    });

    it('ignores a value that is no token', async () => {
      renderer = await launch({ e2eSessionToken: 'not a token' });
      expect(session.state.status).toBe('signedOut');
      expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    });
  });
});
