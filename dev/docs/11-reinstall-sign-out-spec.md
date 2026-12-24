# Spec 11: Sign out after a reinstall (BUG-019)

Status: delivered (PR #120, `10ac346`, 2026-12-18). Decisions dated 2026-12-17. They are final and not to be reopened.

## 1. Problem and value
On iOS the session token (`devradar.session_token`, expo-secure-store, Keychain, `WHEN_UNLOCKED_THIS_DEVICE_ONLY`) survives deleting the app. A reinstalled app restores the old session without a sign-in. The user expects a fresh install to be signed out. Leaving the old session on a device that was handed over or reset is also a privacy risk. Android is not affected today, because its stored session is deleted with the app.

## 2. Decisions (fixed)
- D1. On the first launch after an install, delete any stored session before restoring. Detect "first launch after an install" with a marker kept in app storage that the OS deletes with the app.
- D2. The first update that ships this fix cannot tell an update from a reinstall. Every existing iOS user is signed out once. Accepted: the app is not released yet.
- D3. The same check runs on iOS and Android, through the same code path.

## 3. User stories
- US-1. As a user who deleted and reinstalled the app, I want to see "Entrar com GitHub" on first launch, so that nobody else can reuse my old session.
- US-2. As a signed-in user, I want relaunches, updates and background/foreground cycles to keep my session.
- US-3. As a tester, I want E2E builds that pass a launch token to start signed in on a fresh install, and builds without a token to start signed out, so that no Keychain-clearing workaround is needed.

## 4. Requirements

### 4.1 Behaviour
- R1. The marker is read at start-up, before the session is restored.
- R2. Marker absent (first launch after an install): remove the stored session (`clearToken`, which also empties the in-memory cache), then write the marker, then continue the normal restore. Restore finds no token: `signedOut`.
- R3. Marker present: do nothing extra.
- R4. The marker is written only after the delete was attempted (see 4.3 for a failed delete).
- R5. The check runs once per process start. "Tentar novamente" (`retry`) must not re-run it.
- R6. Order in `SessionContext.restore`: first-launch check, then the E2E launch-token hook (`takeE2ELaunchToken` + `saveToken`), then `loadToken`, then `GET /auth/me`. The check comes before the E2E hook, so a launch token passed on a fresh install is saved after the wipe and adopted. The check must finish before any API request or socket can use a token; nothing may read the token through `getToken()` before it has finished.
- R7. No new screen, text or message. The user sees the sign-in screen. The 401 message "Sua sessão não é mais válida" must not appear for this case.

### 4.2 Marker storage (DEV chooses the library)
The marker store must:
- (a) be deleted when the app is uninstalled, on iOS and Android;
- (b) never be in the Keychain or expo-secure-store;
- (c) be excluded from Android Auto Backup, as the secure store is. If it cannot be, state the consequence in the PR (a restored backup brings the marker back but not the Keystore-bound token, so the outcome is still signed out);
- (d) contain no secrets (a constant flag or an install timestamp);
- (e) be fast, no noticeable start-up delay.

Today `dev/mobile/package.json` has only expo-secure-store; no AsyncStorage, expo-file-system or MMKV. React Native `Settings` (NSUserDefaults) is iOS-only. Acceptable options: `@react-native-async-storage/async-storage`; `expo-file-system` (a small file in the document directory); `react-native-mmkv`; a platform split hidden behind one small function (D3: one shared code path).

A new dependency must be installed with `npx expo install` (Expo SDK 57 version), with `dev/mobile/package-lock.json` committed, and justified in the PR (why, size, native changes). Native changes mean regenerating `ios/` with `npx expo prebuild --platform ios` (never without the flag) plus `pod install`, and keeping the hand edits in `android/`. `config.test.js` must pass. Prefer the option with the least native impact.

### 4.3 Failure behaviour
Never crash, never block start-up forever, never loop on every launch, never log a token.
- F1. Marker unreadable: treat as absent, attempt the wipe (fail toward signed out), one `console.warn` with the error message only.
- F2. Marker unwritable: continue signed out. The check may run again next launch (only effect: another wipe). No retry loop within one launch.
- F3. `deleteItemAsync` fails: `clearToken` catches it and clears the in-memory token. Do not restore the old stored token in this launch; start signed out. Then either (i, preferred) skip writing the marker so the next launch retries (once per launch; a persistently failing delete means signed out every launch, the safe direction), or (ii) write it and document the residual risk. State the choice in the PR.
- F4. Warnings carry the error message only, never the token or stored value.
- F5. No network call.

## 5. Acceptance criteria
- AC-1. Fresh install is signed out (iOS): Keychain holds a valid token from a previous install, app deleted and reinstalled, first launch with no argument → "Entrar com GitHub", stored token deleted, no `GET /auth/me` with the old token.
- AC-2. Fresh install is signed out (Android): no marker + a stored token → token deleted, "Entrar com GitHub"; same code path as AC-1.
- AC-3. Later launches keep the session: marker present + valid session → restored, signed in; nothing deleted.
- AC-4. Once per install: after the first launch and a sign-in, "Tentar novamente" or a relaunch does not wipe the new session.
- AC-5. Order: first launch with a stored token and a slow marker store → no API request or socket with any token before the check finishes; restore waits for it.
- AC-6. E2E build installed fresh with `e2eSessionToken` → wipe first, then the launch token is saved; starts signed in as the token's user.
- AC-7. E2E build installed fresh, no launch argument → "Entrar com GitHub", even if the Keychain held a session.
- AC-8. Marker store throws on read → no crash, treated as absent, stored session wiped, signed out, one warning without a token.
- AC-9. Marker store throws on write → no crash, signed out, no loop or retry within the launch.
- AC-10. `deleteItemAsync` rejects during the check → no crash, old token not restored in this launch, behaviour matches the documented F3 choice.
- AC-11. No log line on any path contains a token or the stored value.
- AC-12. At most one local read, plus one delete and one write on the first launch only; no network call; no new loading state (reuse "restoring").
- AC-13. The PR states how the storage meets 4.2 (a)-(e), Android Auto Backup handling or its consequence, and the dependency justification.
- AC-14. Sign-in, "Sair", a 401 and the socket auth refusal behave as before; existing mobile unit tests and `config.test.js` pass.

## 6. Tests
### 6.1 Unit (Jest, jest-expo, `dev/tests/mobile/`)
- First-launch logic: marker absent, present, unreadable, unwritable, delete failing (AC-1..4, 8..11).
- `SessionContext` order (AC-5..7): check, E2E hook, `loadToken`, `fetchCurrentUser`; `retry` does not re-run the check.
- Mock the marker store and SecureStore; the marker store's read/write/delete are the seam.

### 6.2 E2E (iOS simulator, QA)
- Sign in (or launch with a token), `xcrun simctl uninstall <device> com.matmss.mobile`, reinstall the E2E build, launch with no argument → "Entrar com GitHub" (AC-1, AC-7). Relaunch after sign-in stays signed in (AC-3).
- Fresh install with a launch token starts signed in (AC-6).
- Android: the same with `adb uninstall` + install (AC-2), if the emulator can run.

### 6.3 Harness workarounds: they GO
- Maestro flows 00 and 04: remove the iOS `clearKeychain` step.
- Detox: remove `device.clearKeychain()` from the fresh-install scenario.
- A flow that only relaunches (no reinstall) and needs a signed-out start must still get one (e.g. `clearState` / `delete: true`); QA keeps what that needs and verifies the flows on iOS after the removal.

## 7. Docs to update
- `CLAUDE.md`: every BUG-019 mention (mobile E2E section, the Keychain sentence in "Client responsibilities", the open issues list, the `clearKeychain` and applesimutils notes): fixed, how it works, marker never in the secure store.
- `qa/docs/05-bug-tracker.md`: BUG-019 fixed, decisions D1-D3, the one-time sign-out caveat, test evidence.
- `qa/mobile-tests/README.md`: remove the `clearKeychain` workaround, add the reinstall check.
- `dev/docs/00-architecture.md` if it describes the mobile session.

## 8. Out of scope
Server-side revocation; a "you were signed out" message; the web client; telling an update from a reinstall (D2); migrating users (D2).

## 9. Not verifiable on this Mac
- Real iOS device: Keychain across uninstall on hardware; upgrade from a build without the fix (the one-time sign-out).
- Android Auto Backup restore with the marker store (`adb shell bmgr`), and Android E2E if the emulator can't run (memory).
- iOS "Erase All Content and Settings" and iCloud/iTunes restore (`THIS_DEVICE_ONLY` items don't migrate).

## 10. Open questions for DEV
- Which storage option, and the F3 choice (i) or (ii).
- Marker value: a constant or an install timestamp (not required).

## 11. DEV decisions (2026-12-17)

**Storage: `expo-file-system`, a file in the app's document directory** (`dev/mobile/src/services/installMarker.js`, file `devradar.install-marker`, through the `expo-file-system/legacy` API: `documentDirectory`, `getInfoAsync`, `writeAsStringAsync`).
- Least native impact of the four options: `expo-file-system` 57.0.7 is already a dependency of `expo` and already autolinked (`ExpoFileSystem` in `ios/Podfile.lock`; on Android its legacy config plugin's storage permissions are already in `AndroidManifest.xml`). `npx expo install expo-file-system` only added `"expo-file-system": "~57.0.7"` to `package.json` and its line in the lockfile's root entry; no package was added to `node_modules`, no `app.json` plugin, no `ios/` or `android/` change, no prebuild, and `pod install` has nothing new to install. AsyncStorage and MMKV would be new native modules (prebuild + pods + an Android rebuild), and the iOS `Settings` / Android split needs a native Android module (D3 asks for one code path anyway).
- Why the legacy API: the app's `minSdk` is 24 and the newer `File`/`Paths` module is declared for Android API 26+ (`@RequiresApi(O)`); the legacy module works on every supported level. It is the documented import path in SDK 57.
- (a) deleted on uninstall: iOS `<container>/Documents`, Android `Context.getFilesDir()`.
- (b) never the Keychain or expo-secure-store (a unit test checks the module's imports).
- (c) Android Auto Backup: excluded. The app's backup rules come from the expo-secure-store plugin (`secure_store_backup_rules.xml`, `secure_store_data_extraction_rules.xml`) and `include` only the `sharedpref` domain, so the `file` domain is not backed up. iOS: Documents is in iCloud/device backups, but the token (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`) never migrates, so a restore brings the marker and no session: signed out, the safe outcome (section 9).
- (d) the content is the constant `"1"`; only the file's existence is read.
- (e) one local `getInfoAsync` per process; on the first launch one SecureStore delete and one write.

**F3: option (i).** A refused delete leaves the marker unwritten, so the next launch tries the wipe again, unless a session is saved in this launch (below); a delete that keeps failing with nobody signing in means signed out on every launch, the safe direction.

**No store read after the wipe (QA-R19-2).** After `wipeStoredSession()`, `services/session.js` does not read the secure store again in that process until `saveToken()` overwrites the item, whatever the delete answered: `loadToken()` returns null without reading. On a first launch the store cannot hold a session of this install before a save, and on iOS expo-secure-store's `deleteValueWithKeyAsync` ignores `SecItemDelete`'s status, so a resolved delete does not prove the item is gone. A separate flag covers a delete that is pending or refused in "Sair" or after a 401 (cleared by a later delete that resolves, or by `saveToken`); the wipe's flag is cleared only by `saveToken`. So the first launch reads the marker, deletes, writes the marker and never reads the session (AC-12: one local read).

**Confirming the install after a save (QA-R19-1).** When the check ends without writing the marker (a refused delete, a delete that took longer than 3 s, or a failed write), a session saved in the same launch (a sign-in, or the E2E launch token) has overwritten the stored item, so no old token is left; without the marker the next launch would wipe the session the user just signed in with (AC-4). `confirmInstall()` (`services/installCheck.js`), called after each successful `saveToken` in `SessionContext` (sign-in and E2E launch token), writes the marker in that case: one bounded attempt per call, never rejects, a no-op when the marker is already there. On iOS and Android every expo module's async calls run on one serial native queue, so a slow delete still runs before the save that follows it.

**Residual risk (iOS, not covered by an AC).** If `SecItemDelete` fails silently on the first launch and nobody signs in during that launch, the marker is written (the delete resolved) and the next launch reads the store normally, so it would restore the previous install's token. Only a read-back after the delete (a second local read on the first launch, beyond AC-12's "at most one local read") could detect it; left for the PO.

**Other choices.**
- The wipe is `wipeStoredSession()` in `services/session.js`, which shares `clearToken`'s delete (one place that deletes the item, same warning) but reports whether the delete resolved, which F3 needs (`clearToken` answers whether a session was ended). Since a refused delete now marks the token untrusted, a refused delete in "Sair" or after a 401 also keeps that token out of a later `loadToken` in the same process (before, a "Tentar novamente" could not reach it anyway: both end on the sign-in screen).
- Once per process: `runInstallCheck()` keeps its promise at module level; `restore` awaits it first (R6), and `signIn` awaits it before `saveToken`, so a wipe can never remove a session saved after it.
- Never blocking (4.3): each step (read, delete, write, and the write in `confirmInstall`) is bounded at `STEP_TIMEOUT_MS` = 3000 ms. A read that does not answer counts as unreadable (F1), a delete as refused (F3), a write as unwritable (F2). The promises never reject.
- Warnings, message only: `Could not read the install marker, treating this as a new install: <message>`, `Could not remove the stored session: <message>`, `Could not write the install marker: <message>`.
- Unit tests: `dev/tests/mobile/services/installCheck.test.js`, `services/installMarker.test.js`, `SessionContext.install.test.js` (each launch a fresh module registry over native state that survives it), additions in `services/session.test.js`; QA's review tests in `qa/mobile-tests/unit/reinstallSignOutReview.test.js` (one serial native queue). The QA unit tests that launch with a stored session (`qa/mobile-tests/unit/signOutRace`, `locationSettings`, `e2eLaunchReload`) now mock the marker as present; without it their launch is a first launch after an install.
