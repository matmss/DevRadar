// src/SessionContext.js with src/services/installCheck.js: the first launch after an install starts
// signed out even if the iOS Keychain kept the previous install's session (BUG-019, spec 11).
//
// Each launch is a new process: all JS modules are loaded again (jest.resetModules), while the
// native state (secure store, the app's document directory, NSUserDefaults, the Android launch
// argument) lives on globalThis and survives, as on a device. "Reinstall" = the document directory
// and NSUserDefaults are emptied, the secure store is kept (iOS Keychain).
const path = require('path');

const MOBILE_SRC = path.resolve(__dirname, '../../mobile/src');

const native = {
  secureStore: new Map(),
  documents: new Map(),
  argumentDomain: {},
  persistentDomain: {},
  androidPendingToken: null,
  calls: [],
  // Optional overrides, set per test: async (uri) => info | async (uri, contents) | async (key)
  readMarker: null,
  writeMarker: null,
  deleteSession: null,
};
globalThis.__installNative = native;

jest.mock('react-native/Libraries/Settings/NativeSettingsManager', () => ({
  __esModule: true,
  default: {
    getConstants: () => ({
      settings: { ...globalThis.__installNative.persistentDomain, ...globalThis.__installNative.argumentDomain },
    }),
    setValues: (values) => Object.assign(globalThis.__installNative.persistentDomain, values),
    deleteValues: (keys) => keys.forEach((key) => delete globalThis.__installNative.persistentDomain[key]),
  },
}));
jest.mock('expo-secure-store', () => {
  const n = () => globalThis.__installNative;
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
    getItemAsync: async (key) => {
      n().calls.push('load session');
      return n().secureStore.has(key) ? n().secureStore.get(key) : null;
    },
    setItemAsync: async (key, value) => {
      n().calls.push('save session');
      n().secureStore.set(key, value);
    },
    deleteItemAsync: async (key) => {
      n().calls.push('delete session');
      if (n().deleteSession) return n().deleteSession(key);
      n().secureStore.delete(key);
      return undefined;
    },
  };
});
jest.mock('expo-file-system/legacy', () => {
  const n = () => globalThis.__installNative;
  return {
    documentDirectory: 'file:///app/Documents/',
    getInfoAsync: async (uri) => {
      n().calls.push('read marker');
      if (n().readMarker) return n().readMarker(uri);
      return { exists: n().documents.has(uri), isDirectory: false };
    },
    writeAsStringAsync: async (uri, contents) => {
      n().calls.push('write marker');
      if (n().writeMarker) return n().writeMarker(uri, contents);
      n().documents.set(uri, contents);
      return undefined;
    },
  };
});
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
  const fakeSocket = { auth: undefined, io: { opts: {} }, on: () => {}, off: () => {}, connect: () => {}, disconnect: () => {} };
  return { __esModule: true, default: () => fakeSocket };
});

jest.setTimeout(30000); // every launch loads react-native and the app modules again

const TOKEN_KEY = 'devradar.session_token';
const MARKER_URI = 'file:///app/Documents/devradar.install-marker';
const OLD_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.cHJldmlvdXMtaW5zdGFsbA';
const NEW_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiIsImlhdCI6Mn0.bmV3LXNpZ24taW4';
const LAUNCH_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMDAwMDAxIn0.ZTJlLWxhdW5jaA';
const OLD_USER = { github_id: 42, github_username: 'previous-owner', name: null, avatar_url: null };
const NEW_USER = { github_id: 42, github_username: 'previous-owner', name: 'Signed in again', avatar_url: null };
const LAUNCH_USER = { github_id: 1000001, github_username: 'e2e-mobile-user', name: null, avatar_url: null };
const USERS = { [OLD_TOKEN]: OLD_USER, [NEW_TOKEN]: NEW_USER, [LAUNCH_TOKEN]: LAUNCH_USER };
const TOKENS = Object.keys(USERS);

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * Starts the app as a new process on `os` and mounts SessionProvider. Every request goes to a fake
 * backend that knows all three tokens, so a session that is wrongly restored would be signed in.
 * @param {'ios' | 'android'} os
 */
