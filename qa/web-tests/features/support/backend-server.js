/**
 * Boots the REAL DevRadar backend (dev/backend/src/routes + dev/backend/src/websocket, backed by
 * an ephemeral mongodb-memory-server) in-process, so the @integration web scenarios drive
 * the actual HTTP contract end to end instead of Playwright `page.route` mocks. Mirrors the
 * pattern already established in qa/backend-tests/features/support/testApp.js + hooks.js.
 *
 * Two things are intentionally still test doubles, both for reasons unrelated to "removing
 * web mocks":
 *  - GitHub is faked — it's third-party and out of this repo's control, same call
 *    qa/backend-tests makes (see its features/support/github-mock.js). Its server-side OAuth
 *    endpoints are stubbed here with `nock` (stubGithubApi); the browser's visit to GitHub's
 *    authorize page is faked in the step definitions (Playwright context.route).
 *  - `/__test__/*` routes below exist only in this harness (never touch dev/backend/src) so
 *    scenarios can reset/seed data over HTTP instead of opening a second, cross-process
 *    Mongo connection from the Playwright worker that runs the step definitions.
 *
 * The app itself comes from dev/backend/src/app.js's createServer(), the same function
 * index.js uses, so middleware order (trust proxy, CORS, JSON body, routes, error handler)
 * matches production; the `/__test__` router is mounted through its `beforeRoutes` hook.
 */
const express = require('express');
const nock = require('nock');
const { MongoMemoryServer } = require('mongodb-memory-server');

// Must be the SAME mongoose instance dev/backend/src/models/Dev.js uses — mongoose's connection
// is a module-level singleton, so connecting a different copy leaves the app's models
// pointed at an unconnected instance and every query hangs. See
// qa/backend-tests/features/support/hooks.js for the identical constraint.
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const { createServer } = require('../../../../dev/backend/src/app');
const Dev = require('../../../../dev/backend/src/models/Dev');
const AuthOneTime = require('../../../../dev/backend/src/models/AuthOneTime');
const RateLimit = require('../../../../dev/backend/src/models/RateLimit');
const {
  TEST_JWT_SECRET,
  FAKE_CODE_PREFIX,
  FAKE_ACCESS_TOKEN_PREFIX,
  GITHUB_DOWN_CODE,
  githubUserFixture,
} = require('./auth-fixtures');

let mongod;
let server;
let context;
// Every client socket, so stopBackend can close the ones a client never closes (a mobile app's
// Socket.io WebSocket keeps server.close() waiting forever).
const openSockets = new Set();

// The harness backend listens on 127.0.0.1 and every client (the browser through
// VITE_API_URL, the steps' fetch calls, the GitHub callback) dials 127.0.0.1, never
// "localhost". A server listening without a host binds the wildcard "::", and on macOS another
// process can still bind 127.0.0.1 (or ::1) on the same port and receive the traffic meant for
// it; "localhost" may also resolve to ::1. That caused one-off foreign answers under load (QA
// re-check of auth slice 6, see qa/docs/05-bug-tracker.md BUG-013). Bound on 127.0.0.1 itself,
// 127.0.0.1 traffic can't be taken over: another 127.0.0.1 binder gets EADDRINUSE. A wildcard
// "::" listener can still bind the same port and answers ::1/"localhost" (macOS), so clients
// dial 127.0.0.1 only. The Vite dev server runs on 127.0.0.1:3000 for the same reason
// (dev/web/vite.config.js, server.host + strictPort).
const LOOPBACK = '127.0.0.1';

/**
 * Auth configuration for the harness backend (dev/backend/src/config/auth.js reads env at
 * request time). Set before the app is built. The GitHub credentials are dummies: GitHub is
 * faked. CORS_ORIGINS is the Vite dev server, so it is also the allowed sign-in redirect origin.
 * @param {number} port - the harness backend port
 * @param {{ jwtSecret: string }} options
 */
function applyTestAuthEnv(port, { jwtSecret }) {
  process.env.GITHUB_CLIENT_ID = 'web-test-client-id';
  process.env.GITHUB_CLIENT_SECRET = 'web-test-client-secret';
  process.env.GITHUB_CALLBACK_URL = `http://${LOOPBACK}:${port}/auth/github/callback`;
  process.env.JWT_SECRET = jwtSecret;
  process.env.CORS_ORIGINS = 'http://127.0.0.1:3000';
  // Every scenario signs in (3 sign-in requests) and reloads (GET /auth/me), from one IP.
  process.env.AUTH_RATE_LIMIT_MAX = '100000';
  process.env.AUTH_SESSION_RATE_LIMIT_MAX = '100000';
  // One login (e.g. gaearon) updates and deletes across many scenarios in one backend process.
  process.env.PROFILE_RATE_LIMIT_MAX = '100000';
  delete process.env.TRUST_PROXY;
}

/**
 * Fakes GitHub's server-side OAuth endpoints. The browser side (github.com/login/oauth/authorize)
 * is faked per scenario in the step definitions with Playwright's context.route(), which sends
 * the browser back to the backend callback with code "fake-code-<login>". Here:
 *  - POST https://github.com/login/oauth/access_token turns that code into "gho_fake_<login>"
 *    (500 for GITHUB_DOWN_CODE);
 *  - GET https://api.github.com/user answers the fixture profile for that access token.
 * Nothing fakes GET https://api.github.com/users/*: registration must not call it, and with
 * net connect disabled such a call would fail the registration.
 */
