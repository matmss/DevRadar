// QA, mobile E2E sign-in review (branch test/mobile-e2e-sign-in), QA-E2E-3: a JS reload in the same
// process must not take the launch token again.
//
// On iOS the launch argument `-e2eSessionToken <token>` sits in NSUserDefaults' argument domain for
// the whole life of the process; react-native's Settings reads it from a snapshot of
// `dictionaryRepresentation` taken when the JS loads. The "taken once" guard
// (SessionProvider's launchTokenChecked ref) lives in JS, so it is gone after a JS reload in the same
// process (Detox device.reloadReactNative(), the dev menu's Reload, a red-box reload): the new JS reads
// the same argument again and signs a user who had tapped "Sair" back in. On Android the native module
// hands the token over once per capture (E2ELaunchArgs.take), so a reload stays signed out (control).
//
// A real reload is modelled: every "JS context" re-requires all JS modules (jest.resetModules), while
// the native state (secure store, NSUserDefaults, the Android module's pending token) survives it, as
// on a device.
const path = require('path');

const MOBILE_SRC = path.resolve(__dirname, '../../../dev/mobile/src');

// Native state, kept across JS contexts (a reload does not touch it).
const nativeState = {
  secureStore: new Map(),
  // NSUserDefaults: the argument domain (launch arguments, read-only, process lifetime) shadows the
  // persistent domain (Settings.set).
  argumentDomain: {},
  persistentDomain: {},
  androidPendingToken: null,
  // The app's document directory (expo-file-system), where the install marker lives (spec 11).
  documents: new Map(),
};
globalThis.__qaE2ENative = nativeState;

const DOCUMENT_DIR = 'file:///app/Documents/';
const INSTALL_MARKER_URI = `${DOCUMENT_DIR}devradar.install-marker`;

jest.mock('react-native/Libraries/Settings/NativeSettingsManager', () => ({
  __esModule: true,
  default: {
    getConstants: () => ({
      settings: { ...globalThis.__qaE2ENative.persistentDomain, ...globalThis.__qaE2ENative.argumentDomain },
    }),
    setValues: (values) => Object.assign(globalThis.__qaE2ENative.persistentDomain, values),
    deleteValues: (keys) => keys.forEach((key) => delete globalThis.__qaE2ENative.persistentDomain[key]),
  },
}));
jest.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  getItemAsync: async (key) => (globalThis.__qaE2ENative.secureStore.has(key) ? globalThis.__qaE2ENative.secureStore.get(key) : null),
  setItemAsync: async (key, value) => { globalThis.__qaE2ENative.secureStore.set(key, value); },
  deleteItemAsync: async (key) => { globalThis.__qaE2ENative.secureStore.delete(key); },
}));
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/Documents/',
  getInfoAsync: async (uri) => ({ exists: globalThis.__qaE2ENative.documents.has(uri), isDirectory: false }),
  writeAsStringAsync: async (uri, contents) => { globalThis.__qaE2ENative.documents.set(uri, contents); },
}));
jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { BASE64: 'base64' },
  getRandomBytes: (count) => new Uint8Array(count),
  // A real SHA-256, so distinct tokens get distinct digests (DEV's iOS take-once marker).
  digestStringAsync: async (algorithm, data, options) =>
    require('crypto').createHash('sha256').update(data, 'utf8').digest(options && options.encoding === 'base64' ? 'base64' : 'hex'),
}));
jest.mock('socket.io-client', () => {
  const fakeSocket = { auth: undefined, io: { opts: {} }, on: () => {}, off: () => {}, connect: () => {}, disconnect: () => {} };
  return { __esModule: true, default: () => fakeSocket };
});

jest.setTimeout(30000); // every JS context loads react-native and the app modules again

const TOKEN_KEY = 'devradar.session_token';
const LAUNCH_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMDAwMDAxIn0.cWEtZTJlLWxhdW5jaA';
// The next run's token for the same user (Detox mints one per launch).
const NEXT_LAUNCH_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMDAwMDAxIiwiaWF0IjoyfQ.cWEtbmV4dC1sYXVuY2g';
const LAUNCH_USER = { github_id: 1000001, github_username: 'e2e-mobile-user', name: null, avatar_url: null };

/**
 * Loads the app's JS from scratch (a cold start or a reload) on `os` and mounts SessionProvider.
 * @returns {Promise<{ session: () => object, unmount: () => Promise<void> }>}
 */
