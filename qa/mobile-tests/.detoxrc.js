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
      build:
        "cd ../../dev/mobile && EXPO_PUBLIC_E2E=1 xcodebuild -workspace ios/mobile.xcworkspace -scheme mobile -configuration Debug -sdk iphonesimulator -derivedDataPath ios/build",
    },
  },
  devices: {
    simulator: { type: 'ios.simulator', device: { type: 'iPhone 15' } },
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
