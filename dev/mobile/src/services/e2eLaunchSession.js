// E2E test builds only (qa/mobile-tests): lets a Detox or Maestro run start the app already signed
// in, with a real session token for a test backend passed as the launch argument
// "e2eSessionToken". SessionProvider stores it through services/session.js (saveToken) before it
// restores the session, so the rest of the app runs unchanged.
//
// Only a bundle built with EXPO_PUBLIC_E2E=1 reads it. babel-preset-expo inlines EXPO_PUBLIC_*
// variables into production bundles, so in every other build (release builds included) the first
// line below is `if (undefined !== '1') return null` and the minifier drops the rest: no launch
// argument is ever read. The token is never logged.
//
// Where the argument comes from:
//  - Android: MainActivity hands it to the root component (App) as an initial prop, from Maestro's
//    string intent extra or Detox's "launchArgs" bundle, and only in an APK built with
//    EXPO_PUBLIC_E2E=1 (android/app/.../E2ELaunchArgs.kt, BuildConfig.E2E_LAUNCH_ARGS).
//  - iOS: Detox `launchArgs` and Maestro `arguments` arrive as process arguments
//    `-e2eSessionToken <token>`, which iOS puts in NSUserDefaults' argument domain, read by
//    react-native's Settings (iOS only, no extra native module).
import { Platform, Settings } from 'react-native';

export const E2E_TOKEN_ARG = 'e2eSessionToken';

// A compact JWS (header.payload.signature, base64url) under expo-secure-store's 2048-byte limit.
// Anything else is ignored rather than stored.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 2048;

/**
 * The session token an E2E run passed at launch, or null (always null unless the bundle was built
 * with EXPO_PUBLIC_E2E=1).
 * @param {Record<string, unknown> | null | undefined} launchProps - the root component's props
 * @returns {string | null}
 */
export function readE2ELaunchToken(launchProps) {
  if (process.env.EXPO_PUBLIC_E2E !== '1') return null;
  const value = Platform.OS === 'ios'
    ? Settings.get(E2E_TOKEN_ARG)
    : launchProps && launchProps[E2E_TOKEN_ARG];
  if (typeof value !== 'string' || value.length > MAX_TOKEN_LENGTH || !TOKEN_SHAPE.test(value)) return null;
  return value;
}
