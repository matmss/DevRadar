// E2E test builds only (qa/mobile-tests): lets a Detox or Maestro run start the app already signed
// in, with a real session token for a test backend passed as the launch argument
// "e2eSessionToken". SessionProvider stores it through services/session.js (saveToken) before it
// restores the session, so the rest of the app runs unchanged.
//
// Only a bundle built with EXPO_PUBLIC_E2E=1 reads it. babel-preset-expo inlines EXPO_PUBLIC_*
// variables into production bundles, so in every other build (release builds included) the first
// line of readE2ELaunchToken is `if (undefined !== '1') return null` and no launch argument is ever
// read. The token is never logged.
//
// Where the argument comes from:
//  - Android: MainActivity keeps it from Maestro's string intent extra or Detox's "launchArgs"
//    bundle, and the in-app module DevRadarE2ELaunchArgs hands it over once; both only in an APK
//    built with EXPO_PUBLIC_E2E=1 (android/app/.../E2ELaunchArgs.kt, BuildConfig.E2E_LAUNCH_ARGS).
//    Not a root component prop: React Native logs those in debug builds.
//  - iOS: Detox `launchArgs` and Maestro `arguments` arrive as process arguments
//    `-e2eSessionToken <token>`, which iOS puts in NSUserDefaults' argument domain, read by
//    react-native's Settings (iOS only, no extra native module).
import { NativeModules, Platform, Settings } from 'react-native';

export const E2E_TOKEN_ARG = 'e2eSessionToken';

// A compact JWS (header.payload.signature, base64url) under expo-secure-store's 2048-byte limit.
// Anything else is ignored rather than stored.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN_LENGTH = 2048;

/** @returns {Promise<unknown>} the raw launch argument, or null */
async function launchArgument() {
  if (Platform.OS === 'ios') return Settings.get(E2E_TOKEN_ARG);
  const launchArgs = NativeModules.DevRadarE2ELaunchArgs;
  if (!launchArgs || typeof launchArgs.takeSessionToken !== 'function') return null;
  try {
    return await launchArgs.takeSessionToken();
  } catch (err) {
    return null;
  }
}

/**
 * The session token an E2E run passed at launch, or null (always null unless the bundle was built
 * with EXPO_PUBLIC_E2E=1).
 * @returns {Promise<string | null>}
 */
export async function readE2ELaunchToken() {
  if (process.env.EXPO_PUBLIC_E2E !== '1') return null;
  const value = await launchArgument();
  if (typeof value !== 'string' || value.length > MAX_TOKEN_LENGTH || !TOKEN_SHAPE.test(value)) return null;
  return value;
}
