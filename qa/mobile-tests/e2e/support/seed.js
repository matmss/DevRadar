/**
 * Test data for the Detox steps, over HTTP to the E2E backend (e2e-backend.js, started by
 * global-setup.js in Jest's main process; the steps run elsewhere, so they never share its
 * module state). Developers are seeded through the harness's `/__test__` routes, or registered
 * through the real POST /devs with a session token for another test user, which pushes `new-dev`
 * to the app's socket like any registration.
 */
const { Agent } = require('http');
const axios = require('axios');

const { HOST_API_URL, E2E_USER_LOGIN, DEVICE_LOCATION } = require('./e2e-config');

// A new connection for every request (spec 17 R10). Node's global agent keeps sockets alive. The
// harness backend runs in this same Jest process (one worker, in band), and app.js's adb/simctl
// helpers are execFileSync: launchSignedIn() blocks the event loop with up to seven adb calls,
// longer than the server's keep-alive (5 s + 1 s), then calls sessionTokenFor(). The agent handed
// out the idle socket, which the server closed on waking: `read ECONNRESET` (QA-DC-1, reproduced by
// unit/seedConnection.test.js). The app's own requests are not exposed: they come from another
// process (emulator, simulator), and Node answers what arrived during a block when it wakes
// (QA-DC-2, not reproducible, spec 17). No retry on purpose (R11): a harness write such as a
// registration is not safe to repeat blindly, and a retry would hide a crashed backend.
const http = axios.create({
  baseURL: HOST_API_URL,
  timeout: 15000,
  httpAgent: new Agent({ keepAlive: false }),
});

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
 * A developer displaced from its GitHub login, as the backend leaves one when GitHub gives the
 * login to another account: the placeholder login `_stale_<id>`, which is never a GitHub login, so
 * the app shows no profile link (dev/mobile/src/services/githubLogin.js). Stored as a legacy record
 * (no github_id) through /__test__/seed-dev, which cannot set `github_username_stale`; the app
 * treats the placeholder alone the same way.
 * @param {{ techs: string[], latitude?: number, longitude?: number }} dev
 * @returns {Promise<string>} its login
 */
async function seedDisplacedDeveloper({ techs, latitude = NEARBY.latitude, longitude = NEARBY.longitude }) {
  const login = '_stale_e2e0000000000000000000001';
  await http.post('/__test__/seed-dev', {
    github_username: login,
    name: 'E2E displaced dev',
    techs: techs.join(','),
    latitude,
    longitude,
  });
  return login;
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

/**
 * `login`'s own profile through the real GET /devs/me (what "Meu perfil" loads), or null when it
 * has none (404 dev_not_found).
 * @param {string} [login]
 * @returns {Promise<object | null>}
 */
async function ownProfile(login = E2E_USER_LOGIN) {
  const token = await sessionTokenFor(login);
  try {
    const { data } = await http.get('/devs/me', { headers: { Authorization: `Bearer ${token}` } });
    return data;
  } catch (err) {
    if (err.response && err.response.status === 404 && err.response.data && err.response.data.code === 'dev_not_found') return null;
    throw err;
  }
}

/**
 * Deletes `login`'s own profile through the real DELETE /devs/me, as another device would.
 * @param {string} [login]
 */
async function deleteOwnProfile(login = E2E_USER_LOGIN) {
  const token = await sessionTokenFor(login);
  await http.delete('/devs/me', { headers: { Authorization: `Bearer ${token}` } });
}

module.exports = {
  NEARBY,
  resetBackend,
  sessionTokenFor,
  seedDeveloper,
  seedDisplacedDeveloper,
  registerDeveloperViaApi,
  searchNearby,
  ownProfile,
  deleteOwnProfile,
};
