# DevRadar mobile QA

Three kinds of mobile tests live here:

- `unit/`: QA-owned Jest tests for the app (no device). `npm run unit`, on every PR.
- `e2e/`: Detox + jest-cucumber scenarios (`map-search.feature`), on an emulator/simulator.
- `maestro/`: Maestro flows, black-box by visible text and testID, on an emulator/simulator.

The device runs stay manual (not in `pr.yml`, see BUG-009 in `../docs/05-bug-tracker.md`).

## Mobile E2E sign-in

The app shows "Entrar com GitHub" until it has a session (US-7), and every backend call and the
socket need a JWT. E2E runs therefore start the app **already signed in**, with a real session
token for a test backend:

1. **E2E build.** Built with `EXPO_PUBLIC_E2E=1`, the app reads a session token from its launch
   argument `e2eSessionToken` and stores it through the normal `services/session.js` path
   (`dev/mobile/src/services/e2eLaunchSession.js`, called once by `SessionProvider` before it
   restores the session). The rest of the app is unchanged: `GET /auth/me` checks the token, a
   refused token ends on the sign-in screen as usual.
   - Android: `MainActivity` hands the argument to the root component's props
     (`android/.../E2ELaunchArgs.kt`), from Maestro's string intent extra or Detox's `launchArgs`
     bundle extra, only in an APK built with `EXPO_PUBLIC_E2E=1` (`BuildConfig.E2E_LAUNCH_ARGS`,
     `app/build.gradle`).
   - iOS: launch arguments arrive as `-e2eSessionToken <token>` process arguments, which iOS
     puts in NSUserDefaults; react-native's `Settings` reads them. No extra native module.
   - **Without the flag the hook is inert:** Expo inlines `EXPO_PUBLIC_*` at build time, so the JS
     check is `undefined !== '1'` in any other bundle and no launch argument is ever read; the
     Android side reads no extra either. `dev/tests/mobile/services/e2eLaunchSession.test.js` and
     `SessionContext.test.js` prove it; `config.test.js` checks that no env file, app config, npm
     script or `gradle.properties` of the app sets the flag. **Never put `EXPO_PUBLIC_E2E` in a
     `dev/mobile/.env*` file:** Expo would inline it into every build made on that machine; set
     it only in the environment of the E2E build and Metro (the scripts below do).
2. **E2E backend** (`e2e/support/e2e-backend.js`): the real backend with an ephemeral MongoDB on
   `127.0.0.1:3335`, started in-process by the web suite's harness
   (`../web-tests/features/support/backend-server.js`) with a **JWT secret generated per run**;
   tokens are minted with the web harness's `auth-fixtures.js` (the claims `POST /auth/token`
   issues). One extra harness-only route, `POST /__test__/session { login }`, mints a token for
   other test users, so steps and flows can register developers through the real `POST /devs`
   (which pushes `new-dev` to the app). The app reaches it as `http://10.0.2.2:3335` (Android
   emulator) or `http://127.0.0.1:3335` (iOS simulator).
3. Tokens are never printed by the harness or logged by the app. Detox's and Maestro's own debug
   logs can contain launch arguments (Detox: base64-encoded in the `am instrument` command;
   Maestro: `launchApp` in its command log): those tokens are only valid for the run's ephemeral
   backend and secret, for 4 hours.

## Setup

```bash
(cd ../../dev/backend && npm ci)   # the E2E backend loads dev/backend's own modules
(cd ../../dev/mobile && npm ci)
(cd .. && npm ci)                  # qa workspace: detox, jest-cucumber, mongodb-memory-server, nock
```

Android: Android SDK with the `Pixel_6a_API_34` AVD, and a JDK 17+ for Gradle and Maestro (e.g.
`export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"`).
iOS: Xcode with an `iPhone 15` simulator, `brew tap wix/brew && brew install applesimutils`, and
`npx expo prebuild --platform ios` in `dev/mobile` (the `ios/` project is not checked in).

## Running (Android)

```bash
# 1. Metro with the E2E flag and the E2E backend URL (keep it running; a debug build loads its JS here)
npm run metro:e2e

# 2. The E2E build (debug APK + Detox test APK, EXPO_PUBLIC_E2E=1). Add
#    -PreactNativeArchitectures=x86_64 (Intel host) or arm64-v8a (Apple Silicon) to the gradle
#    command in .detoxrc.js for a faster build.
npm run build:android

# 3a. Detox: starts the E2E backend (e2e/support/global-setup.js), boots the AVD, runs the scenarios
npm run test:android
#     loaded host (BUG-009): cold boot, longer timeouts, one worker (maxWorkers is already 1)
DETOX_BOOT_ARGS="-no-snapshot -no-boot-anim" DETOX_SETUP_TIMEOUT_MS=600000 DETOX_TEST_TIMEOUT_MS=600000 \
  npx detox test --configuration android.emu.debug --record-logs all --loglevel trace

# 3b. Maestro (boot the AVD first: emulator -avd Pixel_6a_API_34 -no-snapshot -no-boot-anim;
#     install the APK from step 2: adb install -r ../../dev/mobile/android/app/build/outputs/apk/debug/app-debug.apk)
npm run maestro                                    # all top-level flows in maestro/
npm run maestro -- maestro/02-search-by-tech.yaml  # one flow
```

`npm run maestro` (`scripts/maestro.js`) starts the E2E backend, mints the session token and runs
`maestro test` with `MAESTRO_E2E_SESSION_TOKEN` and `MAESTRO_E2E_BACKEND_URL` in its environment
(Maestro exposes `MAESTRO_*` variables to flows; nothing on a command line). Flows launch signed
in through `maestro/subflows/launch-signed-in.yaml` and seed data with `maestro/scripts/backend.js`.

| Flow | Covers |
| --- | --- |
| `00-signed-out-screen` | no token: the real "Entrar com GitHub" screen, no map |
| `01-launch-and-map` | signed in, map at the device location, login in the header |
| `02-search-by-tech` | search "ReactJS" shows the matching seeded developer's marker |
| `03-permission-denied-no-crash` | location denied: message and retry, no crash |
| `04-sign-in-cancelled` | "Entrar com GitHub", back out of the auth session: "Login cancelado" |
| `05-session-persists-and-sign-out` | relaunch without the argument stays signed in; "Sair" |
| `06-launch-argument-not-a-session` | a non-token argument is ignored; a refused token signs out |
| `07-live-new-dev` | a registration nearby adds a marker live (`new-dev`) |
| `manual/sign-in-with-github.yaml` | the REAL GitHub sign-in (needs an OAuth App and a test account, not run by `npm run maestro`) |

## Running (iOS)

```bash
npm run metro:e2e:ios
npm run build:ios && npm run test:ios
```

## QA unit tests

`npm run unit` runs `unit/` with dev/mobile's own Jest and `jest-expo` preset through
`unit/jest.config.js` (needs `npm ci` in dev/mobile only), which also pins `axios`,
`socket.io-client`, `react` and `react-test-renderer` to dev/mobile's copies. DEV's own mobile unit
tests are in `dev/tests/mobile/` (`npm test` in dev/mobile).

## Live marker updates

`new-dev` is covered on a device by `07-live-new-dev` and the Detox scenario. `dev-updated` and
`dev-deleted` are covered by Jest in `dev/tests/mobile` (`pages/Main.test.js`,
`services/devList.test.js`, `services/socket.test.js`); on a device they stay a manual check with
a second account changing its profile from the web app while the map is open.
