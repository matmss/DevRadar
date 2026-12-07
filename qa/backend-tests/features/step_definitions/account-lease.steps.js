// Steps for account-lease.feature and the queue scenario of multi-instance.feature: the per-account
// write lock shared by every backend instance since multi-instance PR3 (a MongoDB lease per account
// under each instance's local queue, dev/backend/src/utils/accountLeases.js, collection
// `account_leases`). Instances come from multi-instance.steps.js / support/testApp.js; "a held
// write" stubs one Dev model method (an own property, restored in After), as multi-instance.steps.js
// does for deletes. Every request dials 127.0.0.1 (BUG-013).
const { Given, When, Then, After } = require('@cucumber/cucumber');
const { expect } = require('chai');
const request = require('supertest');
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const Dev = require('../../../../dev/backend/src/models/Dev');
const AccountLease = require('../../../../dev/backend/src/models/AccountLease');
const { accountKey } = require('../../../../dev/backend/src/services/devOwnership');
const { isProfileBusy } = require('../../../../dev/backend/src/utils/profileBusyError');
const { startTestInstance } = require('../support/testApp');
const { listenOnLoopback, instanceNamed } = require('../support/instances');
const { githubIdFor } = require('../support/github-mock');
const { testSessionToken, sessionTokenFromSecondsAgo } = require('../support/session');
const { mongoNow } = require('../support/shared-state');

const { Timestamp } = mongoose.mongo;
const HELD_TIMEOUT_MS = 2000;
// What another instance's lease owner token looks like in these scenarios (never this process's).
const OTHER_OWNER = 'lease-of-another-instance';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A supertest request started now, whose outcome (response or error) is awaited later.
 * @param {import('supertest').Test} test
 * @returns {Promise<{ response?: import('supertest').Response, error?: Error, answeredAt?: number }>}
 */
function inBackground(test) {
  return test.then(
    (response) => ({ response, answeredAt: Date.now() }),
    (error) => ({ error })
  );
}

/**
 * @param {Promise<unknown>} pending
 * @param {number} ms
 * @returns {Promise<boolean>} true if `pending` settled within `ms`
 */
async function settlesWithin(pending, ms) {
  let timer;
  const settled = await Promise.race([
    pending.then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
  ]);
  clearTimeout(timer);
  return settled;
}

/** @param {object} world @returns {string} the lease key of the signed-in account ("I am signed in as") */
function myLeaseKey(world) {
  expect(world.sessionToken, 'a signed-in session').to.be.a('string');
  const { sub } = JSON.parse(Buffer.from(world.sessionToken.split('.')[1], 'base64url').toString('utf8'));
  return accountKey(Number(sub));
}

/** @param {string} key @returns {Promise<object | null>} the stored lease, as the driver reads it */
function storedLease(key) {
  return AccountLease.collection.findOne({ _id: key });
}

/** @param {object} world @param {string} account @returns {string} */
function tokenOf(world, account) {
  const token = world.accountTokens && world.accountTokens[account];
  expect(token, `a session token for account "${account}"`).to.be.a('string');
  return token;
}

/** @param {object} world @param {string} account @param {string} token */
function setToken(world, account, token) {
  world.accountTokens = { ...(world.accountTokens || {}), [account]: token };
}

/**
 * @param {object} world
 * @param {string} account
 * @returns {Promise<{ response?: import('supertest').Response, error?: Error }>}
 */
function pendingOf(world, account) {
  const pending = world.pendingByAccount && world.pendingByAccount[account];
  expect(pending, `a request of account "${account}" was started`).to.not.equal(undefined);
  return pending;
}

/**
 * @param {object} world
 * @param {string} account
 * @param {Promise<object>} pending
 */
function setPending(world, account, pending) {
  world.pendingByAccount = { ...(world.pendingByAccount || {}), [account]: pending };
}

// --- Restores -----------------------------------------------------------------------------------

const realFindOneAndUpdate = Dev.findOneAndUpdate;
After(function () {
  Dev.findOneAndUpdate = realFindOneAndUpdate;
  if (this.releaseHeldWrite) this.releaseHeldWrite();
  for (const method of this.leaseStubs || []) delete AccountLease.collection[method];
  this.leaseStubs = [];
});

