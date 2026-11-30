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
// instances poll with a jittered backoff. One fairness rule (QA-MI3-5): a waiting acquirer
// registers in the lease (`waiter`, `waiterAt`, refreshed by each of its polls); while that
// registration is live (younger than `handoffMs`, 500 ms) a free lease can be taken only by that
// waiter, so the releasing instance's next write cannot take it straight back. Only one waiter is
// registered at a time (the first; others take over a stale registration): no FIFO among several.
//
// Lease document: { _id: key, owner, expiresAt, waiter?, waiterAt?, lastEvent? }. Every time is
// MongoDB's clock ($$NOW), never an instance's, so skewed instance clocks agree on expiry.
//   acquire  one atomic findOneAndUpdate upsert on { _id: key } whose update pipeline takes the
//            lease only if it is free (no document, expiresAt passed by $$NOW, or no date) and not
//            reserved for another live waiter, and otherwise leaves the holder unchanged; the
//            returned owner says who holds it. (The condition cannot go into the filter: MongoDB
//            refuses $expr in an upsert's query, error 224.) A held lease whose expiresAt is more
//            than one lease length ahead ($$NOW + leaseMs: a hand-edited date, or written before
//            mongod's clock stepped back) is cut back to $$NOW + leaseMs by the attempt, so it
//            blocks the account for one lease length at most (QA-MI3-3); no live holder ever
//            stores more. Contention ("someone else's owner", or E11000 when two insert a missing
//            lease) is retried with a jittered exponential backoff (BACKOFF_MIN_MS to
//            BACKOFF_MAX_MS) until `acquireTimeoutMs` (5 s) after the REQUEST ARRIVED (keyedQueue
//            passes `arrivedAt`, QA-MI3-2; the sign-in login refresh uses
//            `signInAcquireTimeoutMs`, 1 s, QA-MI3-6), always at least one attempt, then
//            ProfileBusyError (503 profile_busy, Retry-After: 1), after removing its waiter
//            registration. A MongoDB error fails closed: SharedStateError (500 internal_error),
//            after a best-effort release in case the write was applied.
//   renew    every `renewMs` (5 s) while the write runs: expiresAt = $$NOW + `leaseMs` (15 s),
//            only where { _id, owner } still match. So a lease does not expire while its holder
//            works, and expires within leaseMs of a holder crashing. Renewal stops after
//            `maxHoldMs` (60 s; a write stuck on a dead connection must not block the account on
//            every instance for ever: its lease then expires leaseMs later). A mongod clock step
//            FORWARD of more than leaseMs - renewMs (10 s) between two renewals expires a live
//            lease early (it can then be taken over: the lost-lease case below).
//   release  a conditional update on { _id, owner }: never frees a lease someone else took over.
//            It frees the lease (owner null, expiresAt = $$NOW) and keeps the document, with the
//            watermark below; the TTL index removes it about a minute later.
// Lost lease (renewal matched nothing: it expired, e.g. MongoDB unreachable for longer than
// leaseMs, or the TTL monitor removed it, and maybe another instance took it): one warning line
// (the account id only) and renewal stops. The write in flight is NOT aborted (a MongoDB write
// cannot be stopped halfway, and its database part may be done): it runs to the end and its
// request answers as usual; its release then matches nothing. Residual risk, accepted: on a
// standalone mongod there are no fencing tokens, so a holder that lost its lease can overlap the
// next holder's write of the same account. Every devOwnership write is still a conditional
// single-document update matching the stored state it read, so an overlap makes one of them miss
// and retry, or answer from a stale read (the same as two writes racing before the lock existed);
// only the order of their live events is not guaranteed then.
//
// Answer first, release after (QA-MI3-4): hold() answers the task's result as soon as the task
// settles; the bus wait and the release follow in the background, and the local queue keeps the
// keys until they are done (`settled`), so the next local write of the account still waits.
//
// Event order (QA-MI3-1). What is guaranteed, within publishWaitMs and watermarkWaitMs:
//   - the bus: the lease is released only once the task's bus publishes settled (at most
//     `publishWaitMs`, 2 s, logged when cut short), so the next holder, on any instance, publishes
//     after it. Watchers on any third instance get one account's events in database order.
//   - the next holder's own sockets: the previous holder's event reaches them through this
//     instance's bus tailer, which may lag behind. The release stores a watermark in the lease:
//     `lastEvent: { origin, id, at }`, the bus `_id` of the holder's last written event (a holder
//     that wrote none keeps the previous one). The next holder, if the watermark is another
//     instance's and recent (younger than WATERMARK_WINDOW_MS), and its tailer has not handled
//     that event yet (devEventBus.js whenPushed), runs its task at once but holds its LOCAL pushes
//     behind a fence until its tailer has (at most `watermarkWaitMs`, 2 s, logged rate limited);
//     its bus publishes are not held. The local pushes of one account on one instance also stay
//     behind the previous write's fence. So watchers on the instance making the next write get
//     the events in database order too. Not covered: a bus without tailing here (disabled or
//     stopped: no wait), a tailer lagging more than the window or the wait, a lost lease.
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
// still holds (best effort, at most `closeTimeoutMs`, 2 s), wakes waiting acquirers and refuses new
// acquisitions with ProfileBusyError (a client retries, e.g. on another instance). No timer
// outlives close(). A task still running then loses its lease early (it finishes without it);
// QA accepted that for now. A future graceful shutdown should first stop taking requests and wait
// (bounded) for running tasks, and only then release their leases.
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const AccountLease = require('../models/AccountLease');
const { ProfileBusyError } = require('./profileBusyError');
const { SharedStateError, describeDriverError } = require('./sharedStateError');

