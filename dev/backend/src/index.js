require('dotenv').config();

const mongoose = require('mongoose');

const { createServer } = require('./app');
const { assertAuthConfig } = require('./config/auth');
const Dev = require('./models/Dev');
const AuthOneTime = require('./models/AuthOneTime');
const RateLimit = require('./models/RateLimit');
const AccountLease = require('./models/AccountLease');
const { connectWithRetry } = require('./utils/connectWithRetry');

if (!process.env.MONGO_URI) {
  throw new Error('Missing MONGO_URI environment variable. Copy .env.example to .env and fill it in.');
}

// In production, refuses to start without GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and JWT_SECRET.
// Also warns (without printing values) about settings that are ignored, e.g. MOBILE_APP_SCHEME.
assertAuthConfig();

// Express app (CORS, JSON body, routes, error handler) plus the HTTP server Socket.io shares.
// Once listening (so connected to MongoDB, below), the server tails the live push bus, the capped
// collection `dev_events` (multi-instance PR2, services/devEventBus.js): created capped on first
// use; a non-capped one is logged and this instance runs with local pushes only.
const { server } = createServer();

// Builds the Dev indexes (models/Dev.js): the partial unique github_id index (one dev per GitHub
// account; legacy devs without an id are not in it, so it always builds and no document is
// touched: no migration, US-8) and the unique case-insensitive github_username index. Existing
// legacy duplicates (same login in different letter case) make the login index fail: the server
// still runs and mongoose still builds the other indexes, but then two devs could share a login.
// Logged so it gets fixed.
Dev.init().catch((err) => {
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
  console.error('Could not build the auth_one_time / rate_limits / account_leases TTL indexes:', err.message);
});

// Both index builds above wait for the connection (mongoose queues them, with no timeout, across
// failed attempts) and run once it opens.

// The first MongoDB connection (dev/docs/10-startup-mongo-retry-spec.md): transient errors
// (unreachable, DNS, server selection) are retried without limit with backoff, one warn line per
// attempt; bad credentials, a malformed URI or an unknown error log one line and exit 1. Nothing
// listens until it succeeds: the port refuses connections, so a load balancer sees the instance
// as down, and "Server listening" means MongoDB is connected. After that, the driver reconnects
// by itself.
const PORT = process.env.PORT || 3333;
connectWithRetry({ uri: process.env.MONGO_URI, connect: (uri) => mongoose.connect(uri) }).then(
  () => {
    server.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
  },
  () => {
    process.exit(1);
  }
);