/**
 * Replaces one method of the account_leases collection object (an own property over the
 * prototype's, shared by every instance in this process). Restored by After.
 * @param {object} world
 * @param {string} method
 * @param {(real: Function, ...args: unknown[]) => unknown} replacement
 */
function stubLeaseMethod(world, method, replacement) {
  const { collection } = AccountLease;
  const real = collection[method];
  collection[method] = function stubbed(...args) {
    return replacement.call(this, real.bind(this), ...args);
  };
  world.leaseStubs = [...(world.leaseStubs || []), method];
}

// --- Instances ----------------------------------------------------------------------------------

Given(
  'backend instances {string} and {string} share the database, with account leases of {int} ms renewed every {int} ms, waiting at most {int} ms',
  async function (first, second, leaseMs, renewMs, acquireTimeoutMs) {
    // Both are extra instances (the scenario's own "A" from hooks.js has the default lease times).
    // The default instance is left listening, unused.
    await listenOnLoopback(this.server);
    const options = { accountLeases: { leaseMs, renewMs, acquireTimeoutMs } };
    this.instancesByName = {};
    for (const name of [first, second]) {
      const instance = await startTestInstance(this, options);
      this.instancesByName[name] = { context: instance.context, url: instance.url, server: instance.server };
    }
  }
);

Given(
  'backend instances {string} and {string} share the database, waiting at most {int} ms for live events',
  async function (first, second, publishWaitMs) {
    await listenOnLoopback(this.server);
    this.instancesByName = {};
    for (const name of [first, second]) {
      const instance = await startTestInstance(this, { accountLeases: { publishWaitMs } });
      this.instancesByName[name] = { context: instance.context, url: instance.url, server: instance.server };
    }
  }
);

// --- Accounts and their requests ------------------------------------------------------------------

Given('account {string} is signed in', function (account) {
  setToken(this, account, testSessionToken(account));
});

Given('account {string} is signed in as {string}, read from GitHub {int} seconds ago', function (account, login, seconds) {
  setToken(this, account, sessionTokenFromSecondsAgo(login, githubIdFor(account), seconds));
});

Given(
  'account {string} has a profile showing the login {string}, confirmed by GitHub {int} seconds ago',
  async function (account, login, seconds) {
    await Dev.create({
      github_id: githubIdFor(account),
      github_username: login,
      github_username_seen_at: new Date(Date.now() - seconds * 1000),
      name: login,
      avatar_url: null,
      bio: null,
      techs: ['ReactJS'],
      location: { type: 'Point', coordinates: [-46.633, -23.551] },
    });
  }
);

/**
 * @param {object} world
 * @param {string} account
 * @param {string} name
 * @param {'post' | 'put' | 'delete'} method
 * @returns {import('supertest').Test}
 */
function accountRequest(world, account, name, method) {
  const path = method === 'post' ? '/devs' : '/devs/me';
  const test = request(instanceNamed(world, name).url)[method](path).set('Authorization', `Bearer ${tokenOf(world, account)}`);
  if (method === 'delete') return test;
  return test.send({ techs: 'ReactJS', latitude: '-23.5512', longitude: '-46.6331' });
}

const VERBS = { registering: 'post', updating: 'put', deleting: 'delete' };

When(
  /^account "([^"]*)" starts (registering|updating its profile|deleting its profile) on instance "([^"]*)"$/,
  function (account, verb, name) {
    setPending(this, account, inBackground(accountRequest(this, account, name, VERBS[verb.split(' ')[0]])));
  }
);

When(
  /^account "([^"]*)" (registers|updates its profile|deletes its profile) on instance "([^"]*)"$/,
  async function (account, verb, name) {
    const method = { registers: 'post', updates: 'put', deletes: 'delete' }[verb.split(' ')[0]];
    const started = Date.now();
    this.response = await accountRequest(this, account, name, method);
    this.answeredInMs = Date.now() - started;
  }
);

Then('it should have been answered within {int} ms', function (ms) {
  expect(this.answeredInMs, 'answer time (ms)').to.be.at.most(ms);
});

Then('the request of account {string} should still be waiting after {int} ms', async function (account, ms) {
  const settled = await settlesWithin(pendingOf(this, account), ms);
  expect(settled, `the request of account "${account}" should still be waiting`).to.equal(false);
});

Then(
  /^the request of account "([^"]*)" should be answered (\d+)(?: with code "([^"]*)")?(?: within (\d+) ms)?$/,
  async function (account, status, code, withinMs) {
    const pending = pendingOf(this, account);
    if (withinMs) expect(await settlesWithin(pending, Number(withinMs)), `answered within ${withinMs} ms`).to.equal(true);
    const { response, error } = await pending;
    expect(error, `the request of account "${account}" failed`).to.equal(undefined);
    expect(response.status, JSON.stringify(response.body)).to.equal(Number(status));
    if (code) expect(response.body.code).to.equal(code);
  }
);