async function launch(os) {
  jest.resetModules();
  const RN = require('react-native');
  RN.Platform.OS = os;
  if (os === 'android') {
    RN.NativeModules.DevRadarE2ELaunchArgs = {
      takeSessionToken: async () => {
        native.calls.push('take launch token');
        const token = native.androidPendingToken;
        native.androidPendingToken = null;
        return token;
      },
    };
  } else {
    delete RN.NativeModules.DevRadarE2ELaunchArgs;
  }
  const React = require('react');
  const TestRenderer = require('react-test-renderer');
  const { act } = TestRenderer;
  const api = require(path.join(MOBILE_SRC, 'services/api')).default;
  const SessionContext = require(path.join(MOBILE_SRC, 'SessionContext'));
  const sessionStore = require(path.join(MOBILE_SRC, 'services/session'));
  const WebBrowser = require('expo-web-browser');
  const { AUTH_REDIRECT_URI } = require(path.join(MOBILE_SRC, 'config'));

  api.defaults.adapter = async (config) => {
    const auth = config.headers.Authorization;
    const sentToken = auth ? auth.replace(/^Bearer /, '') : null;
    const user = sentToken ? USERS[sentToken] : undefined;
    native.calls.push(`${config.method.toUpperCase()} ${config.url} as ${user ? user.name || user.github_username : 'nobody'}`);
    if (config.url === '/auth/token') return { status: 200, data: { token: NEW_TOKEN, user: NEW_USER }, headers: {}, config };
    if (!user) {
      const response = { status: 401, data: { error: 'Invalid session token', code: 'token_invalid', details: [] }, headers: {}, config };
      throw Object.assign(new Error('status 401'), { config, response });
    }
    return { status: 200, data: user, headers: {}, config, statusText: '200' };
  };

  let session;
  function Probe() {
    session = SessionContext.useSession();
    return null;
  }
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(SessionContext.SessionProvider, null, React.createElement(Probe)));
  });
  const settle = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  return {
    state: () => session.state,
    getToken: sessionStore.getToken,
    settle,
    retry: () => act(async () => session.retry()),
    signIn: () => act(async () => {
      WebBrowser.openAuthSessionAsync.mockResolvedValue({ type: 'success', url: `${AUTH_REDIRECT_URI}?code=c` });
      await session.signIn();
    }),
    unmount: () => act(async () => renderer.unmount()),
  };
}

/** Deleting and reinstalling the app: app data goes, the iOS Keychain stays. */
function reinstall() {
  native.documents.clear();
  native.persistentDomain = {};
}

const SIGNED_OUT = { status: 'signedOut', user: null, notice: null };
const originalFlag = process.env.EXPO_PUBLIC_E2E;
let logs;
let app;

/** Every console call so far, as text. */
function logged() {
  return logs.flatMap((spy) => spy.mock.calls).map((args) => args.map(String).join(' ')).join('\n');
}

beforeEach(() => {
  delete process.env.EXPO_PUBLIC_E2E;
  native.secureStore.clear();
  native.documents.clear();
  native.argumentDomain = {};
  native.persistentDomain = {};
  native.androidPendingToken = null;
  native.calls = [];
  native.readMarker = null;
  native.writeMarker = null;
  native.deleteSession = null;
  logs = ['log', 'info', 'warn', 'error', 'debug'].map((level) => jest.spyOn(console, level).mockImplementation(() => {}));
});
afterEach(async () => {
  if (app) await app.unmount();
  app = null;
  if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_E2E;
  else process.env.EXPO_PUBLIC_E2E = originalFlag;
  // No path logs a token or the stored value (AC-11).
  const text = logged();
  TOKENS.forEach((token) => {
    expect(text).not.toContain(token);
    token.split('.').forEach((segment) => expect(text).not.toContain(segment));
  });
  logs.forEach((spy) => spy.mockRestore());
});

