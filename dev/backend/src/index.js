// The backend process: checks the configuration, builds the server (app.js), connects to MongoDB
// (retrying the first connection, dev/docs/10-startup-mongo-retry-spec.md), and only then listens.
// It is the only place that installs signal handlers: SIGTERM and SIGINT start the graceful
// shutdown (shutdown.js, dev/docs/09-graceful-shutdown-spec.md), whatever the phase. The test
// harnesses build servers with createServer() and never run this file (startup-retry.feature and
// graceful-shutdown.feature run it as a child process).
require('dotenv').config();

const mongoose = require('mongoose');

const { createServer } = require('./app');
const { assertAuthConfig } = require('./config/auth');
const Dev = require('./models/Dev');
const AuthOneTime = require('./models/AuthOneTime');
const RateLimit = require('./models/RateLimit');
const AccountLease = require('./models/AccountLease');
const { parsePort } = require('./config/port');
const { shutdownTimings } = require('./config/shutdown');
const { createShutdown } = require('./shutdown');
const { connectWithRetry, isAbortError, describeError } = require('./utils/connectWithRetry');

if (!process.env.MONGO_URI) {
  throw new Error('Missing MONGO_URI environment variable. Copy .env.example to .env and fill it in.');
}

// In production, refuses to start without GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and JWT_SECRET.
// Also warns (without printing values) about settings that are ignored, e.g. MOBILE_APP_SCHEME.
assertAuthConfig();

// Checked before the first MongoDB attempt: a bad PORT fails at once, with one line.
let PORT;
try {
  PORT = parsePort(process.env.PORT);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

// The graceful shutdown timings (SHUTDOWN_DRAIN_DELAY_MS, SHUTDOWN_REQUEST_WAIT_MS,
// SHUTDOWN_TIMEOUT_MS; config/shutdown.js): an invalid value falls back to its default, and a
// ceiling below the sum of the steps' bounds is raised to it, each with one warning line.
const { timings: shutdownTimingsMs, warnings: shutdownWarnings } = shutdownTimings(process.env);
shutdownWarnings.forEach((warning) => console.warn(`Shutdown configuration warning: ${warning}`));

// Express app (CORS, JSON body, routes, error handler) plus the HTTP server Socket.io shares.
// Once listening (so connected to MongoDB, below), the server tails the live push bus, the capped
// collection `dev_events` (multi-instance PR2, services/devEventBus.js): created capped on first
// use; a non-capped one is logged and this instance runs with local pushes only.
const { server, context } = createServer();

// Builds the Dev indexes (models/Dev.js): the partial unique github_id index (one dev per GitHub
// account; legacy devs without an id are not in it, so it always builds and no document is
// touched: no migration, US-8) and the unique case-insensitive github_username index. Existing
// legacy duplicates (same login in different letter case) make the login index fail: the server
// still runs and mongoose still builds the other indexes, but then two devs could share a login.
// Logged so it gets fixed.
Dev.init().catch((err) => {
  // A build cut short by the graceful shutdown closing the connection is not a failure: the next
  // start builds the index again (createIndex is idempotent).
  if (context.isShuttingDown()) return;
  console.error(
    'Could not build the Dev indexes. If this is a duplicate key error, merge the developers '
    + 'whose github_username differs only in letter case, then restart:',
    err.message
  );
});

// The shared sign-in and rate-limit collections (multi-instance PR1) and the account leases (PR3):
// only their TTL indexes, which clean up expired documents (expiry itself is checked on every read
// or acquire, by MongoDB's clock, so correctness never waits for them). createIndex is idempotent,
// so any number of instances can start at once. A failure only means expired documents are not
// removed: logged, the server keeps running.
Promise.all([AuthOneTime.init(), RateLimit.init(), AccountLease.init()]).catch((err) => {
  if (context.isShuttingDown()) return; // cut short by the shutdown, as above
  console.error('Could not build the auth_one_time / rate_limits / account_leases TTL indexes:', err.message);
});

// Both index builds above wait for the connection (mongoose queues them, with no timeout, across
// failed attempts) and run once it opens.

// The first MongoDB connection (dev/docs/10-startup-mongo-retry-spec.md): transient errors
// (unreachable, DNS, server selection) are retried without limit with backoff, one warn line per
// attempt; bad credentials, a malformed URI or an unknown error log one line and exit 1. Nothing
// listens until it succeeds: the port refuses connections, so a load balancer sees the instance
// as down, and "Server listening" means MongoDB is connected (not that its user is authorized:
// a server with access control and no credentials in MONGO_URI connects, and then its operations
// fail). After that, the driver reconnects by itself.
//
// `startup` stops the retrying: a shutdown before the first connection (graceful shutdown, PR6,
// dev/docs/09-graceful-shutdown-spec.md rule 8) calls startup.abort(), and then nothing listens.
const startup = new AbortController();

// Graceful shutdown (PR6, shutdown.js): the first SIGTERM or SIGINT makes GET /readyz 503, waits
// SHUTDOWN_DRAIN_DELAY_MS (not for SIGINT), closes the listener, waits for requests and running
// profile writes (SHUTDOWN_REQUEST_WAIT_MS), disconnects the sockets (clients reconnect elsewhere),
// waits for the last bus events and lease hand-backs, closes the context and the MongoDB connection,
// and exits 0 (1 if a wait was cut short), within SHUTDOWN_TIMEOUT_MS. A second signal exits 1 at
// once. Before the first MongoDB connection it aborts the retry: nothing listens, nothing to drain.
createShutdown({ server, context, mongoose, startup, signals: process, timings: shutdownTimingsMs });

connectWithRetry({
  uri: process.env.MONGO_URI,
  connect: (uri) => mongoose.connect(uri),
  signal: startup.signal,
}).then(
  () => {
    if (startup.signal.aborted) return;
    // A listen error (EADDRINUSE, EACCES) can only show up now: one line and exit 1, no stack.
    const onListenError = (err) => {
      console.error(
        `Could not listen on port ${PORT} (${describeError(err)}). `
        + 'Check PORT and that no other process uses it.'
      );
      process.exit(1);
    };
    server.once('error', onListenError);
    server.listen(PORT, () => {
      server.removeListener('error', onListenError);
      console.log(`Server listening on port ${PORT}`);
    });
  },
  (err) => {
    if (isAbortError(err)) return; // stopped on purpose: the shutdown decides how to exit
    process.exit(1);
  }
);