const DEFAULTS = Object.freeze({
  leaseMs: 15000,
  renewMs: 5000,
  acquireTimeoutMs: 5000,
  signInAcquireTimeoutMs: 1000,
  maxHoldMs: 60000,
  publishWaitMs: 2000,
  watermarkWaitMs: 2000,
  handoffMs: 500,
  closeTimeoutMs: 2000,
});
const OPTION_NAMES = Object.keys(DEFAULTS);
const BACKOFF_MIN_MS = 5;
const BACKOFF_MAX_MS = 200;
// A watermark older than this is taken as handled: the bus tailer handles events within
// milliseconds, and remembers handled ones for 10 s (devEventBus.js DEDUPE_SECONDS), so a recent
// one that is not remembered is really still on its way.
const WATERMARK_WINDOW_MS = 5000;
const WARN_INTERVAL_MS = 60000;
const DUPLICATE_KEY = 11000;
const OWNER_BYTES = 16;
const noop = () => {};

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
 * @typedef {{ origin: unknown, id: unknown, age: unknown } | null} Watermark
 * @typedef {{ key: string, owner: string, since: number, timer: NodeJS.Timeout | null,
 *   renewing: Promise<void> | null, lost: boolean, released: boolean, watermark: Watermark }} Lease
 * @typedef {{
 *   hold: <T>(keys: string[], task: () => Promise<T>, options?: import('./keyedQueue').HoldOptions)
 *     => { result: Promise<T>, settled: Promise<void> },
 *   close: () => Promise<void>,
 *   status: () => { closed: boolean, held: string[] },
 *   settings: typeof DEFAULTS,
 * }} AccountLeases
 */

/**
 * One instance's view of the account leases.
 * @param {Partial<typeof DEFAULTS> & {
 *   publishes?: import('./publishTracker').PublishTracker | null,
 *   bus?: Pick<import('../services/devEventBus').DevEventBus, 'origin' | 'isPushed' | 'whenPushed'> | null,
 *   collection?: () => import('mongodb').Collection,
 * }} [options] - the times (ms; tests shorten them), the context's publish tracker (none: no
 *   publish wait), its bus (none: no watermarks) and the collection (default: `account_leases`
 *   through Mongoose's connection)
 * @returns {AccountLeases}
 */
