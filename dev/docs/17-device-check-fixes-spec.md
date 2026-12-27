# Spec 17: Device check fixes: stale "busy" state, app name, E2E seed connection

Status: delivered (PR #142, `7d6536c`, 2026-12-27). One delivery (one small PR). The user approved fixing all three items.

## 1. Problem and value

Device checks on 2026-12-26 (Android Pixel 6a API 34 emulator, iOS 26.3 iPhone 17 simulator, `main` at `1703b45`) found three small problems.

- **(a) Stale "busy" on Android.** `pages/Main.js` renders `location-loading` (with `accessibilityState={{ busy: true }}`) and `location-error` as a `View` at the same tree position, so React reuses the native view. Maestro's hierarchy shows `location-error` with accessibility text "busy" (blocked and unavailable messages). TalkBack may read a stray "busy". iOS's tree was clean.
- **(b) The installed app is called "mobile".** It shows that way under the icon, in Recents and in the system settings.
- **(d) Flaky E2E seeding.** After a long Detox scenario (about 48 s), the next `POST /__test__/session` failed with `read ECONNRESET` (seen twice on 2026-12-26). Cause (QA-DC-1, reproduced 3 of 3 times by QA): `e2e/support/app.js` runs adb and simctl with `execFileSync`, and `launchSignedIn()` makes up to seven synchronous adb calls in `setDeviceLocation()` right before `seed.sessionTokenFor()`. The harness backend runs in the same Jest process (one worker, in band, started by `globalSetup`), so the blocked event loop outlasts the server's keep-alive (Node's defaults, `keepAliveTimeout` 5 s plus a 1 s buffer). The client cannot see the server's close during the block, Node's global agent (keep-alive since Node 19) hands `seed.js` the idle socket at once, and the server closes that socket when it wakes: `read ECONNRESET`.

Value: screen reader users hear the correct state, users recognise the app by its name, and E2E failures point to real defects.

## 2. User stories

- US-1 (P1). As a screen reader user, I want the location error not to be announced as busy, so that I know the app has stopped loading and I can act.
- US-2 (P1). As a phone user, I want the app to be called "DevRadar", so that I can find and recognise it.
- US-3 (P2). As a QA engineer, I want harness calls not to fail on a reused closed connection, so that a red run means something.

## 3. Scope

In scope: `dev/mobile` (`pages/Main.js`, display name files), unit tests, and `qa/mobile-tests` (`e2e/support/seed.js` and its test).

Out of scope:
- The VirtualizedList "slow to update" warning. It stays open: it needs a release build on a real Android phone.
- iOS Settings opening its root page instead of the app's page. It needs a real iPhone.
- BUG-016 and BUG-017.
- Any change in `dev/backend/src`, `dev/web`, or the web harness's `backend-server.js`.
- Icon and splash screen, and renaming projects, targets or folders.
- The unused iOS permission texts that contain `$(PRODUCT_NAME)`.
- QA-DC-2 (closed 2026-12-27, not reproducible): the same blocked event loop (QA-DC-1, section 1 (d)) can also reset the app's own kept-alive requests from the device to the harness backend, for example an iOS POST. Fix later by making `app.js`'s adb and simctl calls asynchronous, or by running the E2E backend in its own process. Checked after delivery: a Node server with the harness's keep-alive defaults (5 s + 1 s) answered a request, then blocked its event loop for 8 s with `execFileSync`. The next request on the kept-alive connection came from a client in another process, URLSession (the iOS loader) or OkHttp 4.12 (React Native on Android), as GET and as POST. Sent during the block, before or after the keep-alive deadline, or 50 or 200 ms after the wake, it was answered 200 every time (16/16): Node reads a request that arrived during the block when it wakes, and closes idle connections only after that, which the clients see before they send. A client inside the blocked process (Node's keep-alive agent, as `seed.js` was) got `ECONNRESET` 2/2. The emulator and the simulator are separate processes, so only `seed.js` was exposed (QA-DC-1, fixed). No fix needed.