function stubGithubApi() {
  nock.disableNetConnect();
  nock.enableNetConnect((host) => host.includes('127.0.0.1') || host.includes('localhost'));

  nock('https://github.com')
    .persist()
    .post('/login/oauth/access_token')
    .reply((uri, body) => {
      const { code } = typeof body === 'string' ? JSON.parse(body) : body;
      if (code === GITHUB_DOWN_CODE) return [500, 'Internal Server Error'];
      if (typeof code !== 'string' || !code.startsWith(FAKE_CODE_PREFIX)) {
        return [200, { error: 'bad_verification_code' }];
      }
      const login = code.slice(FAKE_CODE_PREFIX.length);
      return [200, { access_token: `${FAKE_ACCESS_TOKEN_PREFIX}${login}`, token_type: 'bearer', scope: '' }];
    });

  nock('https://api.github.com')
    .persist()
    .get('/user')
    .reply(function reply() {
      const authorization = String(this.req.headers.authorization || '');
      const prefix = `Bearer ${FAKE_ACCESS_TOKEN_PREFIX}`;
      if (!authorization.startsWith(prefix)) return [401, { message: 'Bad credentials' }];
      return [200, githubUserFixture(authorization.slice(prefix.length))];
    });
}

/**
 * @param {(router: import('express').Router) => void} [addRoutes] - more `/__test__` routes from
 *   another harness (the mobile E2E one), added after these
 */
function testRoutes(addRoutes) {
  const router = express.Router();

  router.post('/reset', async (req, res) => {
    await Dev.deleteMany({});
    res.sendStatus(204);
  });

  router.post('/seed', async (req, res) => {
    const count = Number(req.body.count || 0);
    const docs = Array.from({ length: count }, (_, i) => ({
      github_username: `seed-dev-${Date.now()}-${i}`,
      name: `Seed Dev ${i}`,
      avatar_url: 'https://avatars.githubusercontent.com/u/0?v=4',
      bio: 'Seeded for an @integration scenario',
      techs: ['ReactJS'],
      location: { type: 'Point', coordinates: [-46.6333, -23.5505] },
    }));
    await Dev.insertMany(docs);
    res.sendStatus(204);
  });

  // One specific developer, as a legacy (pre-sign-in) record would look: e.g. the signed-in
  // user's own profile for the update/delete scenarios (auth slice 5), in any letter case. With
  // `github_id`, a developer owned by that GitHub account instead (auth slice 6); `name` defaults
  // to the login. `avatar_url` defaults to one that carries no GitHub id (u/0), so the claim
  // guard (dev/docs/05-claim-guard-spec.md) only applies when a scenario passes a real one.
  router.post('/seed-dev', async (req, res) => {
    const { github_username, github_id, name, avatar_url, techs, latitude, longitude } = req.body;
    await Dev.create({
      ...(github_id === undefined ? {} : { github_id }),
      github_username,
      name: name || github_username,
      avatar_url: avatar_url || 'https://avatars.githubusercontent.com/u/0?v=4',
      bio: 'Seeded for an @integration scenario',
      techs: String(techs).split(',').map((tech) => tech.trim()),
      location: { type: 'Point', coordinates: [Number(longitude), Number(latitude)] },
    });
    res.sendStatus(204);
  });

  if (addRoutes) addRoutes(router);
  return router;
}

/**
 * Starts the harness backend on 127.0.0.1:`port`. The web suite calls it with the port only.
 * @param {number} port
 * @param {{ jwtSecret?: string, testRoutes?: (router: import('express').Router) => void }} [options]
 *   - `jwtSecret`: the backend's JWT_SECRET (default TEST_JWT_SECRET, which the web steps sign with)
 *   - `testRoutes`: adds harness-only `/__test__` routes (qa/mobile-tests/e2e/support/e2e-backend.js)
 */
async function startBackend(port, { jwtSecret = TEST_JWT_SECRET, testRoutes: addTestRoutes } = {}) {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  // Unique case-insensitive github_username index, and the TTL indexes of the shared sign-in and
  // rate-limit collections (auth_one_time, rate_limits), as index.js builds them at startup.
  // Those two collections are not emptied per scenario (POST /__test__/reset empties devs only),
  // as their in-memory predecessors were not: the limits are raised far out of reach below, and
  // states and codes are single use and expire.
  await Promise.all([Dev.init(), AuthOneTime.init(), RateLimit.init()]);
  applyTestAuthEnv(port, { jwtSecret });
  stubGithubApi();

  // Listening also starts the context's live push bus tailer (dev_events, multi-instance PR2;
  // a single instance here, so it only ever skips its own events). Closed in stopBackend.
  ({ server, context } = createServer({
    beforeRoutes: (app) => app.use('/__test__', testRoutes(addTestRoutes)),
  }));

  // On 127.0.0.1 explicitly, the address every client here dials (see LOOPBACK above).
  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK, resolve);
  });
}

async function stopBackend() {
  // Stops the bus tailer and drains queued bus writes before MongoDB goes away.
  if (context) await context.close();
  if (server) {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of openSockets) socket.destroy();
    await closed;
  }
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  if (mongod) await mongod.stop();
  nock.cleanAll();
  nock.enableNetConnect();
}

module.exports = { startBackend, stopBackend };
