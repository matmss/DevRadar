// QA, mobile E2E sign-in review (branch test/mobile-e2e-sign-in): the session token an E2E build
// takes from its launch argument "e2eSessionToken" (src/services/e2eLaunchSession.js, adopted by
// SessionProvider before its first restore).
//
// QA-E2E-1 (JS side): the only JS gate is `process.env.EXPO_PUBLIC_E2E === '1'`, which Expo inlines
//   from whatever environment the bundler ran in. A release (production, __DEV__ false) bundle made
//   in a shell where the variable is still set (an `export` left over from an E2E build) reads launch
//   arguments like an E2E build; on iOS nothing else stands in the way (no native gate there).
//   (Android side, a static check: e2eLaunchBuildReview.test.js.)
// QA-E2E-4: a launch token that is not adopted (malformed, or refused by secure storage) silently
//   falls back to the session stored by an earlier launch, i.e. the run goes on as ANOTHER user,
//   while the acceptance criterion is "an invalid/refused token ends at the sign-in screen".
//
// Real SessionProvider, session, api and e2eLaunchSession modules; secure store, HTTP adapter,
// socket.io-client and the native launch-argument sources mocked, like dev/tests/mobile.
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { NativeModules, Platform, Settings } from 'react-native';

// react-native's iOS Settings needs its native module, which Jest has not.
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
jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  CryptoEncoding: { BASE64: 'base64' },
  getRandomBytes: (count) => new Uint8Array(count),
  digestStringAsync: async () => 'AAAA',
}));
jest.mock('socket.io-client', () => {
  const fakeSocket = {
    auth: undefined,
    io: { opts: {} },
    on: () => {},
    off: () => {},
    connect: jest.fn(),
    disconnect: jest.fn(),
  };
  const factory = () => fakeSocket;
  return { __esModule: true, default: factory };
});

const SecureStore = require('expo-secure-store');
const { default: api } = require('../../../dev/mobile/src/services/api');
const { SessionProvider, useSession } = require('../../../dev/mobile/src/SessionContext');
const { readE2ELaunchToken } = require('../../../dev/mobile/src/services/e2eLaunchSession');

jest.setTimeout(20000); // the first render loads react-native and the app modules

const TOKEN_KEY = 'devradar.session_token';
// Compact JWS shapes (the backend's tokens are HS256 JWTs).
const LAUNCH_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMDAwMDAxIn0.cWEtZTJlLWxhdW5jaA';
const STORED_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIyMDAwMDAyIn0.cWEtc3RvcmVk';
const LAUNCH_USER = { github_id: 1000001, github_username: 'e2e-mobile-user', name: null, avatar_url: null };
// (QA-E2E-3, a JS reload re-taking the iOS launch argument: e2eLaunchReload.test.js.)
const STORED_USER = { github_id: 2000002, github_username: 'previous-user', name: null, avatar_url: null };

/** Fake backend: GET /auth/me answers the user of the bearer token, 401 for anything else. */
function installBackend() {
  api.defaults.adapter = async (config) => {
    const key = `${config.method.toUpperCase()} ${config.url}`;
    if (key !== 'GET /auth/me') throw Object.assign(new Error(`unexpected ${key}`), { config });
    const auth = config.headers.Authorization;
    const user = auth === `Bearer ${LAUNCH_TOKEN}` ? LAUNCH_USER : auth === `Bearer ${STORED_TOKEN}` ? STORED_USER : null;
    if (!user) {
      const response = { status: 401, data: { error: 'Invalid session token', code: 'token_invalid', details: [] }, headers: {}, config };
      throw Object.assign(new Error('status 401'), { config, response });
    }
    return { status: 200, data: user, headers: {}, config, statusText: '200' };
  };
}

let session;
function Probe() {
  session = useSession();
  return null;
}

/** Mounts a SessionProvider, as a cold start or a JS reload does, and lets its restore finish. */
async function mountApp() {
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(<SessionProvider><Probe /></SessionProvider>);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return renderer;
}

const originalFlag = process.env.EXPO_PUBLIC_E2E;
const originalOS = Platform.OS;
const originalDev = global.__DEV__;
let renderer;
let settingsGet;
let warn;

beforeEach(() => {
  SecureStore.__store.clear();
  jest.clearAllMocks();
  installBackend();
  process.env.EXPO_PUBLIC_E2E = '1';
  delete NativeModules.DevRadarE2ELaunchArgs;
  settingsGet = jest.spyOn(Settings, 'get').mockReturnValue(null);
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  renderer = null;
  if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_E2E;
  else process.env.EXPO_PUBLIC_E2E = originalFlag;
  Platform.OS = originalOS;
  global.__DEV__ = originalDev;
  delete NativeModules.DevRadarE2ELaunchArgs;
  settingsGet.mockRestore();
  warn.mockRestore();
});

/** The Android in-app module (E2ELaunchArgs.kt): hands the captured token over once per process. */
function androidLaunchArgs(token) {
  let pending = token;
  NativeModules.DevRadarE2ELaunchArgs = {
    takeSessionToken: jest.fn(async () => {
      const value = pending;
      pending = null;
      return value;
    }),
  };
}

describe('QA-E2E-1: a release (production) bundle never reads launch arguments', () => {
  // babel-preset-expo inlines EXPO_PUBLIC_* from the bundler's environment, and Gradle's
  // createBundleReleaseJsAndAssets does not even list that variable as an input (an earlier E2E
  // release bundle stays UP-TO-DATE). __DEV__ is false in every production bundle and true in the
  // debug builds the E2E harness uses, so it is a gate a stray variable cannot flip.
  it.each([['android'], ['ios']])('ignores the launch token on %s when __DEV__ is false, even with a stray EXPO_PUBLIC_E2E=1', async (os) => {
    Platform.OS = os;
    global.__DEV__ = false;
    androidLaunchArgs(LAUNCH_TOKEN);
    settingsGet.mockReturnValue(LAUNCH_TOKEN);

    await expect(readE2ELaunchToken()).resolves.toBeNull();
    expect(NativeModules.DevRadarE2ELaunchArgs.takeSessionToken).not.toHaveBeenCalled();
    expect(settingsGet).not.toHaveBeenCalled();
  });
});

describe('QA-E2E-4: a launch token that is not adopted never leaves the run signed in as the previously stored user', () => {
  beforeEach(() => {
    Platform.OS = 'android';
    // An earlier scenario's session (Detox launchSignedIn does not clear the app's data).
    SecureStore.__store.set(TOKEN_KEY, STORED_TOKEN);
  });

  it('secure storage refuses the launch token: the app does not go on as the stored user', async () => {
    androidLaunchArgs(LAUNCH_TOKEN);
    SecureStore.setItemAsync.mockImplementationOnce(async () => { throw new Error('Keystore unavailable'); });

    renderer = await mountApp();

    // DEV's own test is named "starts signed out when secure storage refuses the token"; that only
    // holds with an empty store. Here the run silently continues as previous-user.
    expect(session.state).not.toEqual(expect.objectContaining({ status: 'signedIn', user: STORED_USER }));
    expect(session.state.status).toBe('signedOut');
  });

  it('a malformed launch token (e.g. truncated by a shell): the app does not go on as the stored user', async () => {
    androidLaunchArgs(LAUNCH_TOKEN.slice(0, 40)); // two segments only: not a token shape

    renderer = await mountApp();

    expect(session.state).not.toEqual(expect.objectContaining({ status: 'signedIn', user: STORED_USER }));
    expect(session.state.status).toBe('signedOut');
  });
});