## 4. Requirements

### (a) Location state views
- R1. The locating view and the location error view are never the same native view. A distinct `key` on each is the expected fix.
- R2. The locating view must also not be reused as the map screen's root view. It sits at the same tree position, so the same leftover state is possible there (inferred from the code, not observed on a device).
- R3. The locating view keeps its current behaviour (testID, label, `busy: true`). Messages, buttons and layout do not change.
- R4. If the device check still shows "busy" after R1 and R2, the error view must also explicitly clear the state (`busy: false`). The requirement is the device result, not the technique.

`pages/MyProfile.js` needs no change: its busy views are replaced by elements of a different type.

### (b) App name
- R5. The user-visible name is exactly `DevRadar`:
  - Android: `app_name` in `android/app/src/main/res/values/strings.xml`.
  - iOS: `CFBundleDisplayName` and `CFBundleName` in `ios/mobile/Info.plist`, both as literal strings. `CFBundleName` is included so that no system dialog can fall back to "mobile".
- R6. `app.json` **`name` stays `"mobile"`**. Expo derives `PRODUCT_NAME`, the Gradle project name and possibly the Xcode project names from it. Changing it would let a future prebuild rename `mobile.app` and break `.detoxrc.js` and `config.test.js`.
- R7. `app.json` gets `expo.ios.infoPlist.CFBundleDisplayName` and `CFBundleName`, both `"DevRadar"`. Expo's config plugins leave explicitly set `infoPlist` keys alone, so a future iOS prebuild does not revert the name. Android has no equivalent field. A future Android prebuild would revert `app_name`, and the R9 test catches that.
- R8. Unchanged: `slug`, scheme `com.matmss.mobile`, bundle id and package, `PRODUCT_NAME`, `rootProject.name`, the iOS project, target and scheme names (`mobile.xcworkspace`, `mobile.app`), and everything `config.test.js` checks today. No `expo prebuild`. No `pod install` changes.
- R9. `dev/tests/mobile/config.test.js` guards the name:
  - `strings.xml` `app_name`.
  - `Info.plist` `CFBundleDisplayName` and `CFBundleName`.
  - The two `app.json` `infoPlist` keys.
  - `expo.name` is still `mobile`, with a comment giving the R6 reason.

### (d) E2E harness
- R10. `seed.js` opens a new connection for every request (its own HTTP agent with `keepAlive: false`). This covers every function it exports, since they share one client.
- R11. No retry on `ECONNRESET`. Harness writes such as registration are not safe to repeat blindly, and a retry would hide real backend crashes. Timeouts and error handling stay as they are.
- R12. `maestro/scripts/backend.js` is not changed. It uses Maestro's own `http` client in Maestro's JavaScript engine and does not load `seed.js`.

## 5. Acceptance criteria

**AC-1 (R1, R3)**
Given the map screen is locating on Android
When locating ends with the permission blocked
Then `location-error` shows the blocked message and buttons
And nothing in it has "busy" or "Obtendo sua localização…" in its accessibility text

**AC-2 (R1)**
Given the map screen is locating on Android
When the position is unavailable (including the 15 s timeout)
Then `location-error` has no "busy" in its accessibility text

**AC-3 (R1, R3)**
Given a location error is shown
When I press "Tentar novamente"
Then `location-loading` is shown with its label and busy state
And if it fails again, the error view again has no "busy"

**AC-4 (R2)**
Given the map screen is locating
When the position arrives and the map appears
Then no element on the map screen keeps "busy" or the locating label

**AC-5 (R5)**
Given a freshly built app is installed on Android
When I look at the launcher, Recents and Settings > Apps
Then the app is named "DevRadar"

**AC-6 (R5)**
Given a freshly built app is installed on iOS
When I look at the home screen, the app switcher, Settings > Apps, the location permission dialog and the sign-in confirmation dialog
Then the app is named "DevRadar" wherever its name appears

