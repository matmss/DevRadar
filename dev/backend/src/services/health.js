// Liveness and readiness of one backend instance (multi-instance PR5, spec
// dev/docs/08-health-endpoint-spec.md). One per server context (serverContext.js), so two
// instances in one process answer each from their own state.
//
// Liveness (GET /healthz) is the event loop answering: nothing here is consulted.
//
// Readiness (GET /readyz) holds only if every check passes, in this order (the first failing one
// names the cause, which goes to the log only, never to the response):
//   draining             beginDraining() was called (one-way; graceful shutdown, PR6, calls it).
//   not_started          start() has not run: the HTTP server is not listening yet (app.js calls
//                        context.start() on `listening`), or only createApp() was built.
//   bus_disabled         the push bus is `disabled`: `dev_events` exists uncapped, so this instance
//                        pushes to its own sockets only (a misconfiguration, user decision 2).
//   bus_not_tailing      the bus has not reached `tailing` since start (it is still `starting`),
//                        or it is `stopped`. Start-up latch: once it has tailed, the brief cursor
//                        re-opens of services/devEventBus.js (backoff 100 ms to 5 s) never flip
//                        readiness back.
//   mongodb_unreachable  the connection is not open (readyState !== 1), or the cached ping
//                        failed: one admin `ping` on the existing connection, bounded at 1 s (a
//                        timeout counts as a failure), single flight (concurrent probes share one
//                        ping, and a ping that outlived its timeout is reused, never doubled), its
//                        result cached 2 s. So a public caller cannot turn the probe into MongoDB
//                        load: at most one ping per 2 s, and at most one in flight.
// The startup index builds (index.js) are not part of readiness (user decision 3).
//
// Logging: readiness is evaluated when probed, and only a change is logged, one line each: a
// ready-to-not-ready change is one console.warn naming the check, a change to ready (the first
// one included) one console.log. Probes themselves log nothing, and no line carries an id, a URI
// or an error message.
const mongoose = require('mongoose');

const CONNECTED = 1; // mongoose.ConnectionStates.connected

const DEFAULTS = Object.freeze({
  /** a ping slower than this counts as a failure */
  pingTimeoutMs: 1000,
  /** how long a ping result is reused */
  cacheMs: 2000,
});

/** The names of the readiness checks, as logged. */
const CHECKS = Object.freeze({
  DRAINING: 'draining',
  NOT_STARTED: 'not_started',
  BUS_DISABLED: 'bus_disabled',
  BUS_NOT_TAILING: 'bus_not_tailing',
  MONGODB_UNREACHABLE: 'mongodb_unreachable',
});

/**
 * @typedef {{
 *   connection?: { readyState: number, db?: import('mongodb').Db },
 *   ping?: () => unknown,
 *   pingTimeoutMs?: number,
 *   cacheMs?: number,
 *   now?: () => number,
 * }} HealthOptions
 *   The seams of the checks (serverContext.js `health` option; for tests):
 *   `connection`: whose readyState and admin ping are checked (default: mongoose's connection,
 *   the one the models use). `ping`: replaces the admin ping (resolves = MongoDB answered).
 *   `pingTimeoutMs`, `cacheMs`: DEFAULTS. `now`: a monotonic clock in ms (default
 *   performance.now).
 */

/**
 * @typedef {{
 *   readiness: () => Promise<{ ready: true } | { ready: false, check: string }>,
 *   started: () => void,
 *   beginDraining: () => void,
 *   isDraining: () => boolean,
 *   status: () => { started: boolean, draining: boolean, busLatched: boolean,
 *     pingsIssued: number, pingInFlight: boolean },
 * }} Health
 */

/**
 * @param {{ bus: Pick<import('./devEventBus').DevEventBus, 'status' | 'ready'> } & HealthOptions} options
 * @returns {Health}
 */
