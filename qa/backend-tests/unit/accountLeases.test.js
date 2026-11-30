// dev/backend/src/utils/accountLeases.js (multi-instance PR3): the per-account lease under the
// local write queue. These tests drive it against an in-memory stand-in for the account_leases
// collection (Jest cannot reach a real mongod here, see qa/backend-tests/features/account-lease.feature
// for the real thing): timeouts, error mapping, the publish wait, renew/lost handling, close() and
// what gets logged. The stand-in reads the lease length and the owner token from the update
// pipeline the module sends, so it also pins that shape.
const { createAccountLeases, accountIdOf } = require('../../../dev/backend/src/utils/accountLeases');
const { createPublishTracker } = require('../../../dev/backend/src/utils/publishTracker');
const { isProfileBusy } = require('../../../dev/backend/src/utils/profileBusyError');
const { SharedStateError } = require('../../../dev/backend/src/utils/sharedStateError');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const KEY = 'github_id:810438';

/**
 * An in-memory account_leases collection with MongoDB's semantics for the three operations the
 * module uses. `calls` records every call (method, filter).
 */
function fakeCollection() {
  const docs = new Map();
  const calls = [];
  const collection = {
    docs,
    calls,
    async findOneAndUpdate(filter, pipeline, options) {
      calls.push(['findOneAndUpdate', filter, options]);
      const { owner, expiresAt } = pipeline[0].$set;
      const token = owner.$cond[1].$literal;
      const leaseMs = expiresAt.$cond[1].$add[1];
      const doc = docs.get(filter._id);
      const free = !doc || !(doc.expiresAt instanceof Date) || doc.expiresAt.getTime() <= Date.now();
      if (free) docs.set(filter._id, { owner: token, expiresAt: new Date(Date.now() + leaseMs) });
      return { owner: docs.get(filter._id).owner };
    },
    async updateOne(filter, pipeline) {
      calls.push(['updateOne', filter]);
      const doc = docs.get(filter._id);
      if (!doc || doc.owner !== filter.owner) return { matchedCount: 0, modifiedCount: 0 };
      doc.expiresAt = new Date(Date.now() + pipeline[0].$set.expiresAt.$add[1]);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter) {
      calls.push(['deleteOne', filter]);
      const doc = docs.get(filter._id);
      if (!doc || (filter.owner !== undefined && doc.owner !== filter.owner)) return { deletedCount: 0 };
      docs.delete(filter._id);
      return { deletedCount: 1 };
    },
  };
  return collection;
}

