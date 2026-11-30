// The cross-instance half of the per-account write lock (multi-instance PR3): a lease per account
// key in MongoDB (`account_leases`, models/AccountLease.js), taken under the local per-key queue
// (utils/keyedQueue.js `hold`), so the writes of one GitHub account (POST /devs, PUT/DELETE
// /devs/me, the sign-in login refresh, displacements: everything in services/devOwnership.js
// inAccountOrder / inLoginOrder) run one at a time across every backend instance, not only within
// one. Works on a standalone mongod 4.4+: single-document atomic updates only, no transactions, no
// replica set.
//
// Guarantee: within an instance, one account's writes still run in arrival order (the local queue
// is FIFO, and only the write at its head asks for the lease). Across instances they never overlap
// while every holder keeps its lease (below), but they are NOT ordered by arrival: waiting
// instances poll with a jittered backoff and whichever asks first after a release gets the lease.
//
// Lease document: { _id: key, owner: <random token per acquisition>, expiresAt }. Every time is
// MongoDB's clock ($$NOW), never an instance's, so skewed instance clocks agree on expiry.
//   acquire  one atomic findOneAndUpdate upsert on { _id: key } whose update pipeline takes the
//            lease only if it is free (no document, expiresAt passed by $$NOW, or no date) and
//            otherwise leaves it unchanged; the returned owner says who holds it. (The condition
//            cannot go into the filter: MongoDB refuses $expr in an upsert's query, error 224.)
//            Two acquirers racing for a missing document: one inserts, the other gets the
//            holder's owner back (or E11000), so contention is "someone else's owner" or E11000.
//            Retried with a jittered exponential backoff (BACKOFF_MIN_MS to BACKOFF_MAX_MS) until
//            `acquireTimeoutMs` (5 s) after the first try, then ProfileBusyError (503
//            profile_busy, Retry-After: 1). A MongoDB error fails closed: SharedStateError (500
//            internal_error), after a best-effort release in case the write was applied.
//   renew    every `renewMs` (5 s) while the write runs: expiresAt = $$NOW + `leaseMs` (15 s),
//            only where { _id, owner } still match. So a lease does not expire while its holder
//            works, and expires within leaseMs of a holder crashing. Renewal stops after
//            `maxHoldMs` (60 s; a write stuck on a dead connection must not block the account on
//            every instance for ever: its lease then expires leaseMs later).
//   release  a conditional delete on { _id, owner }: never frees a lease someone else took over.
// Lost lease (renewal matched nothing: it expired, e.g. MongoDB unreachable for longer than
// leaseMs, or the TTL monitor removed it, and maybe another instance took it): one warning line
// (the account id only) and renewal stops. The write in flight is NOT aborted (a MongoDB write
// cannot be stopped halfway, and its database part may be done): it runs to the end and its
// request answers as usual; its release then matches nothing. Residual risk, accepted: on a
// standalone mongod there are no fencing tokens, so a holder that lost its lease can overlap the
// next holder's write of the same account. Every devOwnership write is still a conditional
// single-document update matching the stored state it read, so an overlap makes one of them miss
// and retry, or answer from a stale read (the same as two writes racing before the lock existed);
// only the order of their live events across instances is not guaranteed then.
//
// Event order across instances: the task runs inside a publish tracker (utils/publishTracker.js);
// after it settles the lease waits for the bus publishes it made (at most `publishWaitMs`, 2 s, so
// a slow bus cannot hold an account for ever; logged when cut short), then releases. The next
// holder's events are therefore written to the bus after this one's: watchers on every instance
// get one account's events in its database order.
//
// Several keys (keyedQueue.runAll, via devOwnership inLoginOrder): the leases are taken one by one
// in sorted key order, after all the local keys (also sorted), and all released at the end. Every
// task acquires in that one global order (local keys by key, then leases by key), so no two tasks,
// on one instance or on several, wait for each other in a cycle: no deadlock. The acquire budget
// is shared by the keys of one task; a timeout on any of them releases the ones already taken.
//
// The legacy CLI (scripts/legacy-devs.js) takes no lease and sends no event: each of its writes is
// one conditional single-document update, so a write it makes during a leased write makes one of
// the two miss (reported "changed since read", or retried by the API).
//
// Logs: the account id only (from the key), the operation and the driver error's class and code
// (utils/sharedStateError.js describeDriverError), never the owner token, a payload or a session.
//
// Lifecycle (serverContext.js close()): stops every renewal, releases every lease this instance
// still holds (best effort, at most `closeTimeoutMs`, 2 s) and refuses new acquisitions with
// ProfileBusyError (a client retries, e.g. on another instance). No timer outlives close().
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const AccountLease = require('../models/AccountLease');
const { ProfileBusyError } = require('./profileBusyError');
const { SharedStateError, describeDriverError } = require('./sharedStateError');