function createHealth({
  bus,
  connection = mongoose.connection,
  ping,
  pingTimeoutMs = DEFAULTS.pingTimeoutMs,
  cacheMs = DEFAULTS.cacheMs,
  now = () => performance.now(),
}) {
  // The driver's own timeouts are left as configured (a ping sent to a paused mongod failed only
  // after about 90 s, even with the driver's `timeoutMS: 1000`, measured once): pingTimeoutMs
  // bounds the answer, and the single flight below keeps a slow ping from being doubled.
  const sendPing = ping || (() => connection.db.admin().ping());

  let started = false;
  let draining = false;
  let busLatched = false;
  /** whether the last evaluation was ready (null before the first one) */
  let wasReady = null;

  /** @type {{ ok: boolean, at: number } | null} the last ping result */
  let lastPing = null;
  /** @type {Promise<boolean> | null} the bounded check probes share */
  let checking = null;
  /** @type {Promise<boolean> | null} the ping itself, which may outlive its check's timeout */
  let pingInFlight = null;
  let pingsIssued = 0;

  function latchIfTailing() {
    if (bus.status().state === 'tailing') busLatched = true;
  }

  /** @returns {Promise<boolean>} the ping, or the one still in flight; never rejects */
  function pingOnce() {
    if (!pingInFlight) {
      pingsIssued += 1;
      pingInFlight = Promise.resolve()
        .then(sendPing)
        .then(() => true, () => false)
        .finally(() => { pingInFlight = null; });
    }
    return pingInFlight;
  }

  /** @returns {Promise<boolean>} the ping's result, false past pingTimeoutMs */
  function boundedPing() {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, pingTimeoutMs, false);
      if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([pingOnce(), timeout]).finally(() => clearTimeout(timer));
  }

  /** @returns {Promise<boolean>} */
  function mongoReachable() {
    if (connection.readyState !== CONNECTED) return Promise.resolve(false);
    if (lastPing && now() - lastPing.at < cacheMs) return Promise.resolve(lastPing.ok);
    if (!checking) {
      checking = boundedPing()
        .then((ok) => {
          lastPing = { ok, at: now() };
          return ok;
        })
        .finally(() => { checking = null; });
    }
    return checking;
  }

  /** @returns {string | null} the first failing check that needs no MongoDB, or null */
  function localFailingCheck() {
    if (draining) return CHECKS.DRAINING;
    if (!started) return CHECKS.NOT_STARTED;
    latchIfTailing();
    const { state } = bus.status();
    if (state === 'disabled') return CHECKS.BUS_DISABLED;
    if (!busLatched || state === 'stopped') return CHECKS.BUS_NOT_TAILING;
    return null;
  }

  /** @returns {Promise<string | null>} the first failing check, or null when ready */
  async function failingCheck() {
    const before = localFailingCheck();
    if (before !== null) return before;
    const reachable = await mongoReachable();
    // The ping can take up to pingTimeoutMs: draining or a bus that stopped meanwhile wins over
    // the reading taken before it (QA-H-1), so a probe never answers or logs from a stale state.
    const after = localFailingCheck();
    if (after !== null) return after;
    return reachable ? null : CHECKS.MONGODB_UNREACHABLE;
  }

  /** @param {string | null} check */
  // A warn needs an instance that was ready, so `not_started` is never logged: `started` is
  // one-way, and an instance is not started only before it was ever ready (QA-H-4).
  function logChange(check) {
    const ready = check === null;
    if (ready && wasReady !== true) {
      console.log('Readiness: ready, GET /readyz answers 200');
    } else if (!ready && wasReady === true) {
      console.warn(`Readiness: not ready (${check}), GET /readyz answers 503`);
    }
    wasReady = ready;
  }

  return {
    async readiness() {
      const check = await failingCheck();
      logChange(check);
      return check === null ? { ready: true } : { ready: false, check };
    },
    /** Called by context.start() (the server listens): the bus is starting. */
    started() {
      if (started) return;
      started = true;
      // The latch is set as soon as the bus has its start point, probed or not.
      Promise.resolve(bus.ready()).then(latchIfTailing, () => {});
    },
    /** One-way: from now on the instance is not ready. Idempotent. */
    beginDraining() {
      draining = true;
    },
    isDraining: () => draining,
    status: () => ({
      started,
      draining,
      busLatched,
      pingsIssued,
      pingInFlight: pingInFlight !== null,
    }),
  };
}

module.exports = { createHealth, CHECKS, DEFAULTS };
