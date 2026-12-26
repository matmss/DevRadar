# DevRadar mobile QA

Three kinds of mobile tests live here:

- `unit/`: QA-owned Jest tests for the app (no device). `npm run unit`, on every PR.
- `e2e/`: Detox + jest-cucumber scenarios (`map-search.feature`, `profile.feature`,
  `large-text.feature`), on an emulator/simulator. Launch, location, text size, list and back
  helpers shared by the steps files are in `e2e/support/app.js`.
- `maestro/`: Maestro flows, black-box by visible text and testID, on an emulator/simulator.

The device runs stay manual (not in `pr.yml`). Last runs, 2026-12-23: Android (`Pixel_6a_API_34`)
Detox 9 passed, 4 skipped (`@markers`, below), Maestro 9/9; iOS (`iPhone 17`, iOS 26.3 simulator,
Xcode 26.3) Detox 13/13 (the `@markers` scenarios included), Maestro 9/9 (flow `08` included, no
`clearKeychain` step since BUG-019's fix). BUG-009, BUG-016 to BUG-019 in
`../docs/05-bug-tracker.md`. Not run on a device yet with spec `dev/docs/14-mobile-profile-spec.md`
delivery 2 (2026-12-24: delete, the no-profile banner, the map refresh): `profile.feature` (7
scenarios, "Meu perfil"), flows `09` (now from the banner), `10` (new) and `03` (now also "Meu
perfil"), and flows `01`, `02`, `07` and `08` with the banner on screen; expected counts then:
Detox Android 16 passed, 4 skipped; iOS 20/20; Maestro 11/11. Not run on a device yet with spec
`dev/docs/16-map-screen-usability-spec.md` (2026-12-25: large text, keyboard, empty search): two
new `@nearby-list` scenarios in `map-search.feature`, `large-text.feature` (2 scenarios) and flow
`11` (new); expected counts then: Detox Android 20 passed, 4 skipped; iOS 24/24; Maestro 12/12.

## Mobile E2E sign-in

The app shows "Entrar com GitHub" until it has a session (US-7), and every backend call and the
socket need a JWT. E2E runs therefore start the app **already signed in**, with a real session
token for a test backend:

1. **E2E build.** Built with `EXPO_PUBLIC_E2E=1`, the app reads a session token from its launch
   argument `e2eSessionToken` and stores it through the normal `services/session.js` path
   (`dev/mobile/src/services/e2eLaunchSession.js`, called once by `SessionProvider` before it
   restores the session). The rest of the app is unchanged: `GET /auth/me` checks the token, a
   refused token ends on the sign-in screen as usual.
   - Android: `MainActivity.onCreate` keeps the argument (`android/.../E2ELaunchArgs.kt`), from
     Maestro's string intent extra or Detox's `launchArgs` bundle extra, and the JS takes it once
     from the in-app native module `DevRadarE2ELaunchArgs` (`takeSessionToken()`, cleared when
     read). Only in an APK built with `EXPO_PUBLIC_E2E=1` (`BuildConfig.E2E_LAUNCH_ARGS`,
     `app/build.gradle`): otherwise the extra is never read and the module is not registered
     (`MainApplication.kt`). Not through the root component's initial props: React Native's dev
     build logs those (`Running "main" with {...}`) to logcat.
   - iOS: launch arguments arrive as `-e2eSessionToken <token>` process arguments, which iOS
     puts in NSUserDefaults; react-native's `Settings` reads them. No extra native module.
   - **Without the flag the hook is inert:** Expo inlines `EXPO_PUBLIC_*` at build time, so the JS
     check is `undefined !== '1'` in any other bundle and no launch argument is ever read; the
     Android side reads no extra either.
   - **Never in a release build, flag or not (QA-E2E-1):** the JS gate also needs `__DEV__`
     (false in every production bundle, even a stale one Gradle did not rebuild), and the Android
     release build type pins `BuildConfig.E2E_LAUNCH_ARGS` to false. The E2E runs use debug builds.
   - **Taken once:** on Android only on a fresh launch (`MainActivity` skips a re-created activity
     and a relaunch from Recents, both of which re-deliver the first intent, QA-E2E-2) and handed
     over once per process. On iOS the argument stays readable for the whole process, so a taken
     token's SHA-256 digest goes into the app's defaults (`e2eSessionTokenTaken`) and the same token
     is never taken again on that install, not even after a JS reload (QA-E2E-3). Launch with a
     newly minted token (Detox steps do) or clear the app's data (Maestro flows use `clearState`).
   - **Not adopted means signed out (QA-E2E-4):** a launch argument that is not a session token,
     or one secure storage refuses, removes the stored session and starts on the sign-in screen,
     never as whoever was signed in before. `dev/tests/mobile/services/e2eLaunchSession.test.js` and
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
3. Tokens are never printed by the harness or logged by the app, but **the test tools keep them
   readable**: Detox in its console (`SPAWN_CMD` lines with `--loglevel debug` or trace),
   `detox.log` and `detox.trace.json` (artifacts), in plain text, and base64-encoded (not
   encrypted) in the `am instrument` command line while it runs; Maestro in `~/.maestro/tests/<run>/` and its
   `maestro.log` (the `launchApp` command with its arguments). On iOS also the `xcrun simctl launch`
   command line (`ps`) while it runs, and the simulator's **debug-level** log: at each launch iOS
   itself logs `[com.apple.defaults:User Defaults] setting new value <token> for key
   e2eSessionToken` (the argument domain), so Detox's `device.log` artifacts (`--record-logs`,
   a `log stream --level debug`) hold it once per signed-in launch. Debug messages are not kept
   in the simulator's log store (`log show --debug` found none on 2026-12-08). The app itself
   logs neither the token nor, on iOS, anything but the digest marker. This is acceptable because every
   such token is signed with a secret generated for that run and held only in memory by the E2E
   backend, which is ephemeral (its own in-memory MongoDB, 127.0.0.1 only): once the run ends no
   server accepts it, and even during the run it opens nothing but that test backend (4-hour
   expiry as well). Still, do not attach those logs to public issues. Git ignores both folders
   Detox writes them to: `qa/reports/mobile/` (`npm run test:ci`) and Detox's default
   `qa/mobile-tests/artifacts/` (every other run, `--artifacts-location` not given; QA-IOS-1), so
   `git add -A` does not pick them up.

## Setup

```bash
(cd ../../dev/backend && npm ci)   # the E2E backend loads dev/backend's own modules
(cd ../../dev/mobile && npm ci)
(cd .. && npm ci)                  # qa workspace: detox, jest-cucumber, mongodb-memory-server, nock
```

Android: Android SDK (NDK 27.1, CMake 3.22.1) with the `Pixel_6a_API_34` AVD, and **JDK 17** for
Gradle and Maestro (e.g. `export JAVA_HOME=/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home`).
Not JDK 25 (Android Studio's current bundled JBR): the native modules' `configureCMake` tasks
fail on it with "WARNING: A restricted method in java.lang.System has been called" (the prefab
tool's JDK 24+ warning on stderr). Not JDK 11 either: Gradle 9 and Maestro need 17+.
Google Maps: `GOOGLE_MAPS_API_KEY` in the build's environment (never in a file); the Detox build
command defaults it to a placeholder, which shows a map without tiles. Without any key the map
screen crashes the app (BUG-016).
iOS: Xcode (26.3 used) with a simulator named `iPhone 17` (any other existing simulator, by its
name: `DETOX_IOS_DEVICE="iPhone 17 Pro"` or `"iPhone 17 (E2E)"`; the build's destination and
Detox's device query both select by that name; `xcrun simctl list devices available` lists
them), CocoaPods and applesimutils. If `xcode-select -p` is the Command
Line Tools, `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` in every shell
below (build, Detox, Maestro).

- **CocoaPods 1.16+ on Ruby 2.7 or newer** (3.x recommended), never macOS's system Ruby 2.6:
  Expo SDK 57's pod scripts (`expo-modules-autolinking/scripts/ios/precompiled_modules.rb`) use
  Ruby 2.7 methods (`filter_map`), and CocoaPods' current dependencies no longer install on 2.6.
  Use a Ruby from a version manager (rbenv, asdf, mise) or Homebrew's `ruby` (put its `bin` first
  in `PATH`), then `gem install cocoapods` (no `sudo`); Homebrew's `cocoapods` formula, which
  brings its own Ruby, works too. On an Intel Mac Homebrew may have no prebuilt bottles and build
  from source: read what it plans to install or upgrade before you confirm. `pod --version` and
  `ruby -v` in the shell you build from should show 1.16.x and 2.7+.
- **applesimutils** (`brew tap wix/brew && brew install applesimutils`; current Homebrew also asks
  you to `brew trust wix/brew`, a third-party tap, so whether to trust it is your call). Detox
  20.51.4 runs `applesimutils --list` on every iOS run to find the simulator (no scenario resets
  the Keychain any more, BUG-019 fixed). The location permission and position go through `xcrun simctl`
  (`privacy`, `location`), not applesimutils. Maestro does not need it.

`dev/mobile/ios/` is checked in (generated by `npx expo prebuild --platform ios`, Expo SDK 57); its
`Pods/` and `build/` are not: `cd ../../dev/mobile/ios && pod install` once per checkout (and after a
native dependency changes).

## Running (Android)

```bash
# 1. Metro with the E2E flag and the E2E backend URL (keep it running; a debug build loads its JS here).
#    After editing app code, restart it with --clear (npm run metro:e2e -- --clear): its file
#    watcher can miss edits under load and serve a stale bundle.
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

### Emulator settings

What the Detox steps do to the emulator (`e2e/support/app.js`, for every steps file), so a run does not depend on
its state: hide error/ANR dialogs (a "System UI isn't responding" dialog over the app made Detox
fail with `RootViewWithoutFocusException`), and set the device location through mock `gps` and
`network` test providers (`cmd location`, after allowing mock locations for the shell): the
emulator's `geo fix` only feeds GPS, and the app's balanced-accuracy request got no fix at all.

These are device-wide and the AVD is booted writable, so the steps record the original values
before the first change and restore them after the feature (QA-E2E-5). A run killed before that
(Ctrl+C, a crash) leaves them set; undo them by hand:

```bash
adb shell settings delete global hide_error_dialogs      # or put back the value you had
adb shell settings delete secure anr_show_background
adb shell cmd location providers remove-test-provider gps
adb shell cmd location providers remove-test-provider network
adb shell appops set com.android.shell android:mock_location default
adb shell appops write-settings                           # save it now: Android writes app-ops lazily
```

Run the last line before stopping the emulator: Android saves app-ops to disk with a delay, so an
emulator stopped right after the `appops set` boots with mock locations still allowed.

**Text size (`large-text.feature`, spec 16):** its steps set the largest text size before the
app's launch, Android `adb shell settings put system font_scale 2.0`, iOS
`xcrun simctl ui <udid> content_size accessibility-extra-extra-extra-large`, and put the recorded
original back in the feature's `afterAll` (also after a failed scenario). After a killed run, undo it
by hand: `adb shell settings put system font_scale 1.0` (or `settings delete system font_scale` if
it was unset), `xcrun simctl ui booted content_size large`. The steps log the measured banner, map
area and list heights (`[large-text <platform>] ...` lines) and check the spec's targets (banner at
most 40% of the map screen, at least 200 pt of list); with `--take-screenshots manual` (or `all`)
they also save `large-text-*` screenshots in Detox's artifacts for the PR. The map area is measured
by `map-overlay`, the view over the map holding the search form, the toggle, the error and the list;
the header title is `map-header-title` and "Meu perfil" says `profile-signed-in-as` ("Conectado como
<login>"): above font scale 1.3 the header has no `signed-in-username`.

**Markers on Android (BUG-017):** Google Maps draws markers and callouts itself, so their testIDs
are no views Detox or Maestro can find, and no marker showed with the placeholder key (BUG-016).
The `@markers` scenarios are skipped on Android (`E2E_ANDROID_MARKERS=1` runs them; `.detoxrc.js`
`forwardEnv` passes `DETOX_CONFIGURATION` to the steps) and the marker checks in flows `02` and
`07` run on iOS only.

**The list view (BUG-017 mitigation):** the map screen's "Ver lista" toggle (`nearby-list-toggle`,
top right below the search field) shows the same devs as rows, which are real views on both
platforms: `nearby-item-<_id>` (row), `nearby-item-name-<_id>`, `nearby-item-techs-<_id>`,
`nearby-item-profile-<_id>` (the only thing that opens the profile), `nearby-item-no-profile-<_id>`
(stale or invalid login), `nearby-list`, `nearby-list-empty` (also before any search). The
`@nearby-list` scenarios (Android and iOS) and the list checks in flows `02`, `07` and `08` use them.
Open the list before searching in a new flow: on iOS the keyboard stays open while typing (the
toggle is at the top, so it stays reachable, but rows low on the screen may be covered). Since spec
16 the app closes the keyboard itself when a search starts, from `search-button` or the keyboard's
search key (`returnKeyType="search"`: Detox `tapReturnKey()`, Maestro `pressKey: Enter`, flow `11`),
and a search with no tech in the field sends nothing and shows "Digite pelo menos uma tech para
buscar. Ex.: ReactJS" in `search-error`: type a tech before `search-button` in a new flow. On iOS a
row's details are one accessibility element, so Maestro matches its text by a regex that starts with
the name (`"E2E e2e-react-dev.*"`); Detox finds the inner testIDs on both platforms.

**"Meu perfil" (spec 14):** the header button `my-profile-button` opens the screen
`my-profile-screen`. Chips are `profile-tech-chip-<index>` (the text, hidden from screen readers)
and `profile-tech-remove-<index>` (the one accessible element, label "Remover <tech>"); the index
shifts after a removal, so check a chip's text or label with it. Maestro matches a chip by
"Remover <tech>" (the remove control's label, on both platforms). Other testIDs: `profile-tech-input`,
`profile-tech-add`, `profile-tech-count`, `profile-techs-error`, `profile-location-value`,
`profile-location-device`, `profile-location-map`, `profile-location-error`, `profile-save` (its
label is "Salvar", "Atualizar" or "Salvando…"), `profile-notice`, `profile-error`, and in edit mode
`profile-delete` ("Excluir meu perfil"), which opens `profile-delete-confirmation` with
`profile-delete-confirm` ("Confirmar exclusão", "Excluindo…" while deleting) and
`profile-delete-cancel` ("Cancelar"). The save and delete buttons may sit under the iOS keyboard:
Detox scrolls `my-profile-screen`, Maestro uses `scrollUntilVisible`. Back to the map: the system
back on Android, the header's back button on iOS (Maestro: `maestro/subflows/back-to-map.yaml`).
Scenarios reset the backend, then seed my profile through `/__test__/seed-dev` if needed
(`e2e/support/seed.js` `ownProfile`, `deleteOwnProfile`; Maestro `scripts/backend.js`
`ACTION: own-profile` / `no-own-profile`).

**No-profile banner (spec 14 AC-2):** without a profile the map screen shows `profile-banner`
("Você ainda não aparece para outros devs.") with `profile-banner-create` ("Criar perfil") and
`profile-banner-dismiss` ("Agora não"), once `GET /devs/me` answered at sign-in. It sits below the
map and the list (never over the search form, the toggle or the rows), so flows run as a user
without a profile (`01`, `02`, `07`, `08`) see it and are not affected. The iOS keyboard, open after
a search, may cover it: Detox checks it for existence, Maestro by its buttons and text (each an
accessibility element on iOS).

**Markers on iOS (BUG-018):** Apple Maps shows a marker's children (the avatar) and a callout's
content as real views, but with the new architecture the `Marker`/`Callout` components' own
testIDs (`marker-<_id>`, `callout-<_id>`) stay on React views outside the window. The tests find a
marker by its avatar, `avatar-<_id>` (`Main.js`), and tap a callout by its `callout-name`.

`npm run maestro` (`scripts/maestro.js`) starts the E2E backend, mints the session token and runs
`maestro test` with `MAESTRO_E2E_SESSION_TOKEN` and `MAESTRO_E2E_BACKEND_URL` in its environment
(Maestro exposes `MAESTRO_*` variables to flows; nothing on a command line). Flows launch signed
in through `maestro/subflows/launch-signed-in.yaml` and seed data with `maestro/scripts/backend.js`.

| Flow | Covers |
| --- | --- |
| `00-signed-out-screen` | no token: the real "Entrar com GitHub" screen, no map |
| `01-launch-and-map` | signed in, map at the device location, login in the header |
| `02-search-by-tech` | search "ReactJS" with seeded developers: no error; the marker on iOS only; the list rows (ReactJS dev only) on both |
| `03-permission-denied-no-crash` | location denied: message and retry, no crash; "Meu perfil" opens from the header and says the location is needed |
| `04-sign-in-cancelled` | "Entrar com GitHub", back out of the auth session: "Login cancelado" |
| `05-session-persists-and-sign-out` | relaunch without the argument stays signed in; "Sair" |
| `06-launch-argument-not-a-session` | a non-token argument is ignored; a refused token signs out |
| `07-live-new-dev` | a registration nearby while the map is open: no error; the live marker on iOS only; the live list row on both |
| `08-nearby-list-profile` | the list view before a search (empty text), then "ReactJS": the row's "Ver perfil" opens the Profile screen |
| `09-profile-register` | no profile: the banner's "Criar perfil", add "ReactJS" as a chip, "Salvar" with the device position ("Perfil criado"), back to the map: no banner, my own row after a "ReactJS" search |
| `10-profile-edit-delete` | seeded profile (ReactJS, Go): my row in the list, "Meu perfil", remove "Go", add "Rust", "Atualizar"; "Excluir meu perfil", "Confirmar exclusão" ("Perfil excluído", registration mode); back on the list: my row gone without a search, the banner back |
| `11-search-empty-and-keyboard` | the list view, "Buscar" with an empty field: "Digite pelo menos uma tech para buscar. Ex.: ReactJS", no search; then "ReactJS" and the keyboard's enter key: the row, whose "Ver perfil" opens the Profile screen with no `hideKeyboard` |
| `manual/sign-in-with-github.yaml` | the REAL GitHub sign-in (needs an OAuth App and a test account, not run by `npm run maestro`) |

## Running (iOS)

```bash
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer   # unless xcode-select is Xcode
(cd ../../dev/mobile/ios && pod install)    # once per checkout: Pods/ is not checked in

# 1. Metro with the E2E flag and the backend URL as the simulator sees it (http://127.0.0.1:3335:
#    the simulator shares the host's loopback). Restart it with --clear after app edits.
npm run metro:e2e:ios

# 2. The Debug simulator build (xcodebuild into dev/mobile/ios/build; about 14 min the first time
#    on an 8 GB Intel i5 under load, incremental builds are much faster). A Debug build loads its JS
#    from Metro, so EXPO_PUBLIC_E2E only has to reach Metro (step 1).
npm run build:ios
npx detox build-framework-cache            # first Detox run with this Xcode only

# 3a. Detox: E2E backend, boots the simulator (DETOX_IOS_DEVICE, default "iPhone 17"), runs every
#     scenario, @markers, @nearby-list and @large-text included.
npm run test:ios -- --headless
# 3b. Maestro (boot the simulator and install the app first, e.g. by a Detox run, or
#     xcrun simctl boot "iPhone 17" && xcrun simctl install booted ../../dev/mobile/ios/build/Build/Products/Debug-iphonesimulator/mobile.app)
npm run maestro -- --platform ios maestro/       # all flows (name them: any argument replaces the default); --device <udid> picks a simulator
```

What differs from Android, all handled by the steps and flows:

- **The Keychain outlives `clearState` and an uninstall, the session does not** (BUG-019, fixed
  2026-12-17): `expo-secure-store` keeps the session in the Keychain, which iOS does not delete
  with the app, but the app removes any stored session on the first launch after an install (an
  install marker in its document directory, which the uninstall does delete;
  `dev/docs/11-reinstall-sign-out-spec.md`). So a `clearState` launch (Maestro) or a `delete: true`
  launch (Detox) starts signed out, or signed in as the launch argument's user, with no Keychain
  reset: flows `00`/`04` and the Detox "without a session token" scenario no longer run
  `clearKeychain` / `device.clearKeychain()`. A relaunch without reinstalling (`clearState: false`,
  flow `05`) keeps the stored session, as on a device. See "Reinstall check" below.
- **`clearState` does clear the launch-token marker:** Maestro 2.8 implements it on iOS as
  terminate, `simctl uninstall`, `simctl install`, which removes the app's defaults with
  `e2eSessionTokenTaken` (and the install marker), so every flow can launch with the run's one token
  (checked 2026-12-08: `05` launched signed in with it after `04`). A launch argument is never
  persisted: the app's preferences plist only held the digest after a signed-in flow, and `05`'s
  relaunches without the argument use the stored session or stay signed out.
- **Permissions:** Maestro takes `inuse`/`never` for iOS location, `allow`/`deny` for Android
  (`subflows/launch-signed-in.yaml` picks per platform); both tools grant it with
  `simctl privacy` before the launch, so no system alert shows.
- **Keyboard:** Maestro cannot hide the iOS keyboard (`hideKeyboard` fails); flows `02`/`07` hide
  it on Android only, the search button stays reachable above it. Since spec 16 the app closes it
  when a search starts (flow `11` relies on that: `pressKey: Enter`, then a row's "Ver perfil").
- **Sign-in cancelled (`04`):** iOS first asks whether the app may use the backend's host to sign
  in; the flow answers "Cancel", which the app reports as "Login cancelado".
- **Live push (`07`, Detox live scenario):** the iOS app's WebSocket sends
  `Origin: http://127.0.0.1:3335`, the backend's own host, which its Socket.io `allowRequest`
  accepts (QA-MI2-1); the new marker arrived without a new search.

## Reinstall check

BUG-019 (spec `dev/docs/11-reinstall-sign-out-spec.md` section 6.2): deleting the app signs out,
even though the iOS Keychain keeps the stored token. A manual check on the simulator/emulator with
the E2E build installed (setup above):

```bash
# 1. Leave a session in the store: a flow that ends signed in
npm run maestro -- --platform ios maestro/01-launch-and-map.yaml
# 2. Delete and reinstall the app, then launch it WITHOUT a launch argument:
xcrun simctl terminate booted com.matmss.mobile
xcrun simctl uninstall booted com.matmss.mobile
xcrun simctl install booted ../../dev/mobile/ios/build/Build/Products/Debug-iphonesimulator/mobile.app
xcrun simctl launch booted com.matmss.mobile
```

Expected: "Entrar com GitHub" (AC-1, AC-7), also with the E2E backend stopped (before the fix the
old session went to `GET /auth/me`: signed in, or "Não foi possível falar com o servidor" with the
backend down). Sign in again or run a signed-in flow, relaunch with `xcrun simctl terminate` +
`launch`: still signed in (AC-3, also flow `05`). A fresh install launched with a token (every flow
using `subflows/launch-signed-in.yaml`: `clearState: true` plus the argument) starts signed in as
that token's user (AC-6). Android, the same path: `adb uninstall com.matmss.mobile`,
`adb install ../../dev/mobile/android/app/build/outputs/apk/debug/app-debug.apk`,
`adb shell am start -n com.matmss.mobile/.MainActivity` (AC-2; there the store went with the app
already). The unit tests cover the logic: `dev/tests/mobile/services/installCheck.test.js` and
`SessionContext.install.test.js`.

## QA unit tests

`npm run unit` runs `unit/` with dev/mobile's own Jest and `jest-expo` preset through
`unit/jest.config.js` (needs `npm ci` in dev/mobile only), which also pins `axios`,
`socket.io-client`, `react` and `react-test-renderer` to dev/mobile's copies. DEV's own mobile unit
tests are in `dev/tests/mobile/` (`npm test` in dev/mobile). A test that launches with a stored
session must mock the install marker as present (`jest.mock('expo-file-system/legacy', ...)`, as
`signOutRace`, `locationSettings` and `e2eLaunchReload` do): without it the launch is a first launch
after an install and the stored session is wiped (BUG-019 fix).

## Live marker updates

`new-dev` is covered on a device by `07-live-new-dev` and the Detox scenarios (iOS only for the
marker itself, BUG-017; the list row on both platforms). `dev-updated` and
`dev-deleted` are covered by Jest in `dev/tests/mobile` (`pages/Main.test.js`,
`services/devList.test.js`, `services/socket.test.js`); on a device they stay a manual check with
a second account changing its profile from the web app while the map is open.
