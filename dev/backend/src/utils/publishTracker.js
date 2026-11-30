// The per-write context of live events, for the account lock (utils/accountLeases.js,
// multi-instance PR3): which bus publishes a write made, and when its events may reach this
// instance's own sockets.
//
// services/devEvents.js announce() hands every bus publish's promise (devEventBus.js publish():
// settles, never rejects, with the bus document's `_id` once written, null if dropped) to track(),
// and asks fence() before pushing to this instance's sockets: a write whose account's previous
// event (from another instance, or a still-deferred one of this instance) has not reached this
// instance's sockets yet gets a fence, and its local pushes wait for it (bounded by the lease).
// collect(task, { fence }) runs the task in its own async context (AsyncLocalStorage), so track()
// and fence() see the write that is announcing, even with several writes of different accounts
// running at once. Outside collect() (no write lock around the announce): nothing is tracked and
// nothing is fenced.
//
// Built per server context (serverContext.js), like everything else with runtime state.
const { AsyncLocalStorage } = require('async_hooks');

/**
 * @typedef {Promise<import('mongodb').ObjectId | null>} Published
 * @typedef {{
 *   track: (published: Published) => void,
 *   fence: () => Promise<void> | null,
 *   collect: <T>(task: () => Promise<T>, options?: { fence?: Promise<void> | null }) =>
 *     { result: Promise<T>, published: Published[] },
 * }} PublishTracker
 */

/** @returns {PublishTracker} */
function createPublishTracker() {
  /** @type {AsyncLocalStorage<{ published: Published[], fence: Promise<void> | null }>} */
  const storage = new AsyncLocalStorage();

  return {
    track(published) {
      const store = storage.getStore();
      if (store) store.published.push(published);
    },

    fence() {
      const store = storage.getStore();
      return store ? store.fence : null;
    },

    collect(task, { fence = null } = {}) {
      const published = [];
      // async: a task that throws synchronously rejects `result` instead.
      const result = storage.run({ published, fence }, async () => task());
      return { result, published };
    },
  };
}

module.exports = { createPublishTracker };
