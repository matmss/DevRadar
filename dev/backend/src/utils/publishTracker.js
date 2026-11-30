// Collects the live-event publishes a task makes, so the account lock (utils/accountLeases.js) can
// wait for them before it frees the account (multi-instance PR3): one account's events then reach
// the push bus in its database order across instances too, not only within one.
//
// services/devEvents.js announce() hands every bus publish's promise (devEventBus.js publish():
// settles, never rejects, once its batch is written or dropped) to track(). collect(task) runs the
// task in its own async context (AsyncLocalStorage), so track() adds a publish to the task that
// made it, even with several tasks of different accounts running at once. A publish made outside
// collect() (no write lock around it) is not tracked.
//
// Built per server context (serverContext.js), like everything else with runtime state.
const { AsyncLocalStorage } = require('async_hooks');

/**
 * @typedef {{
 *   track: (published: Promise<void>) => void,
 *   collect: <T>(task: () => Promise<T>) => { result: Promise<T>, published: Promise<void>[] },
 * }} PublishTracker
 */

/** @returns {PublishTracker} */
function createPublishTracker() {
  /** @type {AsyncLocalStorage<Promise<void>[]>} */
  const storage = new AsyncLocalStorage();

  return {
    track(published) {
      const collected = storage.getStore();
      if (collected) collected.push(published);
    },

    collect(task) {
      const published = [];
      // async: a task that throws synchronously rejects `result` instead.
      const result = storage.run(published, async () => task());
      return { result, published };
    },
  };
}

module.exports = { createPublishTracker };
