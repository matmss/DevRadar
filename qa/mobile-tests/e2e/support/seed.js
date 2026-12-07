/**
 * Test data for the Detox steps, over HTTP to the E2E backend (e2e-backend.js, started by
 * global-setup.js in Jest's main process; the steps run elsewhere, so they never share its
 * module state). Developers are seeded through the harness's `/__test__` routes, or registered
 * through the real POST /devs with a session token for another test user, which pushes `new-dev`
 * to the app's socket like any registration.
 */
const axios = require('axios');

const { HOST_API_URL, E2E_USER_LOGIN, DEVICE_LOCATION } = require('./e2e-config');

const http = axios.create({ baseURL: HOST_API_URL, timeout: 15000 });

// About 1.5 km north-east of the device: inside the 10 km search radius.
const NEARBY = { latitude: DEVICE_LOCATION.latitude + 0.01, longitude: DEVICE_LOCATION.longitude + 0.01 };

/** Deletes every developer. */
async function resetBackend() {
  await http.post('/__test__/reset');
}

/**
 * A session token for `login` (POST /__test__/session), signed with this run's secret.
 * @param {string} [login]
 * @returns {Promise<string>}
 */
async function sessionTokenFor(login = E2E_USER_LOGIN) {
  const { data } = await http.post('/__test__/session', { login });
  return data.token;
}

/**
 * A developer owned by the GitHub account of `login`, stored directly.
 * @param {{ login: string, techs: string[], latitude?: number, longitude?: number }} dev
 */
async function seedDeveloper({ login, techs, latitude = NEARBY.latitude, longitude = NEARBY.longitude }) {
  const { data } = await http.post('/__test__/session', { login });
  await http.post('/__test__/seed-dev', {
    github_username: login,
    github_id: data.github_id,
    name: `E2E ${login}`,
    techs: techs.join(','),
    latitude,
    longitude,
  });
}

/**
 * Registers `login` through the real POST /devs (signed in as that user).
 * @param {{ login: string, techs: string[], latitude?: number, longitude?: number }} dev
 * @returns {Promise<object>} the created developer
 */
async function registerDeveloperViaApi({ login, techs, latitude = NEARBY.latitude, longitude = NEARBY.longitude }) {
  const token = await sessionTokenFor(login);
  const { data } = await http.post(
    '/devs',
    { techs: techs.join(','), latitude, longitude },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return data;
}

/**
 * GET /search around the device, as the app's user: what the app's search should show.
 * @param {string[]} techs
 * @returns {Promise<object[]>}
 */
async function searchNearby(techs) {
  const token = await sessionTokenFor();
  const { data } = await http.get('/search', {
    params: { ...DEVICE_LOCATION, techs: techs.join(',') },
    headers: { Authorization: `Bearer ${token}` },
  });
  return data.devs;
}

module.exports = { NEARBY, resetBackend, sessionTokenFor, seedDeveloper, registerDeveloperViaApi, searchNearby };