async function startJsContext(os) {
  // A fresh module registry, not jest.isolateModules: react-native's index resolves Platform,
  // Settings and NativeModules lazily (getters), i.e. after an isolateModules callback has returned,
  // in the outer registry.
  jest.resetModules();
  const RN = require('react-native');
  RN.Platform.OS = os;
  if (os === 'android') {
    // The in-app module, registered in an E2E APK: take() hands the captured token over once.
    RN.NativeModules.DevRadarE2ELaunchArgs = {
      takeSessionToken: async () => {
        const token = globalThis.__qaE2ENative.androidPendingToken;
        globalThis.__qaE2ENative.androidPendingToken = null;
        return token;
      },
    };
  } else {
    delete RN.NativeModules.DevRadarE2ELaunchArgs;
  }
  const React = require('react');
  const TestRenderer = require('react-test-renderer');
  const api = require(path.join(MOBILE_SRC, 'services/api')).default;
  const SessionContext = require(path.join(MOBILE_SRC, 'SessionContext'));
  const { act } = TestRenderer;

  api.defaults.adapter = async (config) => {
    if (`${config.method.toUpperCase()} ${config.url}` !== 'GET /auth/me') throw new Error(`unexpected ${config.url}`);
    if (![`Bearer ${LAUNCH_TOKEN}`, `Bearer ${NEXT_LAUNCH_TOKEN}`].includes(config.headers.Authorization)) {
      const response = { status: 401, data: { error: 'Invalid session token', code: 'token_invalid', details: [] }, headers: {}, config };
      throw Object.assign(new Error('status 401'), { config, response });
    }
    return { status: 200, data: LAUNCH_USER, headers: {}, config, statusText: '200' };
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
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    session: () => session,
    signOut: () => act(async () => session.signOut()),
    unmount: () => act(async () => renderer.unmount()),
  };
}

const originalFlag = process.env.EXPO_PUBLIC_E2E;
let warn;

beforeEach(() => {
  process.env.EXPO_PUBLIC_E2E = '1'; // an E2E build
  nativeState.secureStore.clear();
  nativeState.argumentDomain = {};
  nativeState.persistentDomain = {};
  nativeState.androidPendingToken = null;
  // The app has launched on this install before (the first-launch check keeps a stored session).
  nativeState.documents.clear();
  nativeState.documents.set(INSTALL_MARKER_URI, '1');
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_E2E;
  else process.env.EXPO_PUBLIC_E2E = originalFlag;
  warn.mockRestore();
});

describe('QA-E2E-3: a JS reload in the same process does not take the launch token again', () => {
  it('iOS: signed in from the launch argument, "Sair", then a JS reload: stays signed out', async () => {
    nativeState.argumentDomain = { e2eSessionToken: LAUNCH_TOKEN }; // xcrun simctl launch ... -e2eSessionToken <token>

    const first = await startJsContext('ios');
    expect(first.session().state.status).toBe('signedIn');
    await first.signOut();
    expect(first.session().state.status).toBe('signedOut');
    expect(nativeState.secureStore.has(TOKEN_KEY)).toBe(false);
    await first.unmount();

    // Same process, so the argument domain still holds the token.
    const reloaded = await startJsContext('ios');
    expect(reloaded.session().state.status).toBe('signedOut');
    expect(nativeState.secureStore.has(TOKEN_KEY)).toBe(false);
    await reloaded.unmount();
  });

  it('Android (control): the same sequence stays signed out', async () => {
    nativeState.androidPendingToken = LAUNCH_TOKEN; // MainActivity.onCreate -> E2ELaunchArgs.capture

    const first = await startJsContext('android');
    expect(first.session().state.status).toBe('signedIn');
    await first.signOut();
    await first.unmount();

    const reloaded = await startJsContext('android');
    expect(reloaded.session().state.status).toBe('signedOut');
    expect(nativeState.secureStore.has(TOKEN_KEY)).toBe(false);
    await reloaded.unmount();
  });
});

// Re-check of DEV's QA-E2E-3 fix (a SHA-256 digest of the taken token kept in the app's defaults,
// `e2eSessionTokenTaken`): the marker must never hold the token, and must not block the next run.
describe('QA-E2E-3 re-check: the iOS take-once marker', () => {
  it('stores a digest, never the token, in the persistent defaults', async () => {
    nativeState.argumentDomain = { e2eSessionToken: LAUNCH_TOKEN };
    const app = await startJsContext('ios');
    expect(app.session().state.status).toBe('signedIn');
    await app.unmount();

    const persisted = JSON.stringify(nativeState.persistentDomain);
    expect(persisted).not.toContain(LAUNCH_TOKEN);
    LAUNCH_TOKEN.split('.').forEach((segment) => expect(persisted).not.toContain(segment));
  });

  it('a new process launched with a newly minted token is signed in with it (the old marker does not block it)', async () => {
    nativeState.argumentDomain = { e2eSessionToken: LAUNCH_TOKEN };
    const first = await startJsContext('ios');
    expect(first.session().state.status).toBe('signedIn');
    await first.signOut();
    await first.unmount();

    // New process: a new argument domain; the persistent domain (the marker) survives.
    nativeState.argumentDomain = { e2eSessionToken: NEXT_LAUNCH_TOKEN };
    const next = await startJsContext('ios');
    expect(next.session().state.status).toBe('signedIn');
    expect(nativeState.secureStore.get(TOKEN_KEY)).toBe(NEXT_LAUNCH_TOKEN);
    await next.unmount();
  });

  it('a non-E2E build never writes the marker or clears a stored session', async () => {
    process.env.EXPO_PUBLIC_E2E = '';
    nativeState.argumentDomain = { e2eSessionToken: 'not-a-token' };
    nativeState.secureStore.set(TOKEN_KEY, LAUNCH_TOKEN);
    const app = await startJsContext('ios');
    expect(app.session().state.status).toBe('signedIn');
    expect(nativeState.persistentDomain).toEqual({});
    expect(nativeState.secureStore.get(TOKEN_KEY)).toBe(LAUNCH_TOKEN);
    await app.unmount();
  });
});
