#!/usr/bin/env node
/**
 * Starts Metro for an E2E run: `npx expo start` in dev/mobile with
 *   EXPO_PUBLIC_E2E=1                 the app accepts a session token from its launch arguments
 *                                     (dev/mobile/src/services/e2eLaunchSession.js)
 *   EXPO_PUBLIC_API_URL=<E2E backend> as the device reaches it (e2e/support/e2e-config.js)
 * A debug build loads its JS from this Metro, so these values are what the app runs with. The APK
 * itself must be built with EXPO_PUBLIC_E2E=1 too (`npm run build:android` does), or Android never
 * hands the launch argument to JS.
 *
 * Usage: node scripts/metro-e2e.js [android|ios]   (default android)
 * Extra arguments after the platform go to `expo start` (e.g. --clear).
 */
const path = require('path');
const { spawn } = require('child_process');

const { deviceApiUrl } = require('../e2e/support/e2e-config');

const MOBILE_DIR = path.join(__dirname, '../../../dev/mobile');

const [platform = 'android', ...expoArgs] = process.argv.slice(2);
if (platform !== 'android' && platform !== 'ios') {
  console.error(`Unknown platform "${platform}": use android or ios.`);
  process.exit(2);
}

const apiUrl = deviceApiUrl(platform);
console.log(`Metro for E2E (${platform}): EXPO_PUBLIC_E2E=1, EXPO_PUBLIC_API_URL=${apiUrl}`);

const child = spawn('npx', ['expo', 'start', '--port', '8081', ...expoArgs], {
  cwd: MOBILE_DIR,
  stdio: 'inherit',
  env: { ...process.env, EXPO_PUBLIC_E2E: '1', EXPO_PUBLIC_API_URL: apiUrl, CI: process.env.CI || '1' },
});

['SIGINT', 'SIGTERM'].forEach((signal) => process.on(signal, () => child.kill(signal)));
child.on('exit', (code, signal) => process.exit(signal ? 1 : code));
