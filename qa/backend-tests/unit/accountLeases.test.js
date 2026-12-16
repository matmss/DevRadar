// dev/backend/src/utils/accountLeases.js (multi-instance PR3): the per-account lease under the
// local write queue. These tests drive it against an in-memory stand-in for the account_leases
// collection (Jest cannot reach a real mongod here, see qa/backend-tests/features/account-lease.feature
// and mi-pr3-review.feature for the real thing): budgets, error mapping, the publish wait, the
// watermark fence, renew/lost handling, close() and what gets logged. The stand-in reads the lease
// length and the owner token from the update pipeline the module sends, so it also pins that
// shape. It does not model the waiter registration (QA-MI3-5, covered by the Cucumber scenario).
const { ObjectId } = require('../../../dev/backend/node_modules/mongoose').mongo;
const { createAccountLeases, accountIdOf } = require('../../../dev/backend/src/utils/accountLeases');
const { createPublishTracker } = require('../../../dev/backend/src/utils/publishTracker');
const { isProfileBusy } = require('../../../dev/backend/src/utils/profileBusyError');
const { SharedStateError } = require('../../../dev/backend/src/utils/sharedStateError');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const KEY = 'github_id:810438';

/**
 * An in-memory account_leases collection with MongoDB's semantics for what the module sends.
 * `calls` records every call (method, filter, update).
 */
