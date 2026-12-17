// The DevRadar session token (a 7-day JWT from POST /auth/token, at most about 1.5 KB, under
// expo-secure-store's 2048-byte value limit). It is kept in the platform's secure storage
// (iOS Keychain, Android Keystore-encrypted storage) via expo-secure-store, never AsyncStorage,
// so it survives relaunches until it expires and is not readable by other apps.
//
// WHEN_UNLOCKED_THIS_DEVICE_ONLY: readable only while the device is unlocked and never migrated
// to another device through a backup. On Android the expo-secure-store config plugin excludes
// the store from Auto Backup (android:fullBackupContent / android:dataExtractionRules).
//
// The current token is also cached in memory, so the api and socket services can attach it
// synchronously. loadToken() fills the cache at startup.
//
// The iOS Keychain outlives deleting the app, so a reinstalled app would find the old session
// there: services/installCheck.js wipes it on the first launch after an install (BUG-019).
import * as SecureStore from 'expo-secure-store';

export const SESSION_TOKEN_KEY = 'devradar.session_token';

const STORE_OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

let currentToken = null;

// While either flag is set, loadToken() does not read the store: the stored item may still hold a
// session this process meant to end. Both are set before the delete starts (so a saveToken() that
// lands while it is pending is never distrusted afterwards) and cleared by saveToken(), which
// overwrites the item with this process's own session.
//  - deleteRefused: a delete is pending or was refused (spec 11 F3); a later delete that resolves
//    clears it.
//  - wiped: the first-launch wipe ran (services/installCheck.js). Only saveToken() clears it: on a
//    first launch the store cannot hold a session of this install before then, and on iOS
//    expo-secure-store's delete resolves even when SecItemDelete failed (QA-R19-2).
let deleteRefused = false;
let wiped = false;

/** @param {unknown} err @returns {string} the error's message only, never a stored value */
function messageOf(err) {
  return err && typeof err.message === 'string' ? err.message : 'unknown error';
}

/**
 * Deletes the stored token.
 * @returns {Promise<boolean>} false if secure storage refused (logged with its message only)
 */
async function deleteStoredToken() {
  deleteRefused = true;
  try {
    await SecureStore.deleteItemAsync(SESSION_TOKEN_KEY, STORE_OPTIONS);
  } catch (err) {
    console.warn('Could not remove the stored session:', messageOf(err));
    return false;
  }
  deleteRefused = false;
  return true;
}

/** @returns {string | null} the session token in use, or null when signed out */
export function getToken() {
  return currentToken;
}

/**
 * Reads the stored token into memory (app start). Unreadable storage (e.g. the Keychain item was
 * created on another device) behaves as signed out, and so does a stored token this process
 * failed to delete or wiped as a previous install's (it is not read at all).
 * @returns {Promise<string | null>}
 */
export async function loadToken() {
  if (deleteRefused || wiped) {
    currentToken = null;
    return null;
  }
  try {
    currentToken = await SecureStore.getItemAsync(SESSION_TOKEN_KEY, STORE_OPTIONS);
  } catch (err) {
    console.warn('Secure storage unavailable:', messageOf(err));
    currentToken = null;
  }
  return currentToken;
}

/**
 * Persists a new session token. Throws if secure storage refuses it, so sign-in reports a
 * failure instead of pretending the session will survive a relaunch.
 * @param {string} token
 * @returns {Promise<void>}
 */
export async function saveToken(token) {
  await SecureStore.setItemAsync(SESSION_TOKEN_KEY, token, STORE_OPTIONS);
  deleteRefused = false;
  wiped = false;
  currentToken = token;
}

/**
 * Removes any stored session, whoever it belongs to, and empties the in-memory one: the first
 * launch after an install (services/installCheck.js). Never throws. Whatever the delete answers,
 * the store is not read again in this process until saveToken(): on a first launch it cannot hold
 * a session of this install before that, and on iOS expo-secure-store's delete resolves even when
 * SecItemDelete failed (QA-R19-2), so a resolved delete does not prove the item is gone.
 * @returns {Promise<boolean>} true if the delete resolved; false if secure storage refused it
 */
export async function wipeStoredSession() {
  currentToken = null;
  wiped = true;
  return deleteStoredToken();
}

/**
 * Ends the session. With `expectedToken` (an auth failure), only if a session is active and it
 * is still that token: a 401 for an older token (e.g. a request that was in flight while the
 * user signed out and back in) must not wipe the new session, and a failure while signed out
 * (no token, e.g. a late request after "Sair") ends nothing, so it shows no "session ended"
 * message (QA-AUTH4-1).
 * @param {string | null} [expectedToken] - omit to clear unconditionally ("Sair")
 * @returns {Promise<boolean>} true if an active session was ended (always true without
 *   `expectedToken`)
 */
export async function clearToken(expectedToken) {
  if (expectedToken !== undefined && (currentToken === null || expectedToken !== currentToken)) return false;
  currentToken = null;
  // A failed delete is logged; the in-memory session is already gone, and the stored token is not
  // loaded again in this process (it is still read on the next launch).
  await deleteStoredToken();
  return true;
}