const DEFAULTS = Object.freeze({
  leaseMs: 15000,
  renewMs: 5000,
  acquireTimeoutMs: 5000,
  maxHoldMs: 60000,
  publishWaitMs: 2000,
  closeTimeoutMs: 2000,
});
const OPTION_NAMES = Object.keys(DEFAULTS);
const BACKOFF_MIN_MS = 5;
const BACKOFF_MAX_MS = 200;
const DUPLICATE_KEY = 11000;
const OWNER_BYTES = 16;

// The lease is free: no document yet (upsert: expiresAt is missing), expired by MongoDB's clock, or
// broken (expiresAt is not a date, e.g. hand-edited; it could never expire otherwise).
const FREE = {
  $or: [
    { $ne: [{ $type: '$expiresAt' }, 'date'] },
    { $lte: ['$expiresAt', '$$NOW'] },
  ],
};

/**
 * @param {string} key - a write queue key, `github_id:<id>`
 * @returns {string} the account id, the only part of a key that is logged
 */
function accountIdOf(key) {
  const match = /^github_id:(\d{1,20})$/.exec(String(key));
  return match ? match[1] : 'unknown';
}

/**
 * @param {Record<string, unknown>} options
 * @returns {typeof DEFAULTS}
 */
function settingsFrom(options) {
  const settings = { ...DEFAULTS };
  for (const name of OPTION_NAMES) {
    if (options[name] === undefined) continue;
    if (!Number.isInteger(options[name]) || options[name] <= 0) {
      throw new TypeError(`accountLeases.${name} must be a positive integer (ms)`);
    }
    settings[name] = options[name];
  }
  if (settings.renewMs >= settings.leaseMs) throw new TypeError('accountLeases.renewMs must be less than leaseMs');
  return settings;
}

/**
 * @typedef {{ key: string, owner: string, since: number, timer: NodeJS.Timeout | null,
 *   renewing: Promise<void> | null, lost: boolean, released: boolean }} Lease
 * @typedef {{
 *   hold: <T>(keys: string[], task: () => Promise<T>) => Promise<T>,
 *   close: () => Promise<void>,
 *   status: () => { closed: boolean, held: string[] },
 *   settings: typeof DEFAULTS,
 * }} AccountLeases
 */

/**
 * One instance's view of the account leases.
 * @param {Partial<typeof DEFAULTS> & {
 *   publishes?: import('./publishTracker').PublishTracker | null,
 *   collection?: () => import('mongodb').Collection,
 * }} [options] - the times (ms; tests shorten them), the context's publish tracker (none: no
 *   publish wait) and the collection (default: `account_leases` through Mongoose's connection)
 * @returns {AccountLeases}
 */
