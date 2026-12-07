// Runs async tasks one at a time per key, in arrival order (QA-AUTH5 hardening 1).
//
// DevController uses it per GitHub account so that, for one user, "write to the database, then
// announce it over the socket" happens in the same order as the requests: a PUT whose database
// reply is slow can no longer announce dev-updated after a later DELETE announced dev-deleted
// (which re-added a deleted marker on mobile). Different accounts never wait for each other.
//
// The queue itself is in memory, per server instance (serverContext.js `writesByAccount`): it
// orders the writes of one instance, FIFO. Since multi-instance PR3 the context passes a `hold`
// that takes a lease per key in MongoDB (utils/accountLeases.js) once this queue holds the keys,
// so one account's writes are also serialized across instances (there without arrival order:
// dev/docs/00-architecture.md). Only the task at the head of a key's local queue asks for its
// lease. Without `hold` (unit tests), tasks just run.
//
// `hold` answers two things: the task's `result` (what the caller gets, as soon as the task
// settles) and `settled` (when the keys may go to the next task: the account leases settle it once
// the task settled and its leases are parked, so the next local write can carry them over without
// waiting for the bus, QA-MI3-7; the leases' release to other instances follows in the background).
// The keys stay held here until `settled`. Each call also passes `hold` its arrival time (`arrivedAt`, performance.now()
// when run/runAll was called, or the caller's), so a wait budget runs from the request's arrival,
// not from when it reached the head of the queue (QA-MI3-2).
//
// A key is forgotten as soon as its last task settles, so idle accounts cost nothing. A failing
// task (or a failing `hold`, e.g. a lease that stayed busy) rejects its own caller only; the next
// task for the key still runs.
//
// runAll holds several keys for one task (a sign-in that displaces another account's dev, auth
// slice 6). It takes them one by one in sorted order, holding each while waiting for the next,
// then calls `hold` with all of them (which takes their leases in the same sorted order). Since
// every task takes its local keys in that global order before any lease, and its leases in that
// order too, and a single-key task never waits for a second key, no two tasks can wait for each
// other, on one instance or across instances: no deadlock.
const { performance } = require('perf_hooks');

/**
 * @typedef {{ arrivedAt?: number, acquireTimeoutMs?: number }} HoldOptions
 *   `arrivedAt`: performance.now() when the request arrived; `acquireTimeoutMs`: a wait budget for
 *   this call instead of the holder's default
 * @typedef {<T>(keys: string[], task: () => Promise<T>, options: HoldOptions) =>
 *   { result: Promise<T>, settled: Promise<void> }} Hold
 *   runs `task` once the queue holds `keys` (sorted, no duplicates); `settled` never rejects
 */

/** @type {Hold} */
function runAtOnce(keys, task) {
  const result = Promise.resolve().then(task);
  return { result, settled: result.then(() => undefined, () => undefined) };
}

/**
 * @param {{ hold?: Hold }} [options] - `hold`: what every task runs under, once its keys are held
 *   here (serverContext.js: the account leases). Default: run the task as it is.
 * @returns {{ run: <T>(key: string, task: () => Promise<T>, options?: HoldOptions) => Promise<T>,
 *   runAll: <T>(keys: string[], task: () => Promise<T>, options?: HoldOptions) => Promise<T>,
 *   size: () => number }}
 */
function createKeyedQueue({ hold = runAtOnce } = {}) {
  /** @type {Map<string, Promise<void>>} the settled-or-pending end of each key's chain (never rejects) */
  const tails = new Map();

  /**
   * Calls `start` after every task already queued for `key` has settled, and keeps the key until
   * the handle `start` returns is `settled`.
   * @template T
   * @param {string} key
   * @param {() => { result: Promise<T>, settled: Promise<void> } | Promise<{ result: Promise<T>, settled: Promise<void> }>} start
   * @returns {Promise<{ result: Promise<T>, settled: Promise<void> }>}
   */
  function chain(key, start) {
    const previous = tails.get(key) || Promise.resolve();
    const handle = previous.then(() => start());
    const tail = handle.then((h) => h.settled, () => undefined).then(() => undefined, () => undefined);
    tails.set(key, tail);
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return handle;
  }

  /**
   * @param {HoldOptions} options
   * @returns {HoldOptions} with `arrivedAt` (now, unless the caller gave one)
   */
  function arrival(options) {
    return { ...options, arrivedAt: options.arrivedAt === undefined ? performance.now() : options.arrivedAt };
  }

  /**
   * Runs `task` (under `hold`) after every task already queued for `key` has settled.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} task
   * @param {HoldOptions} [options]
   * @returns {Promise<T>} the task's own result or rejection
   */
  function run(key, task, options = {}) {
    const opts = arrival(options);
    return chain(key, () => hold([key], task, opts)).then((h) => h.result);
  }

  /**
   * Runs `task` (under `hold`) while holding every key in `keys` (duplicates ignored), taken in
   * sorted order.
   * @template T
   * @param {string[]} keys
   * @param {() => Promise<T>} task
   * @param {HoldOptions} [options]
   * @returns {Promise<T>}
   */
  function runAll(keys, task, options = {}) {
    const opts = arrival(options);
    const sorted = [...new Set(keys)].sort();
    if (sorted.length === 0) return hold(sorted, task, opts).result;
    const take = (i) => chain(sorted[i], () => (i === sorted.length - 1
      ? hold(sorted, task, opts)
      // The inner handle: this key is kept until the inner keys' task is settled too.
      : take(i + 1)));
    return take(0).then((h) => h.result);
  }

  return {
    run,
    runAll,

    /** @returns {number} keys with a task queued or running (for tests: idle keys are dropped) */
    size() {
      return tails.size;
    },
  };
}

module.exports = { createKeyedQueue };
