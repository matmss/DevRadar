// E2E test builds only (qa/mobile-tests): lets a Detox or Maestro run start the app already signed
// in, with a real session token for a test backend passed as the launch argument
// "e2eSessionToken". SessionProvider stores it through services/session.js (saveToken) before it
// restores the session, so the rest of the app runs unchanged. It is taken after the first-launch
// check (services/installCheck.js), so on a fresh install the previous install's session is wiped
// first and the launch token is then saved and adopted.
//
// Two gates, both needed (QA-E2E-1):
//  - EXPO_PUBLIC_E2E=1 when the bundle was made. babel-preset-expo inlines EXPO_PUBLIC_* variables,
//    so in a bundle made without it the check is `undefined !== '1'` and nothing is read.
//  - __DEV__: the E2E harness runs debug builds only, and a release (production) bundle has __DEV__
//    false. A stray EXPO_PUBLIC_E2E=1 in the shell of a release build (or a stale release bundle,
//    which Gradle does not rebuild when an environment variable changes) cannot turn this on.
// The Android APK has a third, native gate (BuildConfig.E2E_LAUNCH_ARGS, pinned false in release).
// The token is never logged.
//
// Where the argument comes from:
//  - Android: MainActivity keeps it from Maestro's string intent extra or Detox's "launchArgs"
//    bundle on a fresh launch only, and the in-app module DevRadarE2ELaunchArgs hands it over once
//    per process (android/app/.../E2ELaunchArgs.kt). Not a root component prop: React Native logs
//    those in debug builds.
//  - iOS: Detox `launchArgs` and Maestro `arguments` arrive as process arguments
//    `-e2eSessionToken <token>`, which iOS keeps in NSUserDefaults' argument domain for the whole
//    process, read by react-native's Settings. A JS reload would read it again (QA-E2E-3), so a
//    taken token is remembered as a SHA-256 digest in the app's own defaults
//    (`e2eSessionTokenTaken`, never the token): the same token is never taken twice on this install.
//    Detox mints a token per launch, and Maestro flows launch with clearState, which wipes it.
import * as Crypto from 'expo-crypto';
import { NativeModules, Platform, Settings } from 'react-native';

export const E2E_TOKEN_ARG = 'e2eSessionToken';
const TAKEN_KEY = 'e2eSessionTokenTaken';

// A compact JWS (header.payload.signature, base64url) under expo-secure-store's 2048-byte limit.
// Anything else is not stored.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 2048;

/** @typedef {{ present: false } | { present: true, token: string | null }} LaunchTokenResult */

const NONE = Object.freeze({ present: false });
const INVALID = Object.freeze({ present: true, token: null });

function isE2EBuild() {
  // eslint-disable-next-line no-undef
  return typeof __DEV__ !== 'undefined' && __DEV__ === true && process.env.EXPO_PUBLIC_E2E === '1';
}

function hasTokenShape(value) {
  return typeof value === 'string' && value.length <= MAX_TOKEN_LENGTH && TOKEN_SHAPE.test(value);
}

/** @returns {Promise<LaunchTokenResult>} */
async function takeAndroid() {
  const launchArgs = NativeModules.DevRadarE2ELaunchArgs;
  if (!launchArgs || typeof launchArgs.takeSessionToken !== 'function') return NONE;
  let value;
  try {
    value = await launchArgs.takeSessionToken();
  } catch (err) {
    return NONE;
  }
  if (value === null || value === undefined) return NONE;
  return hasTokenShape(value) ? { present: true, token: value } : INVALID;
}

/** @returns {Promise<LaunchTokenResult>} */
async function takeIos() {
  const value = Settings.get(E2E_TOKEN_ARG);
  if (value === null || value === undefined) return NONE;
  if (typeof value !== 'string' || value.length > MAX_TOKEN_LENGTH) return INVALID;
  let digest;
  try {
    digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value, {
      encoding: Crypto.CryptoEncoding.BASE64,
    });
  } catch (err) {
    // Without the digest it could not be taken only once: not adopted.
    return INVALID;
  }
  if (Settings.get(TAKEN_KEY) === digest) return NONE; // taken before, e.g. by the JS before a reload
  Settings.set({ [TAKEN_KEY]: digest });
  return hasTokenShape(value) ? { present: true, token: value } : INVALID;
}

/**
 * Takes the launch argument, once. `present: false` when none was passed, it was taken already, or
 * this is not an E2E build (then nothing is read at all); `present: true` with `token: null` when
 * something was passed that is not a session token.
 * @returns {Promise<LaunchTokenResult>}
 */
export async function takeE2ELaunchToken() {
  if (!isE2EBuild()) return NONE;
  return Platform.OS === 'ios' ? takeIos() : takeAndroid();
}

/**
 * The session token an E2E run passed at launch, or null (always null unless this is a debug bundle
 * built with EXPO_PUBLIC_E2E=1). Takes it: see takeE2ELaunchToken.
 * @returns {Promise<string | null>}
 */
export async function readE2ELaunchToken() {
  const result = await takeE2ELaunchToken();
  return result.present ? result.token : null;
}
