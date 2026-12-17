// Everything a backend server instance keeps in memory, in one object built per server
// (app.js createApp/createServer). Nothing here is a module-level singleton, so two servers built
// in one process (the multi-instance test harness) share nothing but MongoDB, with one deliberate
// exception: config/auth.js's fallback JWT secret (random per process when JWT_SECRET is unset
// outside production), which every server in the process signs with. Separate processes need one
// JWT_SECRET, or a token from one is token_invalid on another.
//
// Each piece is the seam for one multi-instance phase:
//   realtime         Socket.io server + its `connections` (websocket.js), per instance: each
//                    instance matches its own sockets with isNearby + techs.
//   bus              the cross-instance push bus (services/devEventBus.js). Shared since PR2:
//                    every instance appends its live events to the MongoDB capped collection
//                    `dev_events` and tails it for the other instances' events. Tailing starts
//                    when the HTTP server listens (app.js) and stops with close().
//   events           the announcer (services/devEvents.js): pushes to this instance's sockets
//                    through `realtime`, then publishes to `bus`; events from other instances
//                    arrive through `bus` and are pushed to this instance's matching sockets.
//   signInStores     the OAuth `state` and the one-time sign-in codes. Shared since PR1: the
//                    objects are per instance, their data lives in MongoDB (`auth_one_time`,
//                    utils/sharedOneTimeStore.js), so every instance sees the same values.
//   rateLimits       the three limiters (middleware/rateLimit.js). Shared since PR1: their
//                    counters live in MongoDB (`rate_limits`, middleware/mongoRateLimitStore.js);
//                    reset() clears them for every instance.
//   writesByAccount  the per-account write lock behind services/devOwnership.js
//                    inAccountOrder/inLoginOrder: the local FIFO queue (utils/keyedQueue.js), per
//                    instance, and under it (its `hold`) `accountLeases`.
//   accountLeases    shared since PR3: a lease per account key in MongoDB (`account_leases`,
//                    utils/accountLeases.js), taken by the task at the head of the local queue, so
//                    one account's writes are serialized across every instance (not in arrival
//                    order across instances; a live waiter gets the next turn). It releases only
//                    once the bus publishes the task made have settled (`publishes`,
//                    utils/publishTracker.js; the answer does not wait; the next local write of
//                    the account carries the lease over meanwhile, unless another instance
//                    waits), and leaves a watermark (the last event's bus id) that the next
//                    holder's local pushes wait for (`bus` whenPushed; past that wait, older bus
//                    events of the account are dropped here, `events` asks isSuperseded), so one
//                    account's events follow its database order on every instance, bounded
//                    (dev/docs/00-architecture.md "Account leases").
//   ownership        devOwnership's queued/announcing operations, bound to `writesByAccount` and
//                    `events`.
//   health           liveness and readiness (PR5, services/health.js, GET /healthz and
//                    GET /readyz): per instance, from `bus`'s state, the MongoDB connection and
//                    this instance's start and draining flags. beginDraining() makes /readyz 503
//                    for good; the graceful shutdown (PR6, shutdown.js) calls it, through
//                    beginShutdown(), as its first step.
// Shutdown (PR6, shutdown.js, dev/docs/09-graceful-shutdown-spec.md): beginShutdown() drains and
// hands the close over to the shutdown sequence, which closes this context itself (close(), its
// step 7) only after the last writes' bus events and lease hand-backs (step 6). From then on the
// HTTP server's `close` event no longer calls close() (app.js), so it cannot release the leases
// ahead of those events.
const { createRealtime } = require('./websocket');
const { createDevEvents } = require('./services/devEvents');
const { createDevEventBus } = require('./services/devEventBus');
const { createDevOwnership } = require('./services/devOwnership');
const { createKeyedQueue } = require('./utils/keyedQueue');
const { createAccountLeases } = require('./utils/accountLeases');
const { createPublishTracker } = require('./utils/publishTracker');
const { createRateLimiters } = require('./middleware/rateLimit');
const { createSignInStores, createAuthController } = require('./controllers/AuthController');
const { createDevController } = require('./controllers/DevController');
const { createHealth } = require('./services/health');
const { createHealthController } = require('./controllers/HealthController');

