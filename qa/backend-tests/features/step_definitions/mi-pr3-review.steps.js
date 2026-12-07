// Steps for mi-pr3-review.feature: QA review of multi-instance PR3 (one MongoDB lease per account
// under each instance's local write queue, dev/backend/src/utils/accountLeases.js). Reuses the
// instance, lease, bus and sign-in steps of multi-instance.steps.js, account-lease.steps.js,
// push-bus.steps.js and shared-auth.steps.js. Every request dials 127.0.0.1 (BUG-013).
const { Given, When, Then, After } = require('@cucumber/cucumber');
const { expect } = require('chai');
const request = require('supertest');
const Dev = require('../../../../dev/backend/src/models/Dev');
const AccountLease = require('../../../../dev/backend/src/models/AccountLease');
const { accountKey } = require('../../../../dev/backend/src/services/devOwnership');
const {
  instanceNamed,
  startSignIn,
  callBackRequest,
  mockNextGithubSignIn,
  redeemRequest,
  noteResponseSecrets,
} = require('../support/instances');

const OTHER_OWNER = 'lease-of-another-instance';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {object} world @returns {string} the lease key of the account of "I am signed in as" */
function myLeaseKey(world) {
  expect(world.sessionToken, 'a signed-in session').to.be.a('string');
  const { sub } = JSON.parse(Buffer.from(world.sessionToken.split('.')[1], 'base64url').toString('utf8'));
  return accountKey(Number(sub));
}

/**
 * A request started now; settles as { response, ms } or { error, ms } (ms since `startedAt`).
 * @param {import('supertest').Test} test
 * @param {number} startedAt
 */
function timed(test, startedAt) {
  return test.then(
    (response) => ({ response, ms: Date.now() - startedAt }),
    (error) => ({ error, ms: Date.now() - startedAt })
  );
}

/** @param {object} world @param {string} name @param {number} i */
function putMine(world, name, i) {
  return request(instanceNamed(world, name).url)
    .put('/devs/me')
    .set('Authorization', `Bearer ${world.sessionToken}`)
    .send({ techs: 'ReactJS', latitude: String(-23.551 - i / 10000), longitude: '-46.633' });
}

// --- QA-MI3-1: a lease dated far ahead ------------------------------------------------------------

// What a mongod clock step back looks like to a lease written before it: its expiry is `seconds`
// further ahead of MongoDB's (new) now than a lease length. A hand-edited expiry far in the future
// looks the same.
Given(
  'another instance holds the lease of my account, written just before MongoDB\'s clock stepped back by {int} seconds',
  async function (seconds) {
    await AccountLease.collection.updateOne(
      { _id: myLeaseKey(this) },
      [{ $set: { owner: OTHER_OWNER, expiresAt: { $add: ['$$NOW', 15000 + seconds * 1000] } } }],
      { upsert: true }
    );
  }
);

Given('a hand-edited lease of my account expires on {string}', async function (isoDate) {
  await AccountLease.collection.replaceOne(
    { _id: myLeaseKey(this) },
    { owner: OTHER_OWNER, expiresAt: new Date(isoDate) },
    { upsert: true }
  );
});

// --- QA-MI3-2: the bounded wait is per request ---------------------------------------------------

When('{int} profile updates of mine are sent to instance {string} at once', function (count, name) {
  const startedAt = Date.now();
  this.burst = Array.from({ length: count }, (_, i) => timed(putMine(this, name, i), startedAt));
});

Then(
  'every one of them should be answered 503 profile_busy within {int} ms of being sent',
  { timeout: 20000 },
  async function (ms) {
    const outcomes = await Promise.all(this.burst);
    const summary = outcomes.map(({ response, error, ms: took }) => `${error ? error.message : response.status} after ${took} ms`);
    for (const { response, error } of outcomes) {
      expect(error, summary.join(', ')).to.equal(undefined);
      expect(response.status, summary.join(', ')).to.equal(503);
      expect(response.body.code, summary.join(', ')).to.equal('profile_busy');
    }
    const slowest = Math.max(...outcomes.map(({ ms: took }) => took));
    expect(slowest, `answer times: ${summary.join(', ')}`).to.be.at.most(ms);
  }
);

// Sign-in up to the one-time code (start + callback), so only POST /auth/token is left.
Given('{string} has a one-time sign-in code from instance {string}', async function (username, name) {
  mockNextGithubSignIn(this, username);
  await startSignIn(this, name);
  expect(this.response.status, 'sign-in start').to.equal(302);
  this.response = noteResponseSecrets(this, await callBackRequest(this, name));
  expect(this.response.status, 'callback').to.equal(302);
  this.oneTimeCode = new URL(this.response.headers.location).searchParams.get('code');
  expect(this.oneTimeCode, 'one-time code').to.be.a('string');
});

When('that code is redeemed on instance {string} right after them', function (name) {
  const startedAt = Date.now();
  this.pendingRedeem = timed(redeemRequest(this, name, { code: this.oneTimeCode, code_verifier: this.pkceVerifier }), startedAt);
});

When('that code is redeemed on instance {string}', { timeout: 20000 }, async function (name) {
  const startedAt = Date.now();
  this.pendingRedeem = timed(redeemRequest(this, name, { code: this.oneTimeCode, code_verifier: this.pkceVerifier }), startedAt);
  await this.pendingRedeem;
});