Then('account {string} should have a profile showing the login {string}', async function (account, login) {
  const dev = await Dev.collection.findOne({ github_id: githubIdFor(account) });
  expect(dev, `a profile of account "${account}"`).to.not.equal(null);
  expect(dev.github_username).to.equal(login);
});

Then('the profile of account {string} should have been displaced', async function (account) {
  const dev = await Dev.collection.findOne({ github_id: githubIdFor(account) });
  expect(dev, `a profile of account "${account}"`).to.not.equal(null);
  expect(dev.github_username_stale).to.equal(true);
  expect(dev.github_username).to.match(/^_stale_/);
});

// --- My own delete, a second time, from another instance ----------------------------------------

When('another delete of my profile is sent to instance {string}', function (name) {
  this.secondDelete = inBackground(
    request(instanceNamed(this, name).url).delete('/devs/me').set('Authorization', `Bearer ${this.sessionToken}`)
  );
});

Then('that delete should still be waiting after {int} ms', async function (ms) {
  expect(this.secondDelete, 'a second delete was sent').to.not.equal(undefined);
  expect(await settlesWithin(this.secondDelete, ms), 'the second delete should still be waiting').to.equal(false);
});

Then(/^that delete should be answered (\d+)(?: with code "([^"]*)")?$/, async function (status, code) {
  const { response, error } = await this.secondDelete;
  expect(error, 'the second delete failed').to.equal(undefined);
  expect(response.status, JSON.stringify(response.body)).to.equal(Number(status));
  if (code) expect(response.body.code).to.equal(code);
});

// --- Held writes ----------------------------------------------------------------------------------

// Holds the next Dev.findOneAndUpdate (a profile update or registration of a normal dev,
// services/devOwnership.js writeStored / DevController createOwnDev) until "the held write is
// released": its request keeps the account's lock meanwhile.
Given('the next profile write is held at the database', function () {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  this.releaseHeldWrite = release;
  this.heldWriteReached = new Promise((reached) => {
    Dev.findOneAndUpdate = function held(...args) {
      Dev.findOneAndUpdate = realFindOneAndUpdate;
      reached();
      // A Query in production; the callers only await it.
      return gate.then(() => realFindOneAndUpdate.apply(Dev, args));
    };
  });
});

When('the held write has reached the database', async function () {
  const reached = await settlesWithin(this.heldWriteReached, HELD_TIMEOUT_MS);
  expect(reached, 'the held write should have reached the database').to.equal(true);
});

When('the held write is released', function () {
  this.releaseHeldWrite();
});

// --- Stored leases --------------------------------------------------------------------------------

Given('another instance holds the lease of my account for {int} seconds', async function (seconds) {
  await AccountLease.collection.updateOne(
    { _id: myLeaseKey(this) },
    [{ $set: { owner: OTHER_OWNER, expiresAt: { $add: ['$$NOW', seconds * 1000] } } }],
    { upsert: true }
  );
});

Given('a crashed instance left the lease of my account, expired {int} seconds ago', async function (seconds) {
  await AccountLease.collection.updateOne(
    { _id: myLeaseKey(this) },
    [{ $set: { owner: OTHER_OWNER, expiresAt: { $subtract: ['$$NOW', seconds * 1000] } } }],
    { upsert: true }
  );
});

// A BSON Timestamp sorts after every Date (BSON comparison order), so a plain `expiresAt <= $$NOW`
// would never call it expired; a string or a number sorts before, so those expire anyway.
Given(/^a hand-edited lease of my account whose expiry is (?:a BSON (Timestamp)|the string "([^"]*)")$/, async function (timestamp, text) {
  const expiresAt = timestamp ? new Timestamp({ t: 4102444800, i: 1 }) : text;
  // Replaces the released lease of the registration (kept as its watermark), if any.
  await AccountLease.collection.replaceOne({ _id: myLeaseKey(this) }, { owner: OTHER_OWNER, expiresAt }, { upsert: true });
});