function createAccountLeases({
  publishes = null,
  bus = null,
  collection = () => AccountLease.collection,
  ...times
} = {}) {
  const settings = settingsFrom(times);
  const nowPlusLease = { $add: ['$$NOW', settings.leaseMs] };
  let closed = false;
  /** @type {Promise<void> | null} */
  let closing = null;
  /** @type {Map<string, Lease>} owner -> lease, every lease this instance holds */
  const held = new Map();
  /** @type {Map<string, { promise: Promise<void>, done: boolean }>} key -> local pushes still fenced */
  const localTails = new Map();
  /** @type {Set<() => void>} wake the backoff sleeps and the publish waits (close) */
  const wakers = new Set();
  let unloggedWatermarks = 0;
  let lastWatermarkWarning = -Infinity;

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
   * @param {string} owner
   * @returns {object} the aggregation condition "another acquirer's waiter registration is live"
   */
  function reservedForOther(owner) {
    return {
      $and: [
        { $eq: [{ $type: '$waiter' }, 'string'] },
        { $ne: ['$waiter', { $literal: owner }] },
        { $eq: [{ $type: '$waiterAt' }, 'date'] },
        { $gt: ['$waiterAt', { $subtract: ['$$NOW', settings.handoffMs] }] },
      ],
    };
  }

  /**
   * One acquire attempt.
   * @param {string} key
   * @param {string} owner
   * @returns {Promise<{ acquired: boolean, watermark: Watermark }>} acquired: this owner holds it now
   * @throws the driver error, other than E11000
   */
  async function tryAcquire(key, owner) {
    const reserved = reservedForOther(owner);
    const take = { $and: [FREE, { $not: [reserved] }] };
    try {
      const doc = await collection().findOneAndUpdate(
        { _id: key },
        [{
          $set: {
            // $literal: stored as given, never read as an expression or a field path.
            owner: { $cond: [take, { $literal: owner }, '$owner'] },
            // Held: never further ahead than one lease length (QA-MI3-3).
            expiresAt: { $cond: [take, nowPlusLease, { $cond: [FREE, '$expiresAt', { $min: ['$expiresAt', nowPlusLease] }] }] },
            // Taken: no waiter. Not taken: keep a live waiter of another acquirer, else register.
            waiter: { $cond: [take, '$$REMOVE', { $cond: [reserved, '$waiter', { $literal: owner }] }] },
            waiterAt: { $cond: [take, '$$REMOVE', { $cond: [reserved, '$waiterAt', '$$NOW'] }] },
          },
        }],
        {
          upsert: true,
          returnDocument: 'after',
          projection: {
            _id: 0,
            owner: 1,
            lastEvent: 1,
            lastEventAge: {
              $cond: [{ $eq: [{ $type: '$lastEvent.at' }, 'date'] }, { $subtract: ['$$NOW', '$lastEvent.at'] }, null],
            },
          },
        }
      );
      if (!doc || doc.owner !== owner) return { acquired: false, watermark: null };
      const last = doc.lastEvent && typeof doc.lastEvent === 'object' ? doc.lastEvent : null;
      return { acquired: true, watermark: last ? { origin: last.origin, id: last.id, age: doc.lastEventAge } : null };
    } catch (err) {
      // Lost the race to insert a missing lease: someone else holds it now.
      if (err && err.code === DUPLICATE_KEY) return { acquired: false, watermark: null };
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
          [{ $set: { expiresAt: nowPlusLease } }]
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
   * @param {Watermark} watermark - what the lease held when taken
   * @returns {Lease} a lease this owner holds, renewed until released
   */
  function startHolding(key, owner, watermark) {
    const lease = {
      key, owner, since: performance.now(), timer: null, renewing: null, lost: false, released: false, watermark,
    };
    lease.timer = setInterval(() => renew(lease), settings.renewMs);
    held.set(owner, lease);
    return lease;
  }

  /**
   * Frees the lease if this owner still holds it, recording `lastEventId` (this holder's last bus
   * event) as its watermark. Never throws: an error is logged (the lease then expires on its own).
   * Idempotent.
   * @param {Lease} lease
   * @param {unknown} [lastEventId]
   * @returns {Promise<void>}
   */
  async function release(lease, lastEventId = null) {
    if (lease.released) return;
    lease.released = true;
    stopRenewing(lease);
    held.delete(lease.owner);
    const set = { owner: null, expiresAt: '$$NOW' };
    if (lastEventId && bus) {
      set.lastEvent = { origin: { $literal: bus.origin }, id: { $literal: lastEventId }, at: '$$NOW' };
    }
    try {
      await collection().updateOne({ _id: lease.key, owner: lease.owner }, [{ $set: set }]);
    } catch (err) {
      console.warn(
        `Account lease: could not release the lease of github_id ${accountIdOf(lease.key)} `
        + `(${describeDriverError(err)}); it expires within ${settings.leaseMs} ms`
      );
    }
  }

  /**
   * Takes the lease of `key`, retrying until `deadline` (performance.now() ms); at least once.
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
      let attempt;
      try {
        attempt = await tryAcquire(key, owner);
      } catch (err) {
        // The update may have been applied before its reply was lost: free it, so the account is
        // not blocked for a whole lease. Best effort and not awaited (MongoDB is failing); the
        // acquire error is what gets logged (by the error handler, or the sign-in refresh).
        collection().updateOne({ _id: key, owner }, [{ $set: { owner: null, expiresAt: '$$NOW' } }]).catch(noop);
        throw new SharedStateError('account_leases acquire', err);
      }
      if (attempt.acquired) {
        const lease = startHolding(key, owner, attempt.watermark);
        if (closed) {
          await release(lease);
          throw closingError();
        }
        return lease;
      }
      const left = deadline - performance.now();
      if (left <= 0) {
        // Give the turn back: this acquirer no longer waits.
        await collection().updateOne({ _id: key, waiter: owner }, { $unset: { waiter: '', waiterAt: '' } }).catch(noop);
        throw new ProfileBusyError('Could not take the account lease: another write of this account is running');
      }
      // Full jitter between half and all of the current step, so waiting instances spread out.
      await sleep(Math.max(1, Math.min(left, backoff * (0.5 + Math.random() / 2))));
      backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
    }
  }

  /** One line for watermark waits cut short, at most every WARN_INTERVAL_MS (with the count). */
  function warnWatermark(key) {
    unloggedWatermarks += 1;
    const now = performance.now();
    if (now - lastWatermarkWarning < WARN_INTERVAL_MS) return;
    console.warn(
      `Account lease: the previous live event of github_id ${accountIdOf(key)} had not reached this instance's `
      + `sockets after ${settings.watermarkWaitMs} ms; pushing anyway (${unloggedWatermarks} time(s) since the last line)`
    );
    unloggedWatermarks = 0;
    lastWatermarkWarning = now;
  }

  /**
   * What the task's local pushes must wait for: the previous write's fenced pushes of the same
   * keys on this instance, and the previous holder's last event if this instance's tailer has not
   * handled it yet.
   * @param {Lease[]} leases
   * @returns {Promise<void> | null} null: nothing to wait for (push at once)
   */
  function fenceFor(leases) {
    const waits = [];
    for (const lease of leases) {
      const tail = localTails.get(lease.key);
      if (tail && !tail.done) waits.push(tail.promise);
      const mark = lease.watermark;
      if (!bus || !mark || !mark.id || mark.origin === bus.origin) continue;
      if (typeof mark.age !== 'number' || mark.age < 0 || mark.age >= WATERMARK_WINDOW_MS) continue;
      if (bus.isPushed(mark.id)) continue;
      waits.push(bus.whenPushed(mark.id, settings.watermarkWaitMs).then((outcome) => {
        if (outcome === 'timeout') warnWatermark(lease.key);
      }));
    }
    return waits.length > 0 ? Promise.all(waits).then(noop, noop) : null;
  }

  /**
   * Keeps the fence of a write that ran, so the next write of these keys on this instance pushes
   * after its deferred pushes (registered on the fence before this).
   * @param {string[]} keys
   * @param {Promise<void> | null} fence
   */
  function keepFence(keys, fence) {
    if (!fence) return;
    for (const key of keys) {
      const entry = { promise: fence.then(noop), done: false };
      entry.promise.then(() => {
        entry.done = true;
        if (localTails.get(key) === entry) localTails.delete(key);
      });
      localTails.set(key, entry);
    }
  }

  /**
   * Waits for the bus publishes a task made, at most publishWaitMs (or until close()).
   * @param {Promise<unknown>[]} published
   * @param {string[]} keys
   * @returns {Promise<unknown>} the `_id` of the last one written, or null (none, or cut short)
   */
  async function settle(published, keys) {
    if (published.length === 0) return null;
    let wake;
    const cutShort = new Promise((resolve) => { wake = resolve; });
    const timer = setTimeout(() => wake('timeout'), settings.publishWaitMs);
    const onClose = () => wake('closed');
    wakers.add(onClose);
    const outcome = await Promise.race([Promise.all(published), cutShort]);
    clearTimeout(timer);
    wakers.delete(onClose);
    if (outcome === 'timeout') {
      console.warn(
        `Account lease: the live events of a write of github_id ${keys.map(accountIdOf).join(', github_id ')} `
        + `were not on the bus after ${settings.publishWaitMs} ms; releasing its lease anyway`
      );
    }
    if (!Array.isArray(outcome)) return null;
    const written = outcome.filter(Boolean);
    return written.length > 0 ? written[written.length - 1] : null;
  }

  /**
   * Runs `task` holding the leases of every key in `keys` (duplicates ignored), taken in sorted
   * order. Called by the local queue once it holds the same keys (utils/keyedQueue.js `hold`).
   * @template T
   * @param {string[]} keys
   * @param {() => Promise<T>} task
   * @param {import('./keyedQueue').HoldOptions} [options] - `arrivedAt`: when the request arrived
   *   (the wait budget runs from then); `acquireTimeoutMs`: a budget for this call
   * @returns {{ result: Promise<T>, settled: Promise<void> }} `result`: the task's own result or
   *   rejection, or ProfileBusyError (a lease stayed held elsewhere, or closing) /
   *   SharedStateError (MongoDB failed an acquire); `settled` (never rejects): the publishes were
   *   waited for and the leases released
   */
  function hold(keys, task, { arrivedAt, acquireTimeoutMs } = {}) {
    const sorted = [...new Set(keys)].sort();
    const budget = acquireTimeoutMs === undefined ? settings.acquireTimeoutMs : acquireTimeoutMs;
    const deadline = (arrivedAt === undefined ? performance.now() : arrivedAt) + budget;
    let markSettled;
    const settled = new Promise((resolve) => { markSettled = resolve; });
    const result = (async () => {
      /** @type {Lease[]} */
      const leases = [];
      try {
        for (const key of sorted) leases.push(await acquire(key, deadline));
      } catch (err) {
        await Promise.all(leases.map((lease) => release(lease)));
        markSettled();
        throw err;
      }
      const fence = fenceFor(leases);
      const run = publishes
        ? publishes.collect(task, { fence })
        : { result: Promise.resolve().then(task), published: [] };
      run.result.then(noop, noop)
        .then(async () => {
          keepFence(sorted, fence);
          const lastEventId = await settle(run.published, sorted);
          await Promise.all(leases.map((lease) => release(lease, lastEventId)));
        })
        .then(markSettled, markSettled);
      return run.result;
    })();
    return { result, settled };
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
      Promise.all(leases.map((lease) => release(lease))),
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

module.exports = {
  createAccountLeases, DEFAULTS, BACKOFF_MIN_MS, BACKOFF_MAX_MS, WATERMARK_WINDOW_MS, accountIdOf,
};
