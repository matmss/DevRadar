// Detox runs an E2E build of dev/mobile: built with EXPO_PUBLIC_E2E=1, so the app takes a session
// token from its launch arguments and starts signed in (dev/mobile/src/services/e2eLaunchSession.js).
// Its JS comes from Metro started by `npm run metro:e2e` (debug builds), pointed at the E2E backend
// that e2e/support/global-setup.js starts. See README.md "Mobile E2E sign-in".
//
// Timeouts and emulator boot flags can be raised from the environment on a loaded host (BUG-009):
//   DETOX_SETUP_TIMEOUT_MS   allocating and booting the device (default 300000)
//   DETOX_BOOT_ARGS          emulator flags (default "-no-boot-anim"; e.g. "-no-snapshot -no-boot-anim"
//                            for a cold boot)
//   DETOX_HEADLESS=1         no emulator window
//   DETOX_IOS_DEVICE         the iOS simulator's name (default "iPhone 17", Xcode 26's iOS 26
//                            runtime). It must be a simulator that exists: `xcrun simctl list devices
//                            available` lists them. Both the build (-destination name=, so only its
//                            architecture is compiled) and Detox (`device: { name }`, i.e.
//                            `applesimutils --list --byName`) pick it by name, never by device type,
//                            so a renamed or extra simulator such as "iPhone 17 (E2E)" works (QA-IOS-5).
// iOS needs Xcode, not the Command Line Tools: when `xcode-select -p` is not Xcode's Developer
// directory, export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer for every command
// (build, Detox, Maestro). Detox 20.51.4 also needs applesimutils (`brew tap wix/brew`, trusting
// the third-party tap, then `brew install applesimutils`): it runs `applesimutils --list` on every
// run to find the simulator. No scenario resets the Keychain any more (BUG-019 fixed: the app signs
// out on the first launch after an install). The location permission and position go through
// `xcrun simctl` (privacy / location), not applesimutils.
const IOS_DEVICE = process.env.DETOX_IOS_DEVICE || 'iPhone 17';

/** @type {Detox.DetoxConfig} */
module.exports = {
  testRunner: {
    args: { $0: 'jest', config: 'e2e/jest.config.js' },
    // Passes DETOX_CONFIGURATION to Jest: map-search.steps.js skips @markers scenarios on Android.
    forwardEnv: true,
    jest: { setupTimeout: Number(process.env.DETOX_SETUP_TIMEOUT_MS || 300000) },
  },
  apps: {
    'android.debug': {
      type: 'android.apk',
      binaryPath: '../../dev/mobile/android/app/build/outputs/apk/debug/app-debug.apk',
      testBinaryPath: '../../dev/mobile/android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk',
      // GOOGLE_MAPS_API_KEY: a real key shows map tiles; without one the map screen crashes the app
      // (BUG-016), so the E2E build falls back to a placeholder (a map without tiles).
      build:
        'cd ../../dev/mobile/android && EXPO_PUBLIC_E2E=1 GOOGLE_MAPS_API_KEY="${GOOGLE_MAPS_API_KEY:-e2e-placeholder-no-tiles}" ./gradlew assembleDebug assembleAndroidTest -DtestBuildType=debug',
    },
    'ios.debug': {
      type: 'ios.app',
      binaryPath: '../../dev/mobile/ios/build/Build/Products/Debug-iphonesimulator/mobile.app',
      // Pods first: `cd ../../dev/mobile/ios && pod install` (ios/Pods is not checked in).
      // A Debug build embeds no JS bundle: it loads its JS from Metro (`npm run metro:e2e:ios`), and
      // Metro's environment is what sets EXPO_PUBLIC_E2E. The variable here is harmless and has no
      // effect on the native build. (A Release build is no E2E build anyway: __DEV__ is false
      // there, and the launch token needs both.)
      build:
        `cd ../../dev/mobile && EXPO_PUBLIC_E2E=1 xcodebuild -workspace ios/mobile.xcworkspace -scheme mobile -configuration Debug -sdk iphonesimulator -destination "platform=iOS Simulator,name=${IOS_DEVICE}" -derivedDataPath ios/build COMPILER_INDEX_STORE_ENABLE=NO build`,
    },
  },
  devices: {
    simulator: { type: 'ios.simulator', device: { name: IOS_DEVICE } },
    emulator: {
      type: 'android.emulator',
      device: { avdName: 'Pixel_6a_API_34' },
      bootArgs: process.env.DETOX_BOOT_ARGS || '-no-boot-anim',
      headless: process.env.DETOX_HEADLESS === '1',
    },
  },
  configurations: {
    'ios.sim.debug': { device: 'simulator', app: 'ios.debug' },
    'android.emu.debug': { device: 'emulator', app: 'android.debug' },
  },
};