function fakeCollection() {
  const docs = new Map();
  const calls = [];
  const collection = {
    docs,
    calls,
    reservedForOther: false,
    async findOneAndUpdate(filter, pipeline, options) {
      calls.push(['findOneAndUpdate', filter, options]);
      const { owner, expiresAt } = pipeline[0].$set;
      if (owner === undefined) {
        // carry: renew by owner, report whether another acquirer's waiter is live
        const held = docs.get(filter._id);
        if (!held || held.owner !== filter.owner) return null;
        held.expiresAt = new Date(Date.now() + expiresAt.$add[1]);
        return { reserved: collection.reservedForOther };
      }
      const token = owner.$cond[1].$literal;
      const leaseMs = expiresAt.$cond[1].$add[1];
      const doc = docs.get(filter._id);
      const free = !doc || !(doc.expiresAt instanceof Date) || doc.expiresAt.getTime() <= Date.now();
      if (free) docs.set(filter._id, { ...(doc || {}), owner: token, expiresAt: new Date(Date.now() + leaseMs) });
      const after = docs.get(filter._id);
      return {
        owner: after.owner,
        lastEvent: after.lastEvent,
        lastEventAge: after.lastEvent ? Date.now() - after.lastEvent.at.getTime() : null,
      };
    },
    async updateOne(filter, update) {
      calls.push(['updateOne', filter, update]);
      const doc = docs.get(filter._id);
      if (!doc || (filter.owner !== undefined && doc.owner !== filter.owner)) return { matchedCount: 0, modifiedCount: 0 };
      if (!Array.isArray(update)) return { matchedCount: 1, modifiedCount: 0 }; // waiter cleanup
      const set = update[0].$set;
      if (set.owner === null) {
        // release: free it, keep the document (and record the watermark)
        doc.owner = null;
        doc.expiresAt = new Date();
        if (set.lastEvent) doc.lastEvent = { origin: set.lastEvent.origin.$literal, id: set.lastEvent.id.$literal, at: new Date() };
      } else {
        doc.expiresAt = new Date(Date.now() + set.expiresAt.$add[1]);
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
  return collection;
}

/** @returns {boolean} whether `key` is held (an owner and a future expiry) */
function isHeld(collection, key) {
  const doc = collection.docs.get(key);
  return Boolean(doc && doc.owner && doc.expiresAt > new Date());
}

/** A bus stand-in: `push(id)` marks an event as handled by this instance's tailer. */
function fakeBus(origin = 'b'.repeat(24)) {
  const pushedIds = new Set();
  const waiters = new Map();
  return {
    origin,
    isPushed: (id) => pushedIds.has(String(id)),
    whenPushed: (id, ms) => new Promise((resolve) => {
      if (pushedIds.has(String(id))) { resolve('pushed'); return; }
      const timer = setTimeout(() => resolve('timeout'), ms);
      const list = waiters.get(String(id)) || [];
      list.push(() => { clearTimeout(timer); resolve('pushed'); });
      waiters.set(String(id), list);
    }),
    push(id) {
      pushedIds.add(String(id));
      (waiters.get(String(id)) || []).forEach((waiter) => waiter());
      waiters.delete(String(id));
    },
  };
}

/** @param {object} [options] */
function leasesOver(collection, options = {}) {
  return createAccountLeases({ collection: () => collection, ...options });
}

/** @returns {Promise<unknown>} the task's result, once the queue may go on (`settled`) */
async function holdAndAnswer(leases, keys, task, options) {
  const { result, settled } = leases.hold(keys, task, options);
  const outcome = await result.then((value) => ({ value }), (error) => ({ error }));
  await settled;
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

/** @returns {Promise<void>} once this instance holds (or has parked) no lease, at most 3 s */
async function untilReleased(leases) {
  const deadline = Date.now() + 3000;
  while (leases.status().held.length > 0 && Date.now() < deadline) await sleep(2);
}

/** @returns {Promise<unknown>} the task's result, after its leases were released (parked, then freed) */
async function holdAndSettle(leases, keys, task, options) {
  const outcome = await holdAndAnswer(leases, keys, task, options).then((value) => ({ value }), (error) => ({ error }));
  await untilReleased(leases);
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

let warnings;
let realWarn;
beforeEach(() => {
  warnings = [];
  realWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
});
afterEach(() => {
  console.warn = realWarn;
});

describe('createAccountLeases', () => {
  it('rejects lease times that cannot work', () => {
    expect(() => createAccountLeases({ leaseMs: 100, renewMs: 100 })).toThrow(/renewMs must be less than leaseMs/);
    expect(() => createAccountLeases({ acquireTimeoutMs: 0 })).toThrow(/positive integer/);
    expect(() => createAccountLeases({ leaseMs: 1.5 })).toThrow(/positive integer/);
    expect(() => createAccountLeases({ handoffMs: -1 })).toThrow(/positive integer/);
  });

  it('holds the lease while the task runs, then frees it by its own owner token', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection);
    const result = await holdAndSettle(leases, [KEY], async () => {
      expect(leases.status().held).toEqual([KEY]);
      expect(collection.docs.get(KEY).owner).toMatch(/^[0-9a-f]{32}$/);
      return 'done';
    });
    expect(result).toBe('done');
    expect(isHeld(collection, KEY)).toBe(false);
    expect(leases.status().held).toEqual([]);
    const [, releaseFilter, releaseUpdate] = collection.calls.filter(([method]) => method === 'updateOne').pop();
    expect(Object.keys(releaseFilter).sort()).toEqual(['_id', 'owner']);
    expect(releaseUpdate[0].$set).toEqual({ owner: null, expiresAt: '$$NOW' });
    await leases.close();
  });

  it('answers the task before the lease work after it is done (QA-MI3-4)', async () => {
    const collection = fakeCollection();
    const publishes = createPublishTracker();
    const leases = leasesOver(collection, { publishes });
    let publishDone;
    const { result, settled } = leases.hold([KEY], async () => {
      publishes.track(new Promise((resolve) => { publishDone = resolve; }));
      return 'answer';
    });
    await expect(result).resolves.toBe('answer');
    await settled; // the local queue may go on
    expect(isHeld(collection, KEY)).toBe(true); // still held (parked): waiting for the publish
    expect(leases.status().parked).toEqual([KEY]);
    publishDone(new ObjectId());
    await untilReleased(leases);
    expect(isHeld(collection, KEY)).toBe(false);
    await leases.close();
  });

  it('waits for a lease held elsewhere, then answers ProfileBusyError after the bounded wait', async () => {
    const collection = fakeCollection();
    collection.docs.set(KEY, { owner: 'elsewhere', expiresAt: new Date(Date.now() + 60000) });
    const leases = leasesOver(collection, { acquireTimeoutMs: 150 });
    const started = Date.now();
    let ran = false;
    const err = await holdAndSettle(leases, [KEY], async () => { ran = true; }).catch((e) => e);
    expect(isProfileBusy(err)).toBe(true);
    expect(ran).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(Date.now() - started).toBeLessThan(1000);
    const attempts = collection.calls.filter(([method]) => method === 'findOneAndUpdate').length;
    expect(attempts).toBeGreaterThan(2); // retried with backoff, not once
    expect(collection.docs.get(KEY).owner).toBe('elsewhere');
    // gave its waiter registration back
    const cleanup = collection.calls.find(([method, filter]) => method === 'updateOne' && filter.waiter);
    expect(cleanup && cleanup[2]).toEqual({ $unset: { waiter: '', waiterAt: '' } });
    await leases.close();
  });

  it('counts the budget from the request\'s arrival, not from when it asks (QA-MI3-2)', async () => {
    const collection = fakeCollection();
    collection.docs.set(KEY, { owner: 'elsewhere', expiresAt: new Date(Date.now() + 60000) });
    const leases = leasesOver(collection, { acquireTimeoutMs: 150 });
    const started = Date.now();
    const err = await holdAndSettle(leases, [KEY], async () => {}, { arrivedAt: require('perf_hooks').performance.now() - 1000 })
      .catch((e) => e);
    expect(isProfileBusy(err)).toBe(true);
    expect(Date.now() - started).toBeLessThan(100);
    // one attempt still: a free lease is taken however late
    expect(collection.calls.filter(([method]) => method === 'findOneAndUpdate')).toHaveLength(1);
    collection.docs.delete(KEY);
    await expect(holdAndSettle(leases, [KEY], async () => 'late but free', { arrivedAt: 0 })).resolves.toBe('late but free');
    await leases.close();
  });

  it('a per-call budget replaces the default (the sign-in refresh, QA-MI3-6)', async () => {
    const collection = fakeCollection();
    collection.docs.set(KEY, { owner: 'elsewhere', expiresAt: new Date(Date.now() + 60000) });
    const leases = leasesOver(collection);
    const started = Date.now();
    const err = await holdAndSettle(leases, [KEY], async () => {}, { acquireTimeoutMs: 80 }).catch((e) => e);
    expect(isProfileBusy(err)).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
    expect(leases.settings.signInAcquireTimeoutMs).toBe(1000);
    await leases.close();
  });

  it('a timeout on the second key releases the first one', async () => {
    const collection = fakeCollection();
    const other = 'github_id:999';
    collection.docs.set(other, { owner: 'elsewhere', expiresAt: new Date(Date.now() + 60000) });
    const leases = leasesOver(collection, { acquireTimeoutMs: 100 });
    const err = await holdAndSettle(leases, [other, KEY], async () => {}).catch((e) => e);
    expect(isProfileBusy(err)).toBe(true);
    expect(isHeld(collection, KEY)).toBe(false);
    expect(collection.docs.get(other).owner).toBe('elsewhere');
    await leases.close();
  });

  it('takes the leases of several keys in sorted order', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection);
    await holdAndSettle(leases, ['github_id:2', 'github_id:10', 'github_id:2'], async () => {});
    const order = collection.calls.filter(([method]) => method === 'findOneAndUpdate').map(([, filter]) => filter._id);
    expect(order).toEqual(['github_id:10', 'github_id:2']);
    await leases.close();
  });

  it('a MongoDB error fails closed (SharedStateError, no key in the message) after a best-effort release', async () => {
    const collection = fakeCollection();
    collection.findOneAndUpdate = async (filter) => {
      const err = new Error(`failure, filter { _id: "${filter._id}" }`);
      err.name = 'MongoServerError';
      err.code = 50;
      err.codeName = 'MaxTimeMSExpired';
      throw err;
    };
    const leases = leasesOver(collection);
    const err = await holdAndSettle(leases, [KEY], async () => {}).catch((e) => e);
    expect(err).toBeInstanceOf(SharedStateError);
    expect(isProfileBusy(err)).toBe(false);
    expect(err.message).toBe('account_leases acquire failed: MongoServerError (code 50 MaxTimeMSExpired)');
    expect(err.message).not.toContain('810438');
    await sleep(0);
    const release = collection.calls.find(([method]) => method === 'updateOne');
    expect(release && release[1]._id).toBe(KEY);
    expect(release[1].owner).toMatch(/^[0-9a-f]{32}$/);
    await leases.close();
  });

  it('a duplicate-key error is contention, not a failure', async () => {
    const collection = fakeCollection();
    const real = collection.findOneAndUpdate;
    let first = true;
    collection.findOneAndUpdate = async (...args) => {
      if (first) {
        first = false;
        throw Object.assign(new Error('E11000 duplicate key'), { name: 'MongoServerError', code: 11000 });
      }
      return real(...args);
    };
    const leases = leasesOver(collection);
    await expect(holdAndSettle(leases, [KEY], async () => 'ok')).resolves.toBe('ok');
    await leases.close();
  });

  it('a release error is logged (account id only) and does not fail the task', async () => {
    const collection = fakeCollection();
    const real = collection.updateOne;
    collection.updateOne = async (filter, update) => {
      if (Array.isArray(update) && update[0].$set.owner === null) {
        throw Object.assign(new Error('down'), { name: 'MongoNetworkError' });
      }
      return real(filter, update);
    };
    const leases = leasesOver(collection);
    await expect(holdAndSettle(leases, [KEY], async () => 'ok')).resolves.toBe('ok');
    expect(warnings).toEqual([
      'Account lease: could not release the lease of github_id 810438 (MongoNetworkError); it expires within 15000 ms',
    ]);
    await leases.close();
  });

  it('renews the lease while a long task runs, by owner', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection, { leaseMs: 100, renewMs: 30 });
    await holdAndSettle(leases, [KEY], async () => {
      const { owner } = collection.docs.get(KEY);
      await sleep(250);
      expect(collection.docs.get(KEY).owner).toBe(owner);
      expect(collection.docs.get(KEY).expiresAt.getTime()).toBeGreaterThan(Date.now());
    });
    const renewals = collection.calls.filter(([method, , update]) => method === 'updateOne' && update[0].$set.owner !== null);
    expect(renewals.length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(renewals[0][1]).sort()).toEqual(['_id', 'owner']);
    expect(warnings).toEqual([]);
    await leases.close();
  });

  it('a lost lease is logged once, renewal stops, and its release does not free the new holder', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection, { leaseMs: 100, renewMs: 20 });
    await holdAndSettle(leases, [KEY], async () => {
      collection.docs.set(KEY, { owner: 'taken-over', expiresAt: new Date(Date.now() + 60000) });
      await sleep(120);
    });
    expect(collection.docs.get(KEY).owner).toBe('taken-over');
    expect(isHeld(collection, KEY)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(
      'Account lease: lost the lease of github_id 810438 while its write was running (it expired or another '
      + 'instance took it over); this write may overlap another write of the account'
    );
    await leases.close();
  });

  it('stops renewing after maxHoldMs, logged once', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection, { leaseMs: 100, renewMs: 20, maxHoldMs: 50 });
    await holdAndSettle(leases, [KEY], () => sleep(150));
    expect(warnings).toEqual([
      'Account lease: a write of github_id 810438 has held its lease for over 50 ms; no longer renewing it (it expires within 100 ms)',
    ]);
    await leases.close();
  });

  it('releases only after the bus publishes the task made, and records the last written one', async () => {
    const collection = fakeCollection();
    const publishes = createPublishTracker();
    const bus = fakeBus();
    const leases = leasesOver(collection, { publishes, bus });
    const first = new ObjectId();
    const log = [];
    await holdAndSettle(leases, [KEY], async () => {
      publishes.track(sleep(30).then(() => first));
      publishes.track(sleep(60).then(() => { log.push('published'); return null; })); // dropped
      log.push('task done');
    });
    log.push('released');
    expect(log).toEqual(['task done', 'published', 'released']);
    expect(collection.docs.get(KEY).lastEvent).toMatchObject({ origin: bus.origin, id: first });
    await leases.close();
  });

  it('waits at most publishWaitMs for a slow publish, then releases and logs one line', async () => {
    const collection = fakeCollection();
    const publishes = createPublishTracker();
    const leases = leasesOver(collection, { publishes, publishWaitMs: 50 });
    const started = Date.now();
    await holdAndSettle(leases, [KEY], async () => { publishes.track(new Promise(() => {})); });
    expect(Date.now() - started).toBeLessThan(500);
    expect(isHeld(collection, KEY)).toBe(false);
    expect(warnings).toEqual([
      'Account lease: the live events of a write of github_id 810438 were not on the bus after 50 ms; releasing its lease anyway',
    ]);
    await leases.close();
  });

  it('waits for publishes and releases also when the task fails', async () => {
    const collection = fakeCollection();
    const publishes = createPublishTracker();
    const leases = leasesOver(collection, { publishes });
    let published = false;
    const err = await holdAndSettle(leases, [KEY], async () => {
      publishes.track(sleep(30).then(() => { published = true; return null; }));
      throw new Error('task failed');
    }).catch((e) => e);
    expect(err.message).toBe('task failed');
    expect(published).toBe(true);
    expect(isHeld(collection, KEY)).toBe(false);
    await leases.close();
  });

  describe('carrying the lease over to the next local write (QA-MI3-7)', () => {
    it('the next write of the key runs under the parked lease at once, and one release follows both', async () => {
      const collection = fakeCollection();
      const publishes = createPublishTracker();
      const bus = fakeBus();
      const leases = leasesOver(collection, { publishes, bus });
      let slowPublish;
      await holdAndAnswer(leases, [KEY], async () => {
        publishes.track(new Promise((resolve) => { slowPublish = resolve; }));
      });
      const firstOwner = collection.docs.get(KEY).owner;
      const second = new ObjectId();
      const started = Date.now();
      await holdAndAnswer(leases, [KEY], async () => {
        expect(collection.docs.get(KEY).owner).toBe(firstOwner); // carried, not re-acquired
        publishes.track(Promise.resolve(second));
      });
      expect(Date.now() - started).toBeLessThan(100); // did not wait for the first write's publish
      expect(collection.calls.filter(([method, , options]) => method === 'findOneAndUpdate' && options.upsert)).toHaveLength(1);
      await sleep(20);
      expect(isHeld(collection, KEY)).toBe(true); // the release waits for the first write's publish too
      slowPublish(new ObjectId());
      await untilReleased(leases);
      expect(isHeld(collection, KEY)).toBe(false);
      expect(collection.docs.get(KEY).lastEvent.id).toBe(second);
      await leases.close();
    });

    it('does not carry over when another instance\'s waiter is registered: releases, then acquires', async () => {
      const collection = fakeCollection();
      const leases = leasesOver(collection);
      await holdAndAnswer(leases, [KEY], async () => {});
      const firstOwner = collection.docs.get(KEY).owner;
      collection.reservedForOther = true;
      await holdAndAnswer(leases, [KEY], async () => {
        expect(collection.docs.get(KEY).owner).not.toBe(firstOwner); // released, then acquired anew
      });
      await untilReleased(leases);
      await leases.close();
    });

    it('does not carry over a lease held for maxHoldMs in all', async () => {
      const collection = fakeCollection();
      const leases = leasesOver(collection, { maxHoldMs: 30 });
      await holdAndAnswer(leases, [KEY], () => sleep(40));
      const firstOwner = collection.docs.get(KEY).owner;
      await holdAndAnswer(leases, [KEY], async () => {
        expect(collection.docs.get(KEY).owner).not.toBe(firstOwner);
      });
      await untilReleased(leases);
      await leases.close();
    });
  });

  describe('superseded accounts (QA-MI3-8)', () => {
    it('after a watermark wait gives up, drops older bus events of the account up to that event, never newer ones', async () => {
      const id = new ObjectId();
      const publishes = createPublishTracker();
      const bus = fakeBus();
      const { Timestamp } = require('../../../dev/backend/node_modules/mongoose').mongo;
      bus.positionOf = async () => new Timestamp({ t: 100, i: 5 });
      const collection = fakeCollection();
      collection.docs.set(KEY, {
        owner: null, expiresAt: new Date(Date.now() - 1), lastEvent: { origin: 'a'.repeat(24), id, at: new Date() },
      });
      const leases = leasesOver(collection, { publishes, bus, watermarkWaitMs: 20 });
      let fence;
      await holdAndAnswer(leases, [KEY], async () => { fence = publishes.fence(); });
      await fence;
      await untilReleased(leases); // the release waited for the position to be recorded
      expect(leases.isSuperseded(810438, { _id: new ObjectId(), ts: new Timestamp({ t: 100, i: 4 }) })).toBe(true);
      expect(leases.isSuperseded(810438, { _id: new ObjectId(), ts: new Timestamp({ t: 100, i: 6 }) })).toBe(false);
      expect(leases.isSuperseded(999, { _id: new ObjectId(), ts: new Timestamp({ t: 1, i: 1 }) })).toBe(false);
      expect(leases.isSuperseded(810438, { _id: id, ts: new Timestamp({ t: 100, i: 5 }) })).toBe(true); // the mark
      expect(leases.isSuperseded(810438, { _id: new ObjectId(), ts: new Timestamp({ t: 1, i: 1 }) })).toBe(false); // cleared
      await leases.close();
    });

    it('with a failing position lookup, drops the account\'s bus events until the mark itself, then none', async () => {
      const id = new ObjectId();
      const publishes = createPublishTracker();
      const bus = fakeBus();
      bus.positionOf = async () => { throw new Error('slow or down'); };
      const collection = fakeCollection();
      collection.docs.set(KEY, {
        owner: null, expiresAt: new Date(Date.now() - 1), lastEvent: { origin: 'a'.repeat(24), id, at: new Date() },
      });
      const leases = leasesOver(collection, { publishes, bus, watermarkWaitMs: 20 });
      let fence;
      await holdAndAnswer(leases, [KEY], async () => { fence = publishes.fence(); });
      await fence;
      await untilReleased(leases);
      expect(leases.isSuperseded(810438, { _id: new ObjectId(), ts: null })).toBe(true); // older: before the mark
      expect(leases.isSuperseded(810438, { _id: id, ts: null })).toBe(true); // the mark: dropped, then cleared
      expect(leases.isSuperseded(810438, { _id: new ObjectId(), ts: null })).toBe(false);
      await leases.close();
    });

    it('drops nothing when the event is no longer on the bus', async () => {
      const publishes = createPublishTracker();
      const bus = fakeBus();
      bus.positionOf = async () => null;
      const collection = fakeCollection();
      collection.docs.set(KEY, {
        owner: null, expiresAt: new Date(Date.now() - 1), lastEvent: { origin: 'a'.repeat(24), id: new ObjectId(), at: new Date() },
      });
      const leases = leasesOver(collection, { publishes, bus, watermarkWaitMs: 20 });
      await holdAndSettle(leases, [KEY], async () => {});
      expect(leases.isSuperseded(810438, { _id: new ObjectId(), ts: null })).toBe(false);
      await leases.close();
    });
  });

  describe('the watermark fence (QA-MI3-1)', () => {
    /** A collection whose lease of KEY was released by another instance after event `id`. */
    function releasedByOther(id, ageMs = 10) {
      const collection = fakeCollection();
      collection.docs.set(KEY, {
        owner: null, expiresAt: new Date(Date.now() - 1), lastEvent: { origin: 'a'.repeat(24), id, at: new Date(Date.now() - ageMs) },
      });
      return collection;
    }

    it('fences the local pushes of the next holder until its tailer handled the previous event', async () => {
      const id = new ObjectId();
      const publishes = createPublishTracker();
      const bus = fakeBus();
      const leases = leasesOver(releasedByOther(id), { publishes, bus });
      let fence;
      const answer = await holdAndAnswer(leases, [KEY], async () => { fence = publishes.fence(); return 'ran at once'; });
      expect(answer).toBe('ran at once');
      expect(fence).toBeInstanceOf(Promise);
      let passed = false;
      fence.then(() => { passed = true; });
      await sleep(20);
      expect(passed).toBe(false);
      bus.push(id);
      await sleep(0);
      expect(passed).toBe(true);
      await leases.close();
    });

    it('no fence for an event already handled, an own event, an old watermark or no bus', async () => {
      const id = new ObjectId();
      const cases = [
        ['handled', releasedByOther(id), (() => { const bus = fakeBus(); bus.push(id); return bus; })()],
        ['own', releasedByOther(id), fakeBus('a'.repeat(24))],
        ['old', releasedByOther(id, 6000), fakeBus()],
        ['no bus', releasedByOther(id), null],
      ];
      for (const [name, collection, bus] of cases) {
        const publishes = createPublishTracker();
        const leases = leasesOver(collection, { publishes, bus });
        let fence = 'unset';
        await holdAndSettle(leases, [KEY], async () => { fence = publishes.fence(); });
        expect([name, fence]).toEqual([name, null]);
        await leases.close();
      }
    });

    it('gives up after watermarkWaitMs, logged rate limited', async () => {
      const publishes = createPublishTracker();
      const bus = fakeBus();
      const leases = leasesOver(releasedByOther(new ObjectId()), { publishes, bus, watermarkWaitMs: 30 });
      let fence;
      await holdAndAnswer(leases, [KEY], async () => { fence = publishes.fence(); });
      await fence;
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/^Account lease: the previous live event of github_id 810438 had not reached this instance's sockets after 30 ms/);
      await leases.close();
    });

    it('the next local write of the account stays behind a fence still pending', async () => {
      const id = new ObjectId();
      const publishes = createPublishTracker();
      const bus = fakeBus();
      const leases = leasesOver(releasedByOther(id), { publishes, bus });
      let first;
      let second;
      // The first write publishes its own event, so the second finds this instance's own watermark:
      // only the first write's pending fence can hold it.
      await holdAndAnswer(leases, [KEY], async () => {
        first = publishes.fence();
        publishes.track(Promise.resolve(new ObjectId()));
      });
      await holdAndAnswer(leases, [KEY], async () => { second = publishes.fence(); });
      expect(second).toBeInstanceOf(Promise);
      const order = [];
      second.then(() => order.push('second'));
      first.then(() => order.push('first'));
      bus.push(id);
      await sleep(5);
      expect(order).toEqual(['first', 'second']);
      await leases.close();
    });
  });

  it('close() frees held leases, stops waiting acquirers and refuses new ones', async () => {
    const collection = fakeCollection();
    collection.docs.set('github_id:7', { owner: 'elsewhere', expiresAt: new Date(Date.now() + 60000) });
    const leases = leasesOver(collection, { acquireTimeoutMs: 10000 });
    let releaseTask;
    const running = leases.hold([KEY], () => new Promise((resolve) => { releaseTask = resolve; })).result;
    await sleep(10);
    const waiting = leases.hold(['github_id:7'], async () => 'never').result.catch((e) => e);
    await sleep(10);
    const started = Date.now();
    await leases.close();
    expect(Date.now() - started).toBeLessThan(500);
    expect(isHeld(collection, KEY)).toBe(false);
    expect(leases.status()).toEqual({ closed: true, held: [], parked: [] });
    expect(isProfileBusy(await waiting)).toBe(true);
    expect(isProfileBusy(await leases.hold([KEY], async () => 'refused').result.catch((e) => e))).toBe(true);
    releaseTask('late');
    await expect(running).resolves.toBe('late');
    await expect(leases.close()).resolves.toBeUndefined(); // idempotent
  });

  it('close() is bounded when MongoDB does not answer the release', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection, { closeTimeoutMs: 50 });
    let releaseTask;
    leases.hold([KEY], () => new Promise((resolve) => { releaseTask = resolve; }));
    await sleep(10);
    collection.updateOne = () => new Promise(() => {});
    const started = Date.now();
    await leases.close();
    expect(Date.now() - started).toBeLessThan(500);
    releaseTask();
  });

  // Graceful shutdown (PR6, shutdown.js step 6): what idle() waits for before close() runs.
  describe('idle(): every finished write has handed its lease back (PR6)', () => {
    /** @returns {Promise<boolean>} whether `promise` settled within `ms` */
    const settlesWithin = (promise, ms) => Promise.race([promise.then(() => true), sleep(ms).then(() => false)]);

    it('settles at once when nothing is parked or being released', async () => {
      const leases = leasesOver(fakeCollection());
      await expect(settlesWithin(leases.idle(), 20)).resolves.toBe(true);
      await leases.close();
    });

    it('waits for a parked lease to be released with its watermark, after the publish', async () => {
      const collection = fakeCollection();
      const publishes = createPublishTracker();
      const bus = fakeBus();
      const leases = leasesOver(collection, { publishes, bus });
      const eventId = new ObjectId();
      let publishDone;
      await holdAndAnswer(leases, [KEY], async () => {
        publishes.track(new Promise((resolve) => { publishDone = resolve; }));
      });
      expect(leases.status().parked).toEqual([KEY]);
      const idle = leases.idle();
      await expect(settlesWithin(idle, 50)).resolves.toBe(false);
      publishDone(eventId);
      await expect(settlesWithin(idle, 500)).resolves.toBe(true);
      // Released by then, by its owner, with the watermark naming the event.
      expect(isHeld(collection, KEY)).toBe(false);
      expect(collection.docs.get(KEY).lastEvent).toMatchObject({ origin: bus.origin, id: eventId });
      await leases.close();
    });

    it('waits for a release in flight (the MongoDB update), not only for the parked map', async () => {
      const collection = fakeCollection();
      const leases = leasesOver(collection);
      const realUpdate = collection.updateOne;
      let answer;
      collection.updateOne = (...args) => new Promise((resolve) => { answer = () => resolve(realUpdate(...args)); });
      await holdAndAnswer(leases, [KEY], async () => {});
      await sleep(10);
      expect(leases.status().parked).toEqual([]); // the release is on its way
      const idle = leases.idle();
      await expect(settlesWithin(idle, 50)).resolves.toBe(false);
      answer();
      await expect(settlesWithin(idle, 500)).resolves.toBe(true);
      expect(isHeld(collection, KEY)).toBe(false);
      await leases.close();
    });

    it('does not wait for the lease of a write still running (close() releases it)', async () => {
      const collection = fakeCollection();
      const leases = leasesOver(collection);
      let finish;
      const running = leases.hold([KEY], () => new Promise((resolve) => { finish = resolve; })).result;
      await sleep(10);
      expect(leases.status().held).toEqual([KEY]);
      await expect(settlesWithin(leases.idle(), 50)).resolves.toBe(true);
      await leases.close();
      finish();
      await running;
    });

    it('close() settles idle() callers still waiting', async () => {
      const collection = fakeCollection();
      const publishes = createPublishTracker();
      const leases = leasesOver(collection, { publishes });
      await holdAndAnswer(leases, [KEY], async () => { publishes.track(new Promise(() => {})); });
      const idle = leases.idle();
      await expect(settlesWithin(idle, 30)).resolves.toBe(false);
      await leases.close();
      await expect(settlesWithin(idle, 500)).resolves.toBe(true);
    });
  });

  it('logs only the numeric account id of a key', () => {
    expect(accountIdOf('github_id:810438')).toBe('810438');
    expect(accountIdOf('github_id:<script>')).toBe('unknown');
    expect(accountIdOf('gaearon')).toBe('unknown');
  });
});

describe('createPublishTracker', () => {
  it('collects each task\'s own publishes and fence, also when tasks interleave', async () => {
    const tracker = createPublishTracker();
    const fenceA = Promise.resolve();
    const a = tracker.collect(async () => {
      tracker.track(Promise.resolve('a1'));
      await sleep(10);
      tracker.track(Promise.resolve('a2'));
      expect(tracker.fence()).toBe(fenceA);
    }, { fence: fenceA });
    const b = tracker.collect(async () => {
      await sleep(5);
      tracker.track(Promise.resolve('b1'));
      expect(tracker.fence()).toBe(null);
    });
    await Promise.all([a.result, b.result]);
    expect(await Promise.all(a.published)).toEqual(['a1', 'a2']);
    expect(await Promise.all(b.published)).toEqual(['b1']);
  });

  it('ignores publishes made outside any task, and turns a synchronous throw into a rejection', async () => {
    const tracker = createPublishTracker();
    tracker.track(Promise.resolve('outside'));
    expect(tracker.fence()).toBe(null);
    const run = tracker.collect(() => { throw new Error('sync'); });
    await expect(run.result).rejects.toThrow('sync');
    expect(run.published).toEqual([]);
  });
});
