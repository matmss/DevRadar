/**
 * The test backend for mobile E2E runs (Detox and Maestro): the REAL DevRadar backend with an
 * ephemeral MongoDB, started in-process by the web suite's harness
 * (qa/web-tests/features/support/backend-server.js, reused, not copied), plus session tokens minted
 * for test GitHub users (auth-fixtures.js: the same claims as POST /auth/token issues).
 *
 * Differences from the web run:
 *  - its own port (e2e-config.js, 3335), so it can run next to a dev backend (3333) or the web
 *    harness (3334);
 *  - a JWT secret generated per run (never in code, never printed): a token a log shows is worthless
 *    once the run ends;
 *  - one more harness-only route, POST /__test__/session { login } -> { token, github_id }, so
 *    Detox steps and Maestro scripts (other processes) can register developers through the real
 *    POST /devs.
 *
 * It listens on 127.0.0.1 (BUG-013); see e2e-config.js deviceApiUrl() for the app's
 * EXPO_PUBLIC_API_URL. Needs `npm ci` in dev/backend and in qa/.
 */
const crypto = require('crypto');

const { startBackend, stopBackend } = require('../../../web-tests/features/support/backend-server');
const { harnessSessionToken, githubIdFor } = require('../../../web-tests/features/support/auth-fixtures');
const { E2E_BACKEND_PORT, HOST_API_URL, E2E_USER_LOGIN } = require('./e2e-config');

// Long enough for a slow emulator run, far shorter than the real 7 days.
const TOKEN_TTL_SECONDS = 4 * 3600;

// A GitHub login: what the harness's fake GitHub accepts.
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

let jwtSecret = null;

/**
 * A session token for `login`, signed with this run's secret. Valid only while this backend runs.
 * @param {string} [login]
 * @returns {string}
 */
function mintSessionToken(login = E2E_USER_LOGIN) {
  if (!jwtSecret) throw new Error('The E2E backend is not running');
  return harnessSessionToken(login, TOKEN_TTL_SECONDS, jwtSecret);
}

/** POST /__test__/session { login }: a session token for `login`, for clients in other processes. */
function sessionRoute(router) {
  router.post('/session', (req, res) => {
    const login = req.body && req.body.login;
    if (typeof login !== 'string' || !LOGIN.test(login)) {
      res.status(400).json({ error: 'login must be a GitHub login', code: 'request_invalid', details: [] });
      return;
    }
    res.json({ token: mintSessionToken(login), github_id: githubIdFor(login) });
  });
}

/**
 * Starts the backend on 127.0.0.1 (once per process).
 * @returns {Promise<{ hostApiUrl: string }>}
 */
async function startE2EBackend() {
  if (!jwtSecret) {
    jwtSecret = crypto.randomBytes(32).toString('hex');
    try {
      await startBackend(E2E_BACKEND_PORT, { jwtSecret, testRoutes: sessionRoute });
    } catch (err) {
      jwtSecret = null;
      throw err;
    }
  }
  return { hostApiUrl: HOST_API_URL };
}

async function stopE2EBackend() {
  if (!jwtSecret) return;
  jwtSecret = null;
  await stopBackend();
}

module.exports = { mintSessionToken, startE2EBackend, stopE2EBackend };
