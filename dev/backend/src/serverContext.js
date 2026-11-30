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
//   writesByAccount  the per-account write queue (utils/keyedQueue.js) behind
//                    services/devOwnership.js inAccountOrder/inLoginOrder. Still per instance:
//                    a shared lease lock per account goes under it in PR3.
//   ownership        devOwnership's queued/announcing operations, bound to `writesByAccount` and
//                    `events`.
const { createRealtime } = require('./websocket');
const { createDevEvents } = require('./services/devEvents');
const { createDevEventBus } = require('./services/devEventBus');
const { createDevOwnership } = require('./services/devOwnership');
const { createKeyedQueue } = require('./utils/keyedQueue');
const { createRateLimiters } = require('./middleware/rateLimit');
const { createSignInStores, createAuthController } = require('./controllers/AuthController');
const { createDevController } = require('./controllers/DevController');

/**
 * @typedef {{
 *   realtime: import('./websocket').Realtime,
 *   bus: import('./services/devEventBus').DevEventBus,
 *   events: import('./services/devEvents').DevEvents,
 *   signInStores: ReturnType<typeof createSignInStores>,
 *   rateLimits: ReturnType<typeof createRateLimiters>,
 *   writesByAccount: ReturnType<typeof createKeyedQueue>,
 *   ownership: ReturnType<typeof createDevOwnership>,
 *   controllers: {
 *     auth: ReturnType<typeof createAuthController>,
 *     devs: ReturnType<typeof createDevController>,
 *   },
 *   start: () => void,
 *   close: () => Promise<void>,
 * }} ServerContext
 *   `start()` begins receiving other instances' events (tailing the bus; app.js createServer
 *   calls it when the server listens). `close()` stops that and waits (bounded) for this
 *   instance's queued bus writes; idempotent (app.js calls it when the server closes).
 */

/**
 * @typedef {{ eventBus?: { collectionName?: string } }} ServerContextOptions
 *   `eventBus.collectionName`: the bus collection (default `dev_events`); for tests.
 */

/**
 * A fresh context: new sockets list and queue, and new views of the shared stores, counters and
 * push bus.
 * @param {ServerContextOptions} [options]
 * @returns {ServerContext}
 */
function createServerContext({ eventBus = {} } = {}) {
  const realtime = createRealtime();
  // `events` is looked up when an event arrives, so `context.events.receive` stays replaceable.
  const bus = createDevEventBus({ ...eventBus, onEvent: (doc) => events.receive(doc) });
  const events = createDevEvents(realtime, bus);
  const writesByAccount = createKeyedQueue();
  const ownership = createDevOwnership({ writesByAccount, events });
  const signInStores = createSignInStores();
  const rateLimits = createRateLimiters();

  return {
    realtime,
    bus,
    events,
    signInStores,
    rateLimits,
    writesByAccount,
    ownership,
    controllers: {
      auth: createAuthController({ signInStores, ownership }),
      devs: createDevController({ ownership, events }),
    },
    start: () => bus.start(),
    close: () => bus.stop(),
  };
}

module.exports = { createServerContext };