Then("the lease of my account should expire at most {int} ms after MongoDB's now", async function (ms) {
  const lease = await storedLease(myLeaseKey(this));
  expect(lease, 'the lease of my account').to.not.equal(null);
  const left = lease.expiresAt.getTime() - (await mongoNow()).getTime();
  expect(left, 'ms until the lease expires, by MongoDB\'s clock').to.be.above(0);
  expect(left, 'ms until the lease expires, by MongoDB\'s clock').to.be.at.most(ms);
});

When('another instance takes over the lease of my account', async function () {
  const result = await AccountLease.collection.updateOne(
    { _id: myLeaseKey(this) },
    [{ $set: { owner: OTHER_OWNER, expiresAt: { $add: ['$$NOW', 60000] } } }]
  );
  expect(result.matchedCount, 'a lease of my account to take over').to.equal(1);
});

Then('the lease of my account should still belong to the other instance', async function () {
  const lease = await storedLease(myLeaseKey(this));
  expect(lease, 'the lease of my account').to.not.equal(null);
  expect(lease.owner).to.equal(OTHER_OWNER);
});

// No lease is HELD: none has an owner and an expiry ahead of MongoDB's now. A released lease stays
// stored, free (owner null, expired), as the watermark of the account's last event (QA-MI3-1),
// until the TTL index removes it.
/** @returns {Promise<number>} leases held right now */
async function heldLeaseCount() {
  return AccountLease.collection.countDocuments({ owner: { $type: 'string' }, expiresAt: { $gt: await mongoNow() } });
}

Then('no account lease should be stored', async function () {
  // Releases run in the background after the answer (QA-MI3-4); give them a moment.
  const deadline = Date.now() + 2500;
  let count = await heldLeaseCount();
  while (count !== 0 && Date.now() < deadline) {
    await sleep(25);
    count = await heldLeaseCount();
  }
  expect(count, 'account leases held').to.equal(0);
});

Then('instance {string} should hold the lease of my account', async function (name) {
  const key = myLeaseKey(this);
  expect(instanceNamed(this, name).context.accountLeases.status().held).to.deep.equal([key]);
  const lease = await storedLease(key);
  expect(lease, 'the stored lease').to.not.equal(null);
  expect(lease.owner).to.match(/^[0-9a-f]{32}$/);
  expect(lease.owner).to.not.equal(OTHER_OWNER);
  expect(lease.expiresAt).to.be.instanceOf(Date);
});

// A lease stays parked (held) after a write until that write's bus publishes settled, then is
// released (QA-MI3-7); this waits for that, up to 2.5 s.
Then('instance {string} should hold no account lease', async function (name) {
  const { accountLeases } = instanceNamed(this, name).context;
  const deadline = Date.now() + 2500;
  while (accountLeases.status().held.length > 0 && Date.now() < deadline) await sleep(20);
  expect(accountLeases.status().held).to.deep.equal([]);
});

Then('the lease of my account should keep its owner for {int} ms, never expiring', async function (ms) {
  const key = myLeaseKey(this);
  const first = await storedLease(key);
  expect(first, 'the lease of my account').to.not.equal(null);
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await sleep(50);
    const lease = await storedLease(key);
    expect(lease, 'the lease of my account').to.not.equal(null);
    expect(lease.owner, 'lease owner').to.equal(first.owner);
    expect(lease.expiresAt.getTime(), 'lease expiry vs MongoDB now').to.be.above((await mongoNow()).getTime());
  }
  const last = await storedLease(key);
  expect(last.expiresAt.getTime(), 'the lease was renewed').to.be.above(first.expiresAt.getTime());
});

