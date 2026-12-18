// QA review of the BUG-019 fix (spec 11, branch fix/bug-019-reinstall-sign-out): the first launch
// after an install signs out.
//
// Each launch is a new process (jest.resetModules) over native state that survives it: the secure
// store (iOS Keychain), the document directory and NSUserDefaults. "Reinstall" empties the document
// directory and the defaults and keeps the secure store, as on iOS.
//
// The native calls are modelled as on a device: expo-modules-core runs every module's async
// functions, expo-secure-store's and expo-file-system's alike, on ONE serial queue
// ("expo.modules.AsyncFunctionQueue", a serial DispatchQueue on iOS, a HandlerThread on Android).
// So a call that is slow holds back the ones queued after it, and they run in call order.
//
// QA-R19-1: the marker is skipped when the first-launch delete is refused or answers after
//   STEP_TIMEOUT_MS (F3 option i). The user then signs in in the same launch; saveToken overwrote
//   the stored item with this install's own session, but the marker is still missing, so the next
//   launch "retries the wipe" and deletes that new session: signed out on a plain relaunch (AC-4).
// QA-R19-2: on iOS, expo-secure-store's deleteValueWithKeyAsync ignores SecItemDelete's status
//   (node_modules/expo-secure-store/ios/SecureStoreModule.swift), so a delete that did not remove
//   the item still resolves. The check then writes the marker and loadToken reads the previous
//   install's token back: GET /auth/me is sent with it and the app is signed in as before (AC-1).
//   On a first launch the store cannot hold a session of this install until saveToken, so it
//   should not be read at all before then.
const path = require('path');

const MOBILE_SRC = path.resolve(__dirname, '../../../dev/mobile/src');

const native = {
  secureStore: new Map(),
  documents: new Map(),
  persistentDomain: {},
  calls: [],
  queue: Promise.resolve(),
  // Per-test behaviour of the native delete: null = deletes the item.
  deleteSession: null,
};
globalThis.__qaR19Native = native;

jest.mock('react-native/Libraries/Settings/NativeSettingsManager', () => ({
  __esModule: true,
  default: {
    getConstants: () => ({ settings: { ...globalThis.__qaR19Native.persistentDomain } }),
    setValues: (values) => Object.assign(globalThis.__qaR19Native.persistentDomain, values),
    deleteValues: (keys) => keys.forEach((key) => delete globalThis.__qaR19Native.persistentDomain[key]),
  },
}));

// One serial queue for every native async function, in call order (expo-modules-core).
// (On the shared object: jest.mock factories may not reference module-scope functions.)
native.onQueue = (label, work) => {
  const n = globalThis.__qaR19Native;
  const run = n.queue.then(async () => {
    n.calls.push(label);
    return work();
  });
  n.queue = run.then(() => undefined, () => undefined);
  return run;
};