/** @param {object} [options] */
function leasesOver(collection, options = {}) {
  return createAccountLeases({ collection: () => collection, ...options });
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
  });

  it('holds the lease while the task runs, then releases it by its own owner token', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection);
    const result = await leases.hold([KEY], async () => {
      expect(leases.status().held).toEqual([KEY]);
      expect(collection.docs.get(KEY).owner).toMatch(/^[0-9a-f]{32}$/);
      return 'done';
    });
    expect(result).toBe('done');
    expect(collection.docs.size).toBe(0);
    expect(leases.status().held).toEqual([]);
    const [, releaseFilter] = collection.calls.find(([method]) => method === 'deleteOne');
    expect(Object.keys(releaseFilter).sort()).toEqual(['_id', 'owner']);
    await leases.close();
  });

  it('waits for a lease held elsewhere, then answers ProfileBusyError after the bounded wait', async () => {
    const collection = fakeCollection();
    collection.docs.set(KEY, { owner: 'elsewhere', expiresAt: new Date(Date.now() + 60000) });
    const leases = leasesOver(collection, { acquireTimeoutMs: 150 });
    const started = Date.now();
    let ran = false;
    const err = await leases.hold([KEY], async () => { ran = true; }).catch((e) => e);
    expect(isProfileBusy(err)).toBe(true);
    expect(ran).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(Date.now() - started).toBeLessThan(1000);
    const attempts = collection.calls.filter(([method]) => method === 'findOneAndUpdate').length;
    expect(attempts).toBeGreaterThan(2); // retried with backoff, not once
    expect(collection.docs.get(KEY).owner).toBe('elsewhere');
    await leases.close();
  });

  it('a timeout on the second key releases the first one', async () => {
    const collection = fakeCollection();
    const other = 'github_id:999';
    collection.docs.set(other, { owner: 'elsewhere', expiresAt: new Date(Date.now() + 60000) });
    const leases = leasesOver(collection, { acquireTimeoutMs: 100 });
    const err = await leases.hold([other, KEY], async () => {}).catch((e) => e);
    expect(isProfileBusy(err)).toBe(true);
    expect(collection.docs.has(KEY)).toBe(false);
    expect([...collection.docs.keys()]).toEqual([other]);
    await leases.close();
  });

  it('takes the leases of several keys in sorted order', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection);
    await leases.hold(['github_id:2', 'github_id:10', 'github_id:2'], async () => {});
    const order = collection.calls.filter(([method]) => method === 'findOneAndUpdate').map(([, filter]) => filter._id);
    expect(order).toEqual(['github_id:10', 'github_id:2']);
    await leases.close();
  });

  it('a MongoDB error fails closed (SharedStateError, no key in the message) after a best-effort release', async () => {
    const collection = fakeCollection();
    collection.findOneAndUpdate = async (filter) => {
      const err = new Error(`E11000-free failure, filter { _id: "${filter._id}" }`);
      err.name = 'MongoServerError';
      err.code = 50;
      err.codeName = 'MaxTimeMSExpired';
      throw err;
    };
    const leases = leasesOver(collection);
    const err = await leases.hold([KEY], async () => {}).catch((e) => e);
    expect(err).toBeInstanceOf(SharedStateError);
    expect(isProfileBusy(err)).toBe(false);
    expect(err.message).toBe('account_leases acquire failed: MongoServerError (code 50 MaxTimeMSExpired)');
    expect(err.message).not.toContain('810438');
    await sleep(0);
    const release = collection.calls.find(([method]) => method === 'deleteOne');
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
    await expect(leases.hold([KEY], async () => 'ok')).resolves.toBe('ok');
    await leases.close();
  });

  it('a release error is logged (account id only) and does not fail the task', async () => {
    const collection = fakeCollection();
    collection.deleteOne = async () => { throw Object.assign(new Error('down'), { name: 'MongoNetworkError' }); };
    const leases = leasesOver(collection);
    await expect(leases.hold([KEY], async () => 'ok')).resolves.toBe('ok');
    expect(warnings).toEqual([
      'Account lease: could not release the lease of github_id 810438 (MongoNetworkError); it expires within 15000 ms',
    ]);
    await leases.close();
  });

  it('renews the lease while a long task runs, by owner', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection, { leaseMs: 100, renewMs: 30 });
    await leases.hold([KEY], async () => {
      const { owner } = collection.docs.get(KEY);
      await sleep(250);
      expect(collection.docs.get(KEY).owner).toBe(owner);
      expect(collection.docs.get(KEY).expiresAt.getTime()).toBeGreaterThan(Date.now());
    });
    const renewals = collection.calls.filter(([method]) => method === 'updateOne');
    expect(renewals.length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(renewals[0][1]).sort()).toEqual(['_id', 'owner']);
    expect(warnings).toEqual([]);
    await leases.close();
  });

  it('a lost lease is logged once, renewal stops, and its release does not free the new holder', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection, { leaseMs: 100, renewMs: 20 });
    await leases.hold([KEY], async () => {
      collection.docs.set(KEY, { owner: 'taken-over', expiresAt: new Date(Date.now() + 60000) });
      await sleep(120);
    });
    expect(collection.docs.get(KEY).owner).toBe('taken-over');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(
      'Account lease: lost the lease of github_id 810438 while its write was running (it expired or another '
      + 'instance took it over); this write may overlap another write of the account'
    );
    const renewals = collection.calls.filter(([method]) => method === 'updateOne');
    expect(renewals).toHaveLength(1);
    await leases.close();
  });

  it('stops renewing after maxHoldMs, logged once', async () => {
    const collection = fakeCollection();
    const leases = leasesOver(collection, { leaseMs: 100, renewMs: 20, maxHoldMs: 50 });
    await leases.hold([KEY], () => sleep(150));
    expect(warnings).toEqual([
      'Account lease: a write of github_id 810438 has held its lease for over 50 ms; no longer renewing it (it expires within 100 ms)',
    ]);
    await leases.close();
  });

  it('waits for the bus publishes the task made before releasing', async () => {
    const collection = fakeCollection();
    const publishes = createPublishTracker();
    const leases = leasesOver(collection, { publishes });
    const log = [];
    await leases.hold([KEY], async () => {
      publishes.track(sleep(60).then(() => log.push('published')));
      log.push('task done');
    });
    log.push('released');
    expect(log).toEqual(['task done', 'published', 'released']);
    await leases.close();
  });

  it('waits at most publishWaitMs for a slow publish, then releases and logs one line', async () => {
    const collection = fakeCollection();
    const publishes = createPublishTracker();
    const leases = leasesOver(collection, { publishes, publishWaitMs: 50 });
    const started = Date.now();
    await leases.hold([KEY], async () => { publishes.track(new Promise(() => {})); });
    expect(Date.now() - started).toBeLessThan(500);
    expect(collection.docs.size).toBe(0);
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
    const err = await leases.hold([KEY], async () => {
      publishes.track(sleep(30).then(() => { published = true; }));
      throw new Error('task failed');
    }).catch((e) => e);
    expect(err.message).toBe('task failed');
    expect(published).toBe(true);
    expect(collection.docs.size).toBe(0);
    await leases.close();
  });

  it('close() releases held leases, stops waiting acquirers and refuses new ones', async () => {
    const collection = fakeCollection();
    collection.docs.set('github_id:7', { owner: 'elsewhere', expiresAt: new Date(Date.now() + 60000) });
    const leases = leasesOver(collection, { acquireTimeoutMs: 10000 });
    let releaseTask;
    const running = leases.hold([KEY], () => new Promise((resolve) => { releaseTask = resolve; }));
    await sleep(10);
    const waiting = leases.hold(['github_id:7'], async () => 'never').catch((e) => e);
    await sleep(10);
    const started = Date.now();
    await leases.close();
    expect(Date.now() - started).toBeLessThan(500);
    expect(collection.docs.has(KEY)).toBe(false);
    expect(leases.status()).toEqual({ closed: true, held: [] });
    expect(isProfileBusy(await waiting)).toBe(true);
    expect(isProfileBusy(await leases.hold([KEY], async () => 'refused').catch((e) => e))).toBe(true);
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
    collection.deleteOne = () => new Promise(() => {});
    const started = Date.now();
    await leases.close();
    expect(Date.now() - started).toBeLessThan(500);
    releaseTask();
  });

  it('logs only the numeric account id of a key', () => {
    expect(accountIdOf('github_id:810438')).toBe('810438');
    expect(accountIdOf('github_id:<script>')).toBe('unknown');
    expect(accountIdOf('gaearon')).toBe('unknown');
  });
});

describe('createPublishTracker', () => {
  it('collects each task\'s own publishes, also when tasks interleave', async () => {
    const tracker = createPublishTracker();
    const a = tracker.collect(async () => {
      tracker.track(Promise.resolve('a1'));
      await sleep(10);
      tracker.track(Promise.resolve('a2'));
    });
    const b = tracker.collect(async () => {
      await sleep(5);
      tracker.track(Promise.resolve('b1'));
    });
    await Promise.all([a.result, b.result]);
    expect(await Promise.all(a.published)).toEqual(['a1', 'a2']);
    expect(await Promise.all(b.published)).toEqual(['b1']);
  });

  it('ignores publishes made outside any task, and turns a synchronous throw into a rejection', async () => {
    const tracker = createPublishTracker();
    tracker.track(Promise.resolve('outside'));
    const run = tracker.collect(() => { throw new Error('sync'); });
    await expect(run.result).rejects.toThrow('sync');
    expect(run.published).toEqual([]);
  });
});