// Besides the key, owner and expiry: the watermark of the account's last event (an instance id,
// a bus document id and MongoDB's time) and a waiting acquirer's registration (an owner token and
// MongoDB's time). No login, request data or session.
Then('every stored lease should hold only its key, an owner token and its expiry', async function () {
  const leases = await AccountLease.collection.find({}).toArray();
  expect(leases.length, 'stored leases').to.be.above(0);
  for (const lease of leases) {
    expect(['_id', 'expiresAt', 'owner']).to.satisfy((required) => required.every((k) => k in lease));
    for (const field of Object.keys(lease)) {
      expect(['_id', 'expiresAt', 'owner', 'lastEvent', 'waiter', 'waiterAt'], `field ${field}`).to.include(field);
    }
    expect(lease._id).to.match(/^github_id:\d+$/);
    if (lease.owner !== null) expect(lease.owner).to.match(/^[0-9a-f]{32}$/);
    if ('waiter' in lease) expect(lease.waiter).to.match(/^[0-9a-f]{32}$/);
    if ('waiterAt' in lease) expect(lease.waiterAt).to.be.instanceOf(Date);
    if ('lastEvent' in lease) {
      expect(Object.keys(lease.lastEvent).sort()).to.deep.equal(['at', 'id', 'origin']);
      expect(lease.lastEvent.origin).to.match(/^[0-9a-f]{24}$/);
      expect(lease.lastEvent.id).to.be.instanceOf(mongoose.mongo.ObjectId);
      expect(lease.lastEvent.at).to.be.instanceOf(Date);
    }
  }
});

Then('the account_leases collection should have a TTL index on {string}', async function (field) {
  const indexes = await AccountLease.collection.indexes();
  const ttl = indexes.find((index) => index.key && index.key[field] === 1 && index.expireAfterSeconds !== undefined);
  expect(ttl, `TTL index on ${field}: ${JSON.stringify(indexes)}`).to.not.equal(undefined);
  expect(ttl.expireAfterSeconds).to.equal(0);
});

// --- Lease failures -------------------------------------------------------------------------------

// The next acquire fails like MongoDB would, with a driver message that quotes the key (as some
// server messages do). Recorded like shared-auth.steps.js failNext, so its "report a failed ...
// without its key" step applies.
Given('the next account lease acquire fails', function () {
  this.failedStoreKeys = this.failedStoreKeys || [];
  this.leaseAcquireCalls = 0;
  let failed = false;
  stubLeaseMethod(this, 'findOneAndUpdate', (real, filter, ...rest) => {
    this.leaseAcquireCalls += 1;
    if (failed) return real(filter, ...rest);
    failed = true;
    this.failedStoreKeys.push(String(filter._id));
    const err = new Error(
      `Executor error during findAndModify :: caused by :: operation exceeded time limit, collection account_leases, filter { _id: "${filter._id}" }`
    );
    err.name = 'MongoServerError';
    err.code = 50;
    err.codeName = 'MaxTimeMSExpired';
    return Promise.reject(err);
  });
});

Then('the lease acquire should have been tried once', function () {
  expect(this.leaseAcquireCalls).to.equal(1);
});

// Two instances that each take a lease and then want another: the first two leases acquired wait
// (at most `ms`) until both are taken. With every instance taking leases in one order, the second
// one cannot be acquired while the first is held (it waits), so the first proceeds after `ms`;
// with two different orders both would be held and each would wait for the other's.
Given('the first two account leases taken wait up to {int} ms for each other', function (ms) {
  let acquired = 0;
  let open;
  const barrier = new Promise((resolve) => { open = resolve; });
  stubLeaseMethod(this, 'findOneAndUpdate', async (real, filter, update, ...rest) => {
    const doc = await real(filter, update, ...rest);
    const owner = update[0].$set.owner.$cond[1].$literal;
    if (doc && doc.owner === owner && acquired < 2) {
      acquired += 1;
      if (acquired === 2) open();
      await Promise.race([barrier, sleep(ms)]);
    }
    return doc;
  });
});

// --- Lifecycle ------------------------------------------------------------------------------------

Then('instance {string} should refuse new account leases', async function (name) {
  const { accountLeases } = instanceNamed(this, name).context;
  expect(accountLeases.status().closed).to.equal(true);
  let ran = false;
  const outcome = await accountLeases.hold([accountKey(1)], async () => { ran = true; }).result.then(() => null, (err) => err);
  expect(ran, 'the task should not run').to.equal(false);
  expect(isProfileBusy(outcome), `refused with ProfileBusyError: ${outcome}`).to.equal(true);
});

When('the held delete is released without waiting for its answer', function () {
  this.releaseHeldDelete();
});