**AC-7 (R6 to R8)**
Given the change is applied
When the existing config tests and the iOS and Android builds run
Then they pass, the iOS product is still `mobile.app`, and the package and bundle id are still `com.matmss.mobile`
And sign-in still returns to the app

**AC-8 (R9)**
Given any one of the five name values is set back to "mobile" or removed
When the mobile unit tests run
Then `config.test.js` fails

**AC-9 (R10)**
Given a stub HTTP server that keeps connections alive
When two `seed.js` calls are made one after the other
Then the server sees two different TCP connections

**AC-10 (R10, R11)**
Given the harness backend is running
When a full Detox run executes, long scenarios included
Then no harness call fails with `ECONNRESET`

## 6. Test plan

### Unit tests
- `dev/tests/mobile/pages/Main.test.js`:
  - A test that fails on `main` and passes with the fix, showing that the loading view, the error view and the map root are separate mounts, in both directions (error to retry included).
  - The existing busy assertions stay unchanged.
  - Jest cannot show the native Android leftover, so the device check is the real proof.
- `dev/tests/mobile/config.test.js`: the R9 guard.
- QA, new test in `qa/mobile-tests/unit/`:
  - It runs the real `seed.js` against a local stub server, in a Node environment with axios's Node HTTP adapter.
  - It asserts AC-9 and must fail on `main`.
  - A test that only waits longer than `keepAliveTimeout` is **not** enough. An idle client normally notices the close and passes even without the fix.
  - Delivered as `qa/mobile-tests/unit/seedConnection.test.js`. Besides AC-9 it reproduces the cause (QA-DC-1): one call, a synchronous child process that blocks the event loop for 7 s (as `app.js`'s adb calls do), then `seed.sessionTokenFor()` against a server with Node's default keep-alive times. It fails with `ECONNRESET` on `main` and passes with the fix.
- QA, `qa/mobile-tests/unit/appDisplayNameReview.test.js` (QA-DC-3): the name is "DevRadar" wherever the platforms read it. It catches an `android:label` on `MainActivity`, a localized `app_name` (e.g. `values-pt-rBR`), a commented-out `CFBundleDisplayName` before the real one, and `InfoPlist.strings` overrides.

### Maestro and Detox
- No new flows are required. Nothing found in the flows or steps matches the old app name; they launch by app id.
- Run the full Detox and Maestro suites on Android and iOS with rebuilt apps.
- AC-10 is intermittent on devices, so a green run supports the fix but does not prove it. AC-9 and the QA-DC-1 regression test are the proof of the harness change. If a `seed.js` call fails with `ECONNRESET` again, reopen (d). A reset on a request the app itself sends was QA-DC-2: not reproducible (section 3).

### Device checks (rebuild both apps: `npm run build:android`, `npm run build:ios`; uninstall first)
- Android:
  - AC-1 to AC-4 with `maestro hierarchy`, for the blocked, unavailable and retry paths and the map screen.
  - A short TalkBack pass on the blocked message if TalkBack is available.
  - AC-5.
- iOS:
  - AC-6.
  - Confirm the location error tree is still clean (AC-1, AC-2).
  - AC-7 sign-in return.

## 7. Files expected to change
- `dev/mobile/src/pages/Main.js`
- `dev/mobile/app.json`
- `dev/mobile/android/app/src/main/res/values/strings.xml`
- `dev/mobile/ios/mobile/Info.plist`
- `dev/tests/mobile/pages/Main.test.js`
- `dev/tests/mobile/config.test.js`
- `qa/mobile-tests/e2e/support/seed.js`
- `qa/mobile-tests/unit/` (`seedConnection.test.js`, `appDisplayNameReview.test.js`)
- `CLAUDE.md` (short note: display name "DevRadar", `expo.name` stays "mobile")

## 8. Open questions
None.
