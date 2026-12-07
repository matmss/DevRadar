// Shared by the E2E backend (e2e-backend.js) and the clients that talk to it from other processes
// (Detox steps, scripts/maestro.js): no dependency beyond Node, so a step never loads the backend.

const E2E_BACKEND_PORT = Number(process.env.E2E_BACKEND_PORT || 3335);

// Where the test runner (on the host) reaches the backend. It listens on 127.0.0.1 only (BUG-013).
const HOST_API_URL = `http://127.0.0.1:${E2E_BACKEND_PORT}`;

// The signed-in test user the app is launched as, and the device position every flow sets
// (Sao Paulo, as the rest of the mobile scenarios). Seeded developers sit within 10 km of it.
const E2E_USER_LOGIN = 'e2e-mobile-user';
const DEVICE_LOCATION = { latitude: -23.5505, longitude: -46.6333 };

// The launch argument the app reads in an E2E build (dev/mobile/src/services/e2eLaunchSession.js).
const E2E_TOKEN_ARG = 'e2eSessionToken';

/**
 * The backend URL as the app on a device sees it: the Android emulator reaches the host's loopback
 * as 10.0.2.2, the iOS simulator shares the host's network. A physical device needs the host's LAN
 * address and a backend listening on it (not supported by this harness).
 * @param {'android' | 'ios'} platform
 * @returns {string}
 */
function deviceApiUrl(platform) {
  return platform === 'ios' ? HOST_API_URL : `http://10.0.2.2:${E2E_BACKEND_PORT}`;
}

module.exports = { E2E_BACKEND_PORT, HOST_API_URL, E2E_USER_LOGIN, DEVICE_LOCATION, E2E_TOKEN_ARG, deviceApiUrl };