Then('the sign-in should answer 200 within {int} ms', { timeout: 20000 }, async function (ms) {
  const { response, error, ms: took } = await this.pendingRedeem;
  expect(error, 'sign-in request').to.equal(undefined);
  expect(response.status, JSON.stringify(response.body)).to.equal(200);
  expect(response.body.token, 'session token').to.be.a('string');
  expect(took, 'sign-in answer time (ms)').to.be.at.most(ms);
});

// --- QA-MI3-3: the answer waits for the bus --------------------------------------------------------

When('I time an update of my profile on instance {string}', { timeout: 20000 }, async function (name) {
  const startedAt = Date.now();
  this.response = await putMine(this, name, 1);
  this.answeredInMs = Date.now() - startedAt;
});

// --- QA-MI3-4: starvation -----------------------------------------------------------------------

// Every registration/update write (Dev.findOneAndUpdate) takes `ms` longer at the database, on
// every instance (one Dev model per process). Restored in After.
const realFindOneAndUpdate = Dev.findOneAndUpdate;
After(function () {
  Dev.findOneAndUpdate = realFindOneAndUpdate;
  this.stopStream = true;
});

Given('every profile write takes {int} ms at the database', function (ms) {
  Dev.findOneAndUpdate = function slow(...args) {
    return sleep(ms).then(() => realFindOneAndUpdate.apply(Dev, args));
  };
});

// One update of mine every `everyMs` on instance `name`, for `forMs`, each sent without waiting for
// the previous one (a busy account: several devices or tabs).
When(
  'instance {string} gets an update of my profile every {int} ms for {int} ms',
  function (name, everyMs, forMs) {
    const startedAt = Date.now();
    this.stream = [];
    this.streamDone = (async () => {
      let i = 0;
      while (!this.stopStream && Date.now() - startedAt < forMs) {
        this.stream.push(timed(putMine(this, name, i), startedAt));
        i += 1;
        await sleep(everyMs);
      }
    })();
  }
);

When('{int} ms later an update of my profile is sent to instance {string}', async function (ms, name) {
  await sleep(ms);
  const startedAt = Date.now();
  this.lateUpdate = timed(putMine(this, name, 99), startedAt);
});

Then('that update should be answered 200 within {int} ms', { timeout: 20000 }, async function (ms) {
  const { response, error, ms: took } = await this.lateUpdate;
  await this.streamDone;
  const others = await Promise.all(this.stream);
  const summary = others.map(({ response: r, ms: t }) => `${r ? r.status : 'error'}@${t}`).join(' ');
  expect(error, 'the update').to.equal(undefined);
  expect(response.status, `${JSON.stringify(response.body)} after ${took} ms; the other instance's stream: ${summary}`).to.equal(200);
  expect(took, `answer time (ms); the other instance's stream: ${summary}`).to.be.at.most(ms);
});

// --- Re-check at 687e6d5 --------------------------------------------------------------------------

// QA-MI3-7
Then(
  'every one of them should be answered 200 within {int} ms of being sent',
  { timeout: 20000 },
  async function (ms) {
    const outcomes = await Promise.all(this.burst);
    const summary = outcomes.map(({ response, error, ms: took }) => `${error ? error.message : response.status} after ${took} ms`);
    for (const { response, error } of outcomes) {
      expect(error, summary.join(', ')).to.equal(undefined);
      expect(response.status, summary.join(', ')).to.equal(200);
    }
    const slowest = Math.max(...outcomes.map(({ ms: took }) => took));
    expect(slowest, `answer times: ${summary.join(', ')}`).to.be.at.most(ms);
  }
);

// QA-MI3-8: waits for the client's events to settle (like push-bus.steps.js "in that order").
Then('client {string} should not have received {string} after {string}', async function (alias, later, earlier) {
  const events = this.receivedEvents[alias];
  expect(events, `client "${alias}"`).to.not.equal(undefined);
  const deadline = Date.now() + 3000;
  while (!events.some(({ event }) => event === earlier) && Date.now() < deadline) await sleep(25);
  await sleep(500);
  const names = events.map(({ event }) => event);
  const at = names.indexOf(earlier);
  expect(at, `"${earlier}" received: ${names.join(', ')}`).to.be.at.least(0);
  expect(names.slice(at + 1), `events of client "${alias}": ${names.join(', ')}`).to.not.include(later);
});

// QA-MI3-9: a free lease (released, as 687e6d5 keeps it) still reserved for a waiter that is gone.
const GONE_WAITER = 'f'.repeat(32);

Given(
  'a gone waiter is registered on the free lease of my account, just before MongoDB\'s clock stepped back by {int} seconds',
  async function (seconds) {
    await AccountLease.collection.updateOne(
      { _id: myLeaseKey(this) },
      [{
        $set: {
          owner: null,
          expiresAt: { $subtract: ['$$NOW', 1000] },
          waiter: GONE_WAITER,
          // What $$NOW was at its last poll, as the clock reads after stepping back.
          waiterAt: { $add: ['$$NOW', seconds * 1000] },
        },
      }],
      { upsert: true }
    );
  }
);

Given('a gone waiter is registered on the free lease of my account until {string}', async function (isoDate) {
  await AccountLease.collection.updateOne(
    { _id: myLeaseKey(this) },
    [{
      $set: {
        owner: null,
        expiresAt: { $subtract: ['$$NOW', 1000] },
        waiter: GONE_WAITER,
        waiterAt: { $literal: new Date(isoDate) },
      },
    }],
    { upsert: true }
  );
});