function createAccountLeases({ publishes = null, collection = () => AccountLease.collection, ...times } = {}) {
  const settings = settingsFrom(times);
  let closed = false;
  /** @type {Promise<void> | null} */
  let closing = null;
  /** @type {Map<string, Lease>} owner -> lease, every lease this instance holds */
  const held = new Map();
  /** @type {Set<() => void>} wake the backoff sleeps and the publish waits (close) */
  const wakers = new Set();

  /**
   * @param {number} ms
   * @returns {Promise<boolean>} true after `ms`, false if woken early by close()
   */
  function sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(true), ms);
      function done(slept) {
        clearTimeout(timer);
        wakers.delete(wake);
        resolve(slept);
      }
      function wake() { done(false); }
      wakers.add(wake);
    });
  }

  function closingError() {
    return new ProfileBusyError('This server instance is closing: account lease refused');
  }

  /**
   * One acquire attempt.
   * @param {string} key
   * @param {string} owner
   * @returns {Promise<boolean>} true if this owner holds the lease now
   * @throws the driver error, other than E11000
   */
  async function tryAcquire(key, owner) {
    try {
      const doc = await collection().findOneAndUpdate(
        { _id: key },
        [{
          $set: {
            // $literal: stored as given, never read as an expression or a field path.
            owner: { $cond: [FREE, { $literal: owner }, '$owner'] },
            expiresAt: { $cond: [FREE, { $add: ['$$NOW', settings.leaseMs] }, '$expiresAt'] },
          },
        }],
        { upsert: true, returnDocument: 'after', projection: { _id: 0, owner: 1 } }
      );
      return Boolean(doc) && doc.owner === owner;
    } catch (err) {
      // Lost the race to insert a missing lease: someone else holds it now.
      if (err && err.code === DUPLICATE_KEY) return false;
      throw err;
    }
  }

  /** @param {Lease} lease */
  function stopRenewing(lease) {
    if (lease.timer) clearInterval(lease.timer);
    lease.timer = null;
  }

  /** @param {Lease} lease */
  function renew(lease) {
    if (lease.renewing || lease.lost || lease.released) return;
    const id = accountIdOf(lease.key);
    if (performance.now() - lease.since > settings.maxHoldMs) {
      stopRenewing(lease);
      console.warn(
        `Account lease: a write of github_id ${id} has held its lease for over ${settings.maxHoldMs} ms; `
        + `no longer renewing it (it expires within ${settings.leaseMs} ms)`
      );
      return;
    }
    lease.renewing = (async () => {
      try {
        const result = await collection().updateOne(
          { _id: lease.key, owner: lease.owner },
          [{ $set: { expiresAt: { $add: ['$$NOW', settings.leaseMs] } } }]
        );
        if (result.matchedCount === 0 && !lease.released) {
          lease.lost = true;
          stopRenewing(lease);
          console.warn(
            `Account lease: lost the lease of github_id ${id} while its write was running (it expired or `
            + 'another instance took it over); this write may overlap another write of the account'
          );
        }
      } catch (err) {
        if (!lease.released) {
          console.warn(`Account lease: could not renew the lease of github_id ${id} (${describeDriverError(err)})`);
        }
      } finally {
        lease.renewing = null;
      }
    })();
  }

  /**
   * @param {string} key
   * @param {string} owner
   * @returns {Lease} a lease this owner holds, renewed until released
   */
  function startHolding(key, owner) {
    const lease = { key, owner, since: performance.now(), timer: null, renewing: null, lost: false, released: false };
    lease.timer = setInterval(() => renew(lease), settings.renewMs);
    held.set(owner, lease);
    return lease;
  }

  /**
   * Frees the lease if this owner still holds it. Never throws: an error is logged (the lease then
   * expires on its own). Idempotent.
   * @param {Lease} lease
   * @returns {Promise<void>}
   */
  async function release(lease) {
    if (lease.released) return;
    lease.released = true;
    stopRenewing(lease);
    held.delete(lease.owner);
    try {
      await collection().deleteOne({ _id: lease.key, owner: lease.owner });
    } catch (err) {
      console.warn(
        `Account lease: could not release the lease of github_id ${accountIdOf(lease.key)} `
        + `(${describeDriverError(err)}); it expires within ${settings.leaseMs} ms`
      );
    }
  }

  /**
   * Takes the lease of `key`, waiting until `deadline` (performance.now() ms) at the latest.
   * @param {string} key
   * @param {number} deadline
   * @returns {Promise<Lease>}
   * @throws {ProfileBusyError} held elsewhere until the deadline, or this instance is closing
   * @throws {SharedStateError} MongoDB failed the acquire
   */
  async function acquire(key, deadline) {
    const owner = crypto.randomBytes(OWNER_BYTES).toString('hex');
    let backoff = BACKOFF_MIN_MS;
    for (;;) {
      if (closed) throw closingError();
      let acquired;
      try {
        acquired = await tryAcquire(key, owner);
      } catch (err) {
        // The update may have been applied before its reply was lost: free it, so the account is
        // not blocked for a whole lease. Best effort and not awaited (MongoDB is failing); the
        // acquire error is what gets logged (by the error handler, or the sign-in refresh).
        collection().deleteOne({ _id: key, owner }).catch(() => {});
        throw new SharedStateError('account_leases acquire', err);
      }
      if (acquired) {
        const lease = startHolding(key, owner);
        if (closed) {
          await release(lease);
          throw closingError();
        }
        return lease;
      }
      const left = deadline - performance.now();
      if (left <= 0) {
        throw new ProfileBusyError('Could not take the account lease: another write of this account is running');
      }
      // Full jitter between half and all of the current step, so waiting instances spread out.
      await sleep(Math.max(1, Math.min(left, backoff * (0.5 + Math.random() / 2))));
      backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
    }
  }

  /**
   * Waits for the bus publishes a task made, at most publishWaitMs (or until close()).
   * @param {Promise<void>[]} published
   * @param {string[]} keys
   */
  async function settle(published, keys) {
    if (published.length === 0) return;
    let wake;
    const cutShort = new Promise((resolve) => { wake = resolve; });
    const timer = setTimeout(() => wake(true), settings.publishWaitMs);
    const onClose = () => wake(false);
    wakers.add(onClose);
    const timedOut = await Promise.race([Promise.all(published).then(() => false), cutShort]);
    clearTimeout(timer);
    wakers.delete(onClose);
    if (timedOut) {
      console.warn(
        `Account lease: the live events of a write of github_id ${keys.map(accountIdOf).join(', github_id ')} `
        + `were not on the bus after ${settings.publishWaitMs} ms; releasing its lease anyway`
      );
    }
  }

  /**
   * Runs `task` holding the leases of every key in `keys` (duplicates ignored), taken in sorted
   * order. Called by the local queue once it holds the same keys (utils/keyedQueue.js `hold`).
   * @template T
   * @param {string[]} keys
   * @param {() => Promise<T>} task
   * @returns {Promise<T>} the task's own result or rejection
   * @throws {ProfileBusyError} a lease stayed held elsewhere for acquireTimeoutMs, or closing
   * @throws {SharedStateError} MongoDB failed an acquire
   */
  async function hold(keys, task) {
    const sorted = [...new Set(keys)].sort();
    const deadline = performance.now() + settings.acquireTimeoutMs;
    /** @type {Lease[]} */
    const leases = [];
    try {
      for (const key of sorted) leases.push(await acquire(key, deadline));
    } catch (err) {
      await Promise.all(leases.map(release));
      throw err;
    }
    let published = [];
    try {
      const run = publishes ? publishes.collect(task) : { result: Promise.resolve().then(task), published };
      published = run.published;
      return await run.result;
    } finally {
      await settle(published, sorted);
      await Promise.all(leases.map(release));
    }
  }

  /**
   * Stops every renewal, releases the leases still held (best effort, at most closeTimeoutMs) and
   * refuses new acquisitions. Idempotent.
   * @returns {Promise<void>}
   */
  function close() {
    if (closing) return closing;
    closed = true;
    [...wakers].forEach((wake) => wake());
    const leases = [...held.values()];
    leases.forEach(stopRenewing);
    let timer;
    closing = Promise.race([
      Promise.all(leases.map(release)),
      new Promise((resolve) => { timer = setTimeout(resolve, settings.closeTimeoutMs); }),
    ]).then(() => { clearTimeout(timer); });
    return closing;
  }

  return {
    hold,
    close,
    /** @returns {{ closed: boolean, held: string[] }} the keys this instance holds a lease of (tests) */
    status: () => ({ closed, held: [...held.values()].map(({ key }) => key) }),
    settings,
  };
}

module.exports = { createAccountLeases, DEFAULTS, BACKOFF_MIN_MS, BACKOFF_MAX_MS, accountIdOf };