describe.each(['ios', 'android'])('first launch after an install (%s, one code path: D3)', (os) => {
  it('a session kept from the previous install is removed: "Entrar com GitHub", no request with it (AC-1, AC-2, R7)', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN); // the Keychain outlived the uninstall
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT); // no "Sua sessão não é mais válida"
    expect(native.secureStore.has(TOKEN_KEY)).toBe(false);
    expect(native.documents.get(MARKER_URI)).toBe('1');
    expect(app.getToken()).toBeNull();
    expect(native.calls).toEqual(['read marker', 'delete session', 'write marker']); // the store is not read on a first launch (QA-R19-2)
  });

  it('later launches keep the session: nothing deleted (AC-3)', async () => {
    native.documents.set(MARKER_URI, '1');
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    app = await launch(os);
    expect(app.state()).toEqual({ status: 'signedIn', user: OLD_USER, notice: null });
    expect(native.calls).toEqual(['read marker', 'load session', 'GET /auth/me as previous-owner']);
  });

  it('once per install: after the first launch and a sign-in, "Tentar novamente" and a relaunch keep the new session (AC-4, R5)', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);
    await app.signIn();
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });

    native.calls = [];
    await app.retry();
    expect(app.state().status).toBe('signedIn');
    expect(native.calls).toEqual(['load session', 'GET /auth/me as Signed in again']);
    expect(native.secureStore.get(TOKEN_KEY)).toBe(NEW_TOKEN);
    await app.unmount();

    native.calls = [];
    app = await launch(os); // relaunch, same install
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });
    expect(native.calls).toEqual(['read marker', 'load session', 'GET /auth/me as Signed in again']);
  });

  it('a reinstall after signing in starts signed out again', async () => {
    native.documents.set(MARKER_URI, '1');
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    app = await launch(os);
    expect(app.state().status).toBe('signedIn');
    await app.unmount();

    reinstall();
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(native.secureStore.has(TOKEN_KEY)).toBe(false);
  });

  it('restore waits for a slow marker store: no request and no token before the check finishes (AC-5)', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    const read = deferred();
    native.readMarker = () => read.promise;
    app = await launch(os);
    await app.settle();
    expect(app.state().status).toBe('loading'); // the existing "restoring" state, nothing new
    expect(app.getToken()).toBeNull();
    expect(native.calls).toEqual(['read marker']);

    read.resolve({ exists: false, isDirectory: false });
    await app.settle();
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(native.calls).toEqual(['read marker', 'delete session', 'write marker']);
  });

  it('a slow marker store that says "installed before" then restores as usual', async () => {
    native.documents.set(MARKER_URI, '1');
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    const read = deferred();
    native.readMarker = () => read.promise;
    app = await launch(os);
    expect(native.calls).toEqual(['read marker']);
    read.resolve({ exists: true, isDirectory: false });
    await app.settle();
    expect(app.state().status).toBe('signedIn');
    expect(native.calls).toEqual(['read marker', 'load session', 'GET /auth/me as previous-owner']);
  });

  it('marker store throws on read: treated as absent, session wiped, signed out, one warning (AC-8)', async () => {
    native.documents.set(MARKER_URI, '1');
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    native.readMarker = async () => { throw new Error('I/O error'); };
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(native.secureStore.has(TOKEN_KEY)).toBe(false);
    expect(logs[2].mock.calls).toEqual([['Could not read the install marker, treating this as a new install:', 'I/O error']]);
  });

  it('marker store throws on write: signed out, no retry within the launch (AC-9)', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    native.writeMarker = async () => { throw new Error('disk full'); };
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);
    await app.retry();
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(native.calls).toEqual(['read marker', 'delete session', 'write marker']); // the store is never read, not on retry either
    expect(logs[2].mock.calls).toEqual([['Could not write the install marker:', 'disk full']]);
  });

  it('the delete is refused: the old session is not restored in this launch, no marker (AC-10, F3 option i)', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    native.deleteSession = async () => { throw new Error('interaction not allowed'); };
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(app.getToken()).toBeNull();
    await app.retry();
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(native.calls).toEqual(['read marker', 'delete session']); // never loaded, never sent
    expect(native.documents.has(MARKER_URI)).toBe(false);
    expect(logs[2].mock.calls).toEqual([['Could not remove the stored session:', 'interaction not allowed']]);

    // Without a sign-in, the next launch retries the wipe (it now works): signed out once more.
    await app.unmount();
    native.deleteSession = null;
    native.calls = [];
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(native.calls).toEqual(['read marker', 'delete session', 'write marker']);
    expect(native.secureStore.has(TOKEN_KEY)).toBe(false);
  });

  it('the delete is refused, then the user signs in: the marker is written, the relaunch keeps the new session (QA-R19-1, AC-4)', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    native.deleteSession = async () => { throw new Error('interaction not allowed'); };
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);

    native.calls = [];
    await app.signIn(); // saveToken overwrites the old item: no old token is left
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });
    expect(native.calls).toEqual(['POST /auth/token as nobody', 'save session', 'write marker']);
    expect(native.documents.get(MARKER_URI)).toBe('1');
    await app.unmount();

    native.calls = [];
    app = await launch(os);
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });
    expect(native.calls).toEqual(['read marker', 'load session', 'GET /auth/me as Signed in again']);
  });

  it('the marker write fails, then the user signs in: one more write attempt, no loop (AC-9, QA-R19-1)', async () => {
    native.writeMarker = async () => { throw new Error('disk full'); };
    app = await launch(os);
    native.calls = [];
    await app.signIn();
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });
    expect(native.calls).toEqual(['POST /auth/token as nobody', 'save session', 'write marker']);
    await app.retry();
    expect(native.calls.filter((call) => call === 'write marker')).toHaveLength(1);
    expect(logs[2].mock.calls).toEqual([
      ['Could not write the install marker:', 'disk full'],
      ['Could not write the install marker:', 'disk full'],
    ]);
  });

  it('a normal first launch and sign-in write the marker once (the sign-in adds no write)', async () => {
    app = await launch(os);
    native.calls = [];
    await app.signIn();
    expect(native.calls).toEqual(['POST /auth/token as nobody', 'save session']);
  });

  it('a delete that resolves without deleting (iOS SecItemDelete ignored) does not bring the old session back (QA-R19-2)', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    native.deleteSession = async () => undefined; // the item stays
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);
    await app.retry();
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(native.calls).toEqual(['read marker', 'delete session', 'write marker']);
  });
});

