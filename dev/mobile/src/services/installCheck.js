// First launch after an install (spec 11, BUG-019): the iOS Keychain, where expo-secure-store keeps
// the session token, outlives deleting the app, so a reinstalled app would restore the previous
// install's session. Before the session is restored, the install marker (services/installMarker.js,
// a file the OS deletes with the app) is read:
//  - present: nothing else happens (a relaunch or an update keeps its session);
//  - absent: any stored session is removed (wipeStoredSession), then the marker is written, and the
//    restore that follows does not read the store (session.js): signed out, with no message.
// Same code path on iOS and Android (D3). The first update that ships this cannot tell an update
// from a reinstall, so every signed-in user is signed out once (D2, accepted).
//
// Failures never crash, block or loop (spec 11 section 4.3); warnings carry the error message only:
//  - marker unreadable (or no answer within STEP_TIMEOUT_MS): treated as absent, so the session is
//    wiped (fail toward signed out);
//  - delete refused (or no answer in time): not restored in this launch (session.js keeps the
//    stored token out of loadToken), and the marker is NOT written by the check, so the next launch
//    tries the wipe again (F3 option i);
//  - marker unwritable: signed out now; the next launch wipes again. No retry loop.
// In both of the last two cases a session saved in this launch (a sign-in, or an E2E launch token)
// has overwritten the stored item, so no old token is left: confirmInstall() then writes the
// marker, or the next launch would wipe the session the user just signed in with (QA-R19-1).
// The check runs once per process (JS context): every caller gets the same promise, so "Tentar
// novamente" does not run it again. No network call.
import { hasInstallMarker, writeInstallMarker } from './installMarker';
import { wipeStoredSession } from './session';

/** Upper bound for each local step, so a store that never answers cannot hold start-up. */
export const STEP_TIMEOUT_MS = 3000;

let check = null;
// True once the marker is known to be on disk: found by the check, or written.
let markerWritten = false;
let confirming = null;

/** @param {unknown} err @returns {string} */
function messageOf(err) {
  return err && typeof err.message === 'string' ? err.message : 'unknown error';
}

/**
 * Waits for `promise`, at most `ms`.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<{ ok: true, value: T } | { ok: false, error: Error }>}
 */
function settleWithin(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: new Error(`no answer within ${ms} ms`) }), ms);
  });
  const settled = promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  return Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
}

/** Writes the marker once, bounded; logs a failure. */
async function writeMarker() {
  const written = await settleWithin(Promise.resolve().then(writeInstallMarker), STEP_TIMEOUT_MS);
  if (written.ok) markerWritten = true;
  else console.warn('Could not write the install marker:', messageOf(written.error));
}

async function checkInstall() {
  const read = await settleWithin(Promise.resolve().then(hasInstallMarker), STEP_TIMEOUT_MS);
  if (read.ok && read.value === true) {
    markerWritten = true;
    return;
  }
  if (!read.ok) console.warn('Could not read the install marker, treating this as a new install:', messageOf(read.error));

  // wipeStoredSession never rejects; a refused delete was logged by session.js.
  const wiped = await settleWithin(wipeStoredSession(), STEP_TIMEOUT_MS);
  if (!wiped.ok) console.warn('Could not remove the stored session:', messageOf(wiped.error));
  if (!wiped.ok || wiped.value !== true) return; // F3 (i): no marker, the next launch wipes again

  await writeMarker();
}

/**
 * Runs the first-launch check once per process and returns its promise (always the same one).
 * Never rejects.
 * @returns {Promise<void>}
 */
export function runInstallCheck() {
  if (!check) {
    check = checkInstall().catch((err) => {
      console.warn('Install check failed:', messageOf(err));
    });
  }
  return check;
}

/**
 * Call after saveToken() succeeded: the stored item is now this install's own session, so the
 * install is confirmed. Writes the marker if the check finished without it (a refused or slow
 * delete, or a failed write); otherwise does nothing. One write attempt per call, bounded; never
 * rejects.
 * @returns {Promise<void>}
 */
export function confirmInstall() {
  if (!confirming) {
    confirming = runInstallCheck()
      .then(() => (markerWritten ? undefined : writeMarker()))
      .catch((err) => {
        console.warn('Install check failed:', messageOf(err));
      })
      .finally(() => {
        confirming = null;
      });
  }
  return confirming;
}
