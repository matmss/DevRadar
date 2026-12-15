// Retries the first MongoDB connection at startup (spec dev/docs/10-startup-mongo-retry-spec.md).
//
// index.js calls this in place of a bare mongoose.connect() and starts listening only once it
// resolves. Transient errors (MongoDB unreachable, DNS, server selection) are retried without
// limit, with exponential backoff and jitter; anything else (bad credentials, a malformed URI, an
// unknown error) is fatal: one error line, then the promise rejects and index.js exits 1.
// After the first success the driver's own reconnection takes over: this is never called again.
//
// Logs carry only the error's class name and code: never the URI, credentials, host, the error
// message (the driver's messages name host:port or the SRV name, and parse errors can echo URI
// parts) or a stack.

const { types } = require('util');

const INITIAL_DELAY_MS = 1000;
const MAX_DELAY_MS = 30000;

// Retried by class name: the server could not be selected or reached.
const TRANSIENT_NAMES = new Set([
  'MongooseServerSelectionError',
  'MongoServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
]);

// Retried by code: network and DNS errors (a plain mongodb:// host, or a mongodb+srv:// SRV
// lookup, which fails with the resolver's error as is: `querySrv ENOTFOUND ...`).
const TRANSIENT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ESERVFAIL',
  'ECANCELLED',
]);

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_CODE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * True for an error worth another attempt (rule 1); everything else, unknown values included, is
 * fatal (rule 2), so a bug is never hidden behind an endless retry loop.
 * @param {unknown} err
 * @returns {boolean}
 */
function isTransientConnectError(err) {
  if (!(err instanceof Error || types.isNativeError(err))) return false;
  if (TRANSIENT_NAMES.has(err.name)) return true;
  return typeof err.code === 'string' && TRANSIENT_CODES.has(err.code);
}

/**
 * The only error text ever logged: the class name and the code, each checked against a narrow
 * pattern so that nothing else (a URI, a host) can slip through.
 * @param {unknown} err
 * @returns {string} e.g. `MongoServerError, code 18` or `MongooseServerSelectionError`
 */
function describeError(err) {
  const rawName = err !== null && typeof err === 'object' ? err.name : undefined;
  const name = typeof rawName === 'string' && SAFE_NAME.test(rawName) ? rawName : 'unknown error';
  const rawCode = err !== null && typeof err === 'object' ? err.code : undefined;
  let code = null;
  if (typeof rawCode === 'number' && Number.isSafeInteger(rawCode)) code = String(rawCode);
  else if (typeof rawCode === 'string' && SAFE_CODE.test(rawCode)) code = rawCode;
  return code === null ? name : `${name}, code ${code}`;
}

/**
 * The wait after failed attempt `attempt` (1-based): exponential from `initialMs`, doubling,
 * capped at `maxMs`, with equal jitter (half fixed, half random).
 * @param {number} attempt
 * @param {() => number} random - in [0, 1)
 * @param {{ initialMs: number, maxMs: number }} backoff
 * @returns {number} milliseconds
 */
function retryDelayMs(attempt, random, { initialMs, maxMs }) {
  const ceiling = Math.min(maxMs, initialMs * 2 ** (attempt - 1));
  return ceiling / 2 + random() * (ceiling / 2);
}

function defaultSleep(ms) {
  // Not unref'd on purpose: while retrying, nothing else may keep the process alive (index.js
  // listens only after connecting). process.exit() ends the process regardless.
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * Connects, retrying transient errors without limit.
 * @param {object} options
 * @param {string} options.uri
 * @param {(uri: string) => Promise<unknown>} options.connect - e.g. `(uri) => mongoose.connect(uri)`
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {() => number} [options.random]
 * @param {{ warn: Function, log: Function, error: Function }} [options.log] - defaults to console
 * @param {{ initialMs?: number, maxMs?: number }} [options.backoff]
 * @returns {Promise<{ attempts: number }>} resolves once connected; rejects with the fatal error
 *   (already logged) on an error that is not retried
 */
async function connectWithRetry({
  uri,
  connect,
  sleep = defaultSleep,
  random = Math.random,
  log = console,
  backoff = {},
}) {
  const schedule = {
    initialMs: backoff.initialMs ?? INITIAL_DELAY_MS,
    maxMs: backoff.maxMs ?? MAX_DELAY_MS,
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      await connect(uri);
      if (attempt > 1) log.log(`MongoDB connected after ${attempt} attempts`);
      return { attempts: attempt };
    } catch (err) {
      if (!isTransientConnectError(err)) {
        log.error(
          `MongoDB connection failed, not retrying (${describeError(err)}). `
          + 'Check MONGO_URI and the credentials.'
        );
        throw err;
      }
      const delayMs = retryDelayMs(attempt, random, schedule);
      log.warn(
        `MongoDB connection attempt ${attempt} failed (${describeError(err)}); `
        + `retrying in ${(delayMs / 1000).toFixed(1)} s`
      );
      await sleep(delayMs);
    }
  }
}

module.exports = {
  connectWithRetry,
  isTransientConnectError,
  describeError,
  retryDelayMs,
  INITIAL_DELAY_MS,
  MAX_DELAY_MS,
};