/**
 * @typedef {{
 *   realtime: import('./websocket').Realtime,
 *   bus: import('./services/devEventBus').DevEventBus,
 *   events: import('./services/devEvents').DevEvents,
 *   signInStores: ReturnType<typeof createSignInStores>,
 *   rateLimits: ReturnType<typeof createRateLimiters>,
 *   writesByAccount: ReturnType<typeof createKeyedQueue>,
 *   accountLeases: import('./utils/accountLeases').AccountLeases,
 *   ownership: ReturnType<typeof createDevOwnership>,
 *   health: import('./services/health').Health,
 *   controllers: {
 *     auth: ReturnType<typeof createAuthController>,
 *     devs: ReturnType<typeof createDevController>,
 *     health: ReturnType<typeof createHealthController>,
 *   },
 *   start: () => void,
 *   beginDraining: () => void,
 *   beginShutdown: () => void,
 *   isShuttingDown: () => boolean,
 *   close: () => Promise<void>,
 * }} ServerContext
 *   `start()` begins receiving other instances' events (tailing the bus; app.js createServer
 *   calls it when the server listens) and marks the instance started for readiness.
 *   `beginDraining()` makes GET /readyz answer 503 from now on (one-way, idempotent; GET /healthz
 *   and every other route are unchanged). `beginShutdown()` (shutdown.js, step 1) is
 *   beginDraining() plus: the server's `close` event no longer calls close(), the shutdown sequence
 *   does (one-way, idempotent; `isShuttingDown()` tells). `close()` stops that and waits (bounded)
 *   for this instance's queued bus writes, and stops renewing and releases (bounded) the account
 *   leases this instance holds, refusing new ones; idempotent (app.js calls it when the server
 *   closes, unless a shutdown is under way).
 */

/**
 * @typedef {{
 *   eventBus?: { collectionName?: string },
 *   accountLeases?: Partial<typeof import('./utils/accountLeases').DEFAULTS>,
 *   health?: import('./services/health').HealthOptions,
 * }} ServerContextOptions
 *   `eventBus.collectionName`: the bus collection (default `dev_events`); for tests.
 *   `accountLeases`: the lease times in ms (leaseMs, renewMs, acquireTimeoutMs,
 *   signInAcquireTimeoutMs, maxHoldMs, publishWaitMs, watermarkWaitMs, handoffMs, closeTimeoutMs;
 *   defaults in utils/accountLeases.js); for tests.
 *   `health`: the readiness check seams (connection, ping, pingTimeoutMs, cacheMs, now; defaults in
 *   services/health.js); for tests.
 */

/**
 * A fresh context: new sockets list and queue, and new views of the shared stores, counters, push
 * bus and account leases.
 * @param {ServerContextOptions} [options]
 * @returns {ServerContext}
 */
function createServerContext({ eventBus = {}, accountLeases: leaseTimes = {}, health: healthOptions = {} } = {}) {
  const realtime = createRealtime();
  // `events` is looked up when an event arrives, so `context.events.receive` stays replaceable.
  const bus = createDevEventBus({ ...eventBus, onEvent: (doc) => events.receive(doc) });
  const publishes = createPublishTracker();
  const events = createDevEvents(realtime, bus, {
    onPublish: publishes.track,
    deliveryFence: publishes.fence,
    // `accountLeases` is looked up when an event arrives (it is built below).
    superseded: (githubId, doc) => accountLeases.isSuperseded(githubId, doc),
  });
  const accountLeases = createAccountLeases({ ...leaseTimes, publishes, bus });
  const writesByAccount = createKeyedQueue({ hold: accountLeases.hold });
  const { acquireTimeoutMs, signInAcquireTimeoutMs } = accountLeases.settings;
  const ownership = createDevOwnership({
    writesByAccount,
    events,
    signInAcquireTimeoutMs: Math.min(acquireTimeoutMs, signInAcquireTimeoutMs),
  });
  const signInStores = createSignInStores();
  const rateLimits = createRateLimiters();
  const health = createHealth({ ...healthOptions, bus });
  let shuttingDown = false;

  return {
    realtime,
    bus,
    events,
    signInStores,
    rateLimits,
    writesByAccount,
    accountLeases,
    ownership,
    health,
    controllers: {
      auth: createAuthController({ signInStores, ownership }),
      devs: createDevController({ ownership, events }),
      health: createHealthController(health),
    },
    start: () => {
      bus.start();
      health.started();
    },
    beginDraining: () => health.beginDraining(),
    beginShutdown: () => {
      shuttingDown = true;
      health.beginDraining();
    },
    isShuttingDown: () => shuttingDown,
    close: () => Promise.all([bus.stop(), accountLeases.close()]).then(() => undefined),
  };
}

module.exports = { createServerContext };
