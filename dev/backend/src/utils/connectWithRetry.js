// Retries the first MongoDB connection at startup (spec dev/docs/10-startup-mongo-retry-spec.md).
//
// index.js calls this in place of a bare mongoose.connect() and starts listening only once it
// resolves. Transient errors (MongoDB unreachable, DNS, server selection) are retried without
// limit, with exponential backoff and jitter; anything else (bad credentials, a malformed URI, an
// unknown error) is fatal: one error line, then the promise rejects and index.js exits 1.
// After the first success the driver's own reconnection takes over: this is never called again.
// An AbortSignal stops the retrying (for a shutdown before the first connection, PR6).
//
// Logs carry only error class names, codes and the driver's topology type: never the URI,
// credentials, host, an error message (the driver's messages name host:port or the SRV name, and
// parse errors can echo URI parts) or a stack.

const dns = require('dns');
const { types } = require('util');
const mongoose = require('mongoose');

const INITIAL_DELAY_MS = 1000;
const MAX_DELAY_MS = 30000;

// Retried by class, own or inherited: the server could not be selected or reached. The driver
// subclasses MongoNetworkError (MongoNetworkTimeoutError, MongoPoolClearedError when MongoDB goes
// away mid-handshake, QA-F5-2), so the check walks the prototype chain.
const TRANSIENT_CLASSES = [
  mongoose.mongo.MongoNetworkError,
  mongoose.mongo.MongoServerSelectionError,
  mongoose.Error.MongooseServerSelectionError,
];
// The same by name, for an error from another copy of the driver (another realm or install).
const TRANSIENT_NAMES = new Set([
  'MongooseServerSelectionError',
  'MongoServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
]);