// E2E test builds (EXPO_PUBLIC_E2E=1, __DEV__): the first-launch check runs before the launch token
// is taken, so a fresh install with a token starts signed in as that token's user, and one without
// starts signed out whatever the Keychain held. No Keychain reset is needed in the harness (US-3).
describe('E2E build, fresh install', () => {
  beforeEach(() => {
    process.env.EXPO_PUBLIC_E2E = '1';
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN); // a session from a previous run's install
  });

  it('Android: with e2eSessionToken, the wipe comes first, then the launch token is saved and used (AC-6, R6)', async () => {
    native.androidPendingToken = LAUNCH_TOKEN;
    app = await launch('android');
    expect(app.state()).toEqual({ status: 'signedIn', user: LAUNCH_USER, notice: null });
    expect(native.calls).toEqual([
      'read marker', 'delete session', 'write marker',
      'take launch token', 'save session',
      'load session', 'GET /auth/me as e2e-mobile-user',
    ]);
    expect(native.secureStore.get(TOKEN_KEY)).toBe(LAUNCH_TOKEN);
  });

  it('iOS: with e2eSessionToken, the wipe comes first, then the launch token is saved and used (AC-6)', async () => {
    native.argumentDomain = { e2eSessionToken: LAUNCH_TOKEN };
    app = await launch('ios');
    expect(app.state()).toEqual({ status: 'signedIn', user: LAUNCH_USER, notice: null });
    expect(native.calls).toEqual([
      'read marker', 'delete session', 'write marker',
      'save session',
      'load session', 'GET /auth/me as e2e-mobile-user',
    ]);
  });

  it('a refused wipe, then the launch token is saved: the marker is written, a relaunch without it stays signed in (QA-R19-1)', async () => {
    native.androidPendingToken = LAUNCH_TOKEN;
    native.deleteSession = async () => { throw new Error('interaction not allowed'); };
    app = await launch('android');
    expect(app.state()).toEqual({ status: 'signedIn', user: LAUNCH_USER, notice: null });
    expect(native.calls).toEqual([
      'read marker', 'delete session',
      'take launch token', 'save session', 'write marker',
      'load session', 'GET /auth/me as e2e-mobile-user',
    ]);
    await app.unmount();

    native.deleteSession = null;
    native.calls = [];
    app = await launch('android');
    expect(app.state()).toEqual({ status: 'signedIn', user: LAUNCH_USER, notice: null });
    expect(native.calls).toEqual(['read marker', 'take launch token', 'load session', 'GET /auth/me as e2e-mobile-user']);
  });

  it.each(['ios', 'android'])('%s: without a launch argument, "Entrar com GitHub" even though the Keychain held a session (AC-7)', async (os) => {
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT);
    expect(native.secureStore.has(TOKEN_KEY)).toBe(false);
    expect(native.calls.filter((call) => call.startsWith('GET'))).toEqual([]);
  });
});
