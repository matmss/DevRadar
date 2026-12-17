// Builds the Express app. Shared by index.js and the test harnesses
// (qa/backend-tests/features/support/testApp.js, qa/web-tests/features/support/backend-server.js),
// so middleware order cannot drift between production and tests.
//
// Each createApp()/createServer() call builds its own server context (serverContext.js): its own
// sockets and local write queue. Two servers in one process share only MongoDB, which since
// multi-instance PR1 holds the OAuth state, the sign-in codes and the rate-limit counters (so
// every instance sees the same ones), since PR2 the live push bus (`dev_events`, so a push made
// on one instance reaches the matching sockets of all) and since PR3 the account leases
// (`account_leases`, so one account's writes are serialized across instances), plus
// config/auth.js's per-process fallback JWT secret when JWT_SECRET is unset outside production
// (the deliberate exception; separate processes need one JWT_SECRET).
const express = require('express');
const cors = require('cors');
const http = require('http');

const { createRoutes } = require('./routes');
const { createServerContext } = require('./serverContext');
const { corsOptions } = require('./config/cors');
const { trustProxySetting } = require('./config/proxy');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');

/**
 * @typedef {{
 *   beforeRoutes?: (app: import('express').Express) => void,
 *   context?: import('./serverContext').ServerContext,
 * }} AppOptions
 *   `beforeRoutes` mounts extra routers after body parsing and before the API routes (test
 *   harnesses use it for seed/reset endpoints). The error handler still comes last.
 *   `context`: the server context to wire the routes to; default: a fresh one.
 */

/**
 * @param {AppOptions} [options]
 * @returns {import('express').Express} with its context in `app.locals.context`
 */
function createApp({ beforeRoutes, context = createServerContext() } = {}) {
  const app = express();
  app.locals.context = context;
  app.set('trust proxy', trustProxySetting());

  app.use(cors(corsOptions));
  app.use(express.json());
  if (beforeRoutes) beforeRoutes(app);
  app.use(createRoutes(context));
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

/**
 * Creates the app plus the HTTP server Socket.io shares (not listening yet), around one fresh
 * server context. The context receives other instances' live events while the server listens:
 * it starts tailing the push bus on `listening` (no socket can connect before) and stops on
 * `close` (call `context.close()` to also wait for it), unless a graceful shutdown is under way
 * (`context.beginShutdown()`, shutdown.js): that sequence closes the context itself, after the last
 * writes' bus events. GET /readyz answers 503 until that start (services/health.js). No signal
 * handler is installed here: index.js installs them (shutdown.js), the test harnesses do not.
 * @param {{ beforeRoutes?: (app: import('express').Express) => void }
 *   & import('./serverContext').ServerContextOptions} [options] - `eventBus`, `accountLeases`,
 *   `health`: serverContext.js options
 * @returns {{ app: import('express').Express, server: import('http').Server,
 *   context: import('./serverContext').ServerContext }}
 */
function createServer({ beforeRoutes, eventBus, accountLeases, health } = {}) {
  const context = createServerContext({ eventBus, accountLeases, health });
  const app = createApp({ beforeRoutes, context });
  const server = http.Server(app);
  // The Socket.io own-origin check trusts X-Forwarded-Host exactly when Express does (TRUST_PROXY).
  context.realtime.attach(server, { trustProxy: app.get('trust proxy fn') });
  server.on('listening', () => context.start());
  server.on('close', () => {
    if (!context.isShuttingDown()) context.close();
  });
  return { app, server, context };
}

module.exports = { createApp, createServer };