// Retried by code: socket errors, and DNS lookups that got no usable answer right now. A
// mongodb+srv:// URI makes the driver resolve SRV and TXT records itself (c-ares, node:dns), and
// it rethrows Node's error as is (`querySrv ETIMEOUT ...` for a DNS server that does not answer,
// QA-F5-1; `ENODATA`, `EREFUSED`, ...). Decided (spec question 2): DNS errors are retried. Only
// these node:dns codes, an explicit list (QA-F5-3): the others mean the request can never work,
// e.g. EBADNAME for a misformatted host name such as `cluster0..example.net`, which the driver's
// URI parser accepts and c-ares rejects without asking any server (a malformed URI: fatal, like
// a MongoParseError), or that this process's resolver is broken (ENOMEM, EFILE, ...: unknown, so
// fatal).
const DNS_CODES = [
  dns.NOTFOUND, // ENOTFOUND: no such name (yet), or a typo in a well-formed one
  dns.NODATA, // ENODATA: the name has no SRV/TXT record
  dns.TIMEOUT, // ETIMEOUT: the DNS server did not answer
  dns.SERVFAIL, // ESERVFAIL
  dns.REFUSED, // EREFUSED
  dns.CONNREFUSED, // ECONNREFUSED: could not reach the DNS server
  dns.CANCELLED, // ECANCELLED
  dns.BADRESP, // EBADRESP: a garbled answer
  dns.EOF, // EOF: the answer was cut short
  dns.FORMERR, // EFORMERR: the server says the query was malformed (a server-side answer)
  dns.NOTIMP, // ENOTIMP: the server does not implement the query (a server-side answer)
];
const TRANSIENT_CODES = new Set([
  ...DNS_CODES,
  'EAI_AGAIN',
  'EAI_FAIL',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// Codes are numbers or upper-case constants (ECONNREFUSED, UNABLE_TO_VERIFY_LEAF_SIGNATURE):
// nothing with a dot, a dash, a colon or a lower-case letter, so never a host name.
const SAFE_CODE = /^[A-Z][A-Z0-9_]{1,47}$/;
const SAFE_TOPOLOGY_TYPE = /^[A-Za-z]{1,32}$/;
const MAX_DETAILS = 5;

function isErrorValue(err) {
  return err instanceof Error || types.isNativeError(err);
}

/** The class names of `err`, own first, then inherited (up to Error). */
function classNames(err) {
  const names = [];
  for (let proto = Object.getPrototypeOf(err); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    const ctor = Object.prototype.hasOwnProperty.call(proto, 'constructor') ? proto.constructor : null;
    if (ctor && typeof ctor.name === 'string') names.push(ctor.name);
    if (proto === Error.prototype) break;
  }
  if (typeof err.name === 'string') names.push(err.name);
  return names;
}

/**
 * True for an error worth another attempt (rule 1); everything else, unknown values included, is
 * fatal (rule 2), so a bug is never hidden behind an endless retry loop.
 * @param {unknown} err
 * @param {Function[]} [transientClasses] - defaults to the driver's and mongoose's classes
 * @returns {boolean}
 */
function isTransientConnectError(err, transientClasses = TRANSIENT_CLASSES) {
  if (!isErrorValue(err)) return false;
  if (transientClasses.some((Class) => typeof Class === 'function' && err instanceof Class)) return true;
  if (classNames(err).some((name) => TRANSIENT_NAMES.has(name))) return true;
  return typeof err.code === 'string' && TRANSIENT_CODES.has(err.code);
}

function safeName(value) {
  return typeof value === 'string' && SAFE_NAME.test(value) ? value : null;
}

function safeCode(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && SAFE_CODE.test(value)) return value;
  return null;
}

/**
 * The class name and code of an error, each checked against a narrow pattern so that nothing
 * else (a URI, a host) can slip through.
 * @param {unknown} err
 * @returns {{ name: string, code: string | null }}
 */
function nameAndCode(err) {
  const isObject = err !== null && typeof err === 'object';
  return {
    name: (isObject && safeName(err.name)) || 'unknown error',
    code: isObject ? safeCode(err.code) : null,
  };
}

/**
 * Safe identifiers from a server selection error's topology (`err.reason`): its type, then the
 * distinct per-server error classes with their code (or their cause's code), and
 * `MongoCompatibilityError` for a server whose version the driver does not support. These tell
 * a TLS, replica set, version or allow-list problem from a plain outage (gap 3 of the QA review).
 * Never the servers' addresses or the errors' messages.
 * @param {unknown} err
 * @returns {string[]}
 */
function topologyDetails(err) {
  const reason = err !== null && typeof err === 'object' ? err.reason : undefined;
  if (!reason || typeof reason !== 'object') return [];
  const details = [];
  const add = (item) => {
    if (item && !details.includes(item) && details.length < MAX_DETAILS) details.push(item);
  };
  if (typeof reason.type === 'string' && SAFE_TOPOLOGY_TYPE.test(reason.type)) add(reason.type);
  if (reason.compatibilityError) add('MongoCompatibilityError');
  if (reason.servers instanceof Map) {
    for (const server of reason.servers.values()) {
      const serverError = server && server.error;
      if (!serverError) continue;
      const name = safeName(serverError.name);
      if (!name) continue;
      const code = safeCode(serverError.code)
        || (serverError.cause && typeof serverError.cause === 'object' ? safeCode(serverError.cause.code) : null);
      add(code ? `${name} code ${code}` : name);
    }
  }
  return details;
}

/**
 * The only error text ever logged.
 * @param {unknown} err
 * @returns {string} e.g. `MongoServerError, code 18`, `Error, code ETIMEOUT` or
 *   `MongooseServerSelectionError: Unknown, MongoNetworkError code ECONNREFUSED`
 */
function describeError(err) {
  const { name, code } = nameAndCode(err);
  const head = code === null ? name : `${name}, code ${code}`;
  const details = topologyDetails(err);
  return details.length === 0 ? head : `${head}: ${details.join(', ')}`;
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

/**
 * Waits `ms`, or less if `signal` aborts. Not unref'd on purpose: while retrying, nothing else
 * may keep the process alive (index.js listens only after connecting).
 */
function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** The rejection when the signal stopped the retrying. */
function abortError() {
  const err = new Error('The first MongoDB connection was stopped before it succeeded');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/** @param {unknown} err @returns {boolean} true for connectWithRetry's rejection after an abort */
function isAbortError(err) {
  return err !== null && typeof err === 'object' && err.name === 'AbortError';
}

/**
 * Connects, retrying transient errors without limit.
 * @param {object} options
 * @param {string} options.uri
 * @param {(uri: string) => Promise<unknown>} options.connect - e.g. `(uri) => mongoose.connect(uri)`
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [options.sleep] - must return early
 *   when `signal` aborts
 * @param {() => number} [options.random]
 * @param {{ warn: Function, log: Function, error: Function }} [options.log] - defaults to console
 * @param {{ initialMs?: number, maxMs?: number }} [options.backoff]
 * @param {AbortSignal} [options.signal] - stops the retrying: no further attempt starts, a pending
 *   wait ends at once, and the promise rejects with an `AbortError` (nothing logged), also when
 *   an attempt in flight then succeeds. An attempt in flight is not cancelled.
 * @returns {Promise<{ attempts: number }>} resolves once connected; rejects with the fatal error
 *   (already logged) on an error that is not retried, or with an `AbortError`
 */
async function connectWithRetry({
  uri,
  connect,
  sleep = defaultSleep,
  random = Math.random,
  log = console,
  backoff = {},
  signal,
}) {
  const schedule = {
    initialMs: backoff.initialMs ?? INITIAL_DELAY_MS,
    maxMs: backoff.maxMs ?? MAX_DELAY_MS,
  };
  const aborted = () => Boolean(signal && signal.aborted);
  for (let attempt = 1; ; attempt += 1) {
    if (aborted()) throw abortError();
    try {
      await connect(uri);
    } catch (err) {
      if (aborted()) throw abortError();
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
      await sleep(delayMs, signal);
      continue;
    }
    if (aborted()) throw abortError();
    if (attempt > 1) log.log(`MongoDB connected after ${attempt} attempts`);
    return { attempts: attempt };
  }
}

module.exports = {
  connectWithRetry,
  isTransientConnectError,
  isAbortError,
  describeError,
  retryDelayMs,
  TRANSIENT_CODES,
  INITIAL_DELAY_MS,
  MAX_DELAY_MS,
};