jest.mock('expo-secure-store', () => {
  const n = () => globalThis.__qaR19Native;
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
    getItemAsync: (key) => n().onQueue('load session', async () => (n().secureStore.has(key) ? n().secureStore.get(key) : null)),
    setItemAsync: (key, value) => n().onQueue('save session', async () => { n().secureStore.set(key, value); }),
    deleteItemAsync: (key) => n().onQueue('delete session', async () => {
      if (n().deleteSession) return n().deleteSession(key);
      n().secureStore.delete(key);
      return undefined;
    }),
  };
});
jest.mock('expo-file-system/legacy', () => {
  const n = () => globalThis.__qaR19Native;
  return {
    documentDirectory: 'file:///app/Documents/',
    getInfoAsync: (uri) => n().onQueue('read marker', async () => ({ exists: n().documents.has(uri), isDirectory: false })),
    writeAsStringAsync: (uri, contents) => n().onQueue('write marker', async () => { n().documents.set(uri, contents); }),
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
const OLD_USER = { github_id: 42, github_username: 'previous-owner', name: null, avatar_url: null };
const NEW_USER = { github_id: 42, github_username: 'previous-owner', name: 'Signed in again', avatar_url: null };
const USERS = { [OLD_TOKEN]: OLD_USER, [NEW_TOKEN]: NEW_USER };
const SIGNED_OUT = { status: 'signedOut', user: null, notice: null };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the app as a new process on `os` and mounts SessionProvider over a fake backend. */
async function launch(os) {
  jest.resetModules();
  native.queue = Promise.resolve(); // a new process, a new native queue
  const RN = require('react-native');
  RN.Platform.OS = os;
  delete RN.NativeModules.DevRadarE2ELaunchArgs;
  const React = require('react');
  const TestRenderer = require('react-test-renderer');
  const { act } = TestRenderer;
  const api = require(path.join(MOBILE_SRC, 'services/api')).default;
  const SessionContext = require(path.join(MOBILE_SRC, 'SessionContext'));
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
  const settle = (ms = 0) => act(async () => { await wait(ms); });
  await settle();
  return {
    state: () => session.state,
    settle,
    signIn: () => act(async () => {
      WebBrowser.openAuthSessionAsync.mockResolvedValue({ type: 'success', url: `${AUTH_REDIRECT_URI}?code=c` });
      await session.signIn();
    }),
    unmount: () => act(async () => renderer.unmount()),
  };
}

let app;
let warn;

beforeEach(() => {
  delete process.env.EXPO_PUBLIC_E2E;
  native.secureStore.clear();
  native.documents.clear();
  native.persistentDomain = {};
  native.calls = [];
  native.deleteSession = null;
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  if (app) await app.unmount();
  app = null;
  warn.mockRestore();
});

describe.each(['ios', 'android'])('@regression @P2 QA-R19-1 (%s): a session signed in after a refused first-launch wipe survives the relaunch (AC-4)', (os) => {
  it('delete refused on the first launch, sign-in, relaunch: still signed in, the new session is not wiped', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN); // the Keychain kept the previous install's session
    native.deleteSession = async () => { throw new Error('transient storage error'); };
    app = await launch(os);
    expect(app.state()).toEqual(SIGNED_OUT); // F3: the old token is not restored
    native.deleteSession = null; // the store works again

    await app.signIn(); // saveToken overwrites the stored item with this install's session
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });
    expect(native.secureStore.get(TOKEN_KEY)).toBe(NEW_TOKEN);
    await app.unmount();

    native.calls = [];
    app = await launch(os); // a plain relaunch of the same install
    expect(native.secureStore.get(TOKEN_KEY)).toBe(NEW_TOKEN);
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });
  });

  it('delete answering after STEP_TIMEOUT_MS (it did delete), sign-in, relaunch: still signed in', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    // A slow store: the delete works, but its answer comes after the check gave up on it (3 s).
    native.deleteSession = async (key) => {
      await wait(3300);
      native.secureStore.delete(key);
    };
    app = await launch(os);
    await app.settle(3100); // the check gives up on the delete: signed out
    expect(app.state()).toEqual(SIGNED_OUT);
    native.deleteSession = null;

    await app.signIn(); // its save is queued behind the slow delete, so it runs after it
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });
    await app.settle(300);
    expect(native.secureStore.get(TOKEN_KEY)).toBe(NEW_TOKEN);
    await app.unmount();

    native.calls = [];
    app = await launch(os);
    expect(native.secureStore.get(TOKEN_KEY)).toBe(NEW_TOKEN);
    expect(app.state()).toEqual({ status: 'signedIn', user: NEW_USER, notice: null });
  });
});

describe('@regression @P3 QA-R19-2 (ios): a delete that resolves without deleting must not bring the old session back (AC-1)', () => {
  it('first launch after a reinstall, SecItemDelete fails silently: "Entrar com GitHub", no GET /auth/me with the old token', async () => {
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    // expo-secure-store iOS: deleteValueWithKeyAsync calls SecItemDelete three times and ignores
    // every status, so a failed delete still resolves; the item stays.
    native.deleteSession = async () => undefined;
    app = await launch('ios');
    expect(native.calls.filter((call) => call.startsWith('GET'))).toEqual([]);
    expect(app.state()).toEqual(SIGNED_OUT);
  });

  it('control: the same device, second launch of the install (marker present) restores the stored session', async () => {
    native.documents.set(MARKER_URI, '1');
    native.secureStore.set(TOKEN_KEY, OLD_TOKEN);
    app = await launch('ios');
    expect(app.state()).toEqual({ status: 'signedIn', user: OLD_USER, notice: null });
  });
});
