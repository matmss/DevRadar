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

/**
 * @typedef {<T>(keys: string[], task: () => Promise<T>) => Promise<T>} Hold
 *   runs `task` once the queue holds `keys` (sorted, no duplicates); its result is the task's
 */

/**
 * @param {{ hold?: Hold }} [options] - `hold`: what every task runs under, once its keys are held
 *   here (serverContext.js: the account leases). Default: run the task as it is.
 * @returns {{ run: <T>(key: string, task: () => Promise<T>) => Promise<T>,
 *   runAll: <T>(keys: string[], task: () => Promise<T>) => Promise<T>, size: () => number }}
 */
function createKeyedQueue({ hold = (keys, task) => task() } = {}) {
  /** @type {Map<string, Promise<void>>} the settled-or-pending end of each key's chain (never rejects) */
  const tails = new Map();

  /**
   * Runs `task` after every task already queued for `key` has settled.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} task
   * @returns {Promise<T>} the task's own result or rejection
   */
  function chain(key, task) {
    const previous = tails.get(key) || Promise.resolve();
    const result = previous.then(() => task());
    const tail = result.then(() => undefined, () => undefined);
    tails.set(key, tail);
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  }

  /**
   * Runs `task` (under `hold`) after every task already queued for `key` has settled.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} task
   * @returns {Promise<T>} the task's own result or rejection
   */
  function run(key, task) {
    return chain(key, () => hold([key], task));
  }

  /**
   * Runs `task` (under `hold`) while holding every key in `keys` (duplicates ignored), taken in
   * sorted order.
   * @template T
   * @param {string[]} keys
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function runAll(keys, task) {
    const sorted = [...new Set(keys)].sort();
    const take = (i) => (i === sorted.length ? hold(sorted, task) : chain(sorted[i], () => take(i + 1)));
    return take(0);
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
