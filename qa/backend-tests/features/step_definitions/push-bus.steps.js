// Steps for push-bus.feature: the cross-instance live push bus (multi-instance PR2,
// dev/backend/src/services/devEventBus.js), a MongoDB capped collection every instance publishes
// to and tails. Instances come from multi-instance.steps.js ("backend instances A and B share the
// database") and support/testApp.js startTestInstance; sockets from the "signed-in client ... is
// connected to instance" step there. Failures are injected by stubbing one method of an
// instance's own bus collection object (an own property, deleted again in After).
const { Given, When, Then, After } = require('@cucumber/cucumber');
const { expect } = require('chai');
const request = require('supertest');
const util = require('util');
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const Dev = require('../../../../dev/backend/src/models/Dev');
const { DEFAULT_COLLECTION } = require('../../../../dev/backend/src/services/devEventBus');
const { startTestInstance } = require('../support/testApp');
const { instanceNamed } = require('../support/instances');
const { githubIdFor } = require('../support/github-mock');
const { testSessionToken } = require('../support/session');

const POLL_MS = 25;
const ORDER_TIMEOUT_MS = 3000;
// After the expected events arrived, how long to wait for an unexpected extra one.
const SETTLE_MS = 300;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {() => boolean | Promise<boolean>} predicate
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/** @param {object} world @param {string} alias @returns {{ event: string, payload: unknown }[]} */
function eventsOf(world, alias) {
  const events = world.receivedEvents[alias];
  if (!events) throw new Error(`No client "${alias}" in this scenario`);
  return events;
}

/** @param {object} world @param {string} name @returns {import('mongodb').Collection} */
function busCollectionOf(world, name) {
  const collection = instanceNamed(world, name).context.bus.collection();
  if (!collection) throw new Error(`Instance "${name}" has no bus collection yet`);
  return collection;
}

// Stubbed bus collection methods, removed after the scenario: [collection, method][]
After(function () {
  for (const [collection, method] of this.busStubs || []) delete collection[method];
  this.busStubs = [];
  for (const wake of this.busDelayWakers || []) wake();
  this.busDelayWakers = [];
  if (this.releaseHeldBusEvent) this.releaseHeldBusEvent();
});

/**
 * Replaces `method` on an instance's bus collection object (an own property over the prototype's).
 * @param {object} world
 * @param {string} name
 * @param {string} method
 * @param {(real: Function, ...args: unknown[]) => unknown} replacement
 */
function stubBusMethod(world, name, method, replacement) {
  const collection = busCollectionOf(world, name);
  const real = collection[method];
  collection[method] = function stubbed(...args) {
    return replacement.call(this, real.bind(this), ...args);
  };
  world.busStubs = [...(world.busStubs || []), [collection, method]];
}

// --- Writes -----------------------------------------------------------------------------------

/**
 * PUT /devs/me on `name` as the signed-in user.
 * @param {object} world
 * @param {string} name
 * @param {{ techs: string, latitude: string, longitude: string }} body
 */
async function updateProfile(world, name, body) {
  world.response = await request(instanceNamed(world, name).url)
    .put('/devs/me')
    .set('Authorization', `Bearer ${world.sessionToken}`)
    .send(body);
}

// "I update my profile on instance X with techs ..., latitude ... and longitude ..." is defined in
// shared-auth.steps.js (it keeps the response; the scenarios check its status where it matters).

When('I update my profile on instance {string} {int} times', async function (name, times) {
  for (let i = 0; i < times; i += 1) {
    await updateProfile(this, name, { techs: 'ReactJS', latitude: String(-23.551 - i / 10000), longitude: '-46.633' });
    expect(this.response.status, `profile update ${i + 1}`).to.equal(200);
  }
});

Given(
  'my developer profile is stored with the string _id {string} at latitude {string} and longitude {string} with techs {string}',
  async function (id, latitude, longitude, techs) {
    // Hand-edited data (QA-PB-1): an _id Mongoose cannot cast to an ObjectId, written by the driver.
    await Dev.collection.insertOne({
      _id: id,
      github_id: githubIdFor('gaearon'),
      github_username: 'gaearon',
      name: 'Dan Abramov',
      avatar_url: `https://avatars.githubusercontent.com/u/${githubIdFor('gaearon')}?v=4`,
      bio: 'Hand-edited',
      techs: techs.split(',').map((tech) => tech.trim()),
      location: { type: 'Point', coordinates: [Number(longitude), Number(latitude)] },
    });
  }
);

// --- What clients received --------------------------------------------------------------------

Then('client {string} should have received {string} in that order', async function (alias, list) {
  const expected = list.split(',').map((name) => name.trim());
  await waitFor(() => eventsOf(this, alias).length >= expected.length, ORDER_TIMEOUT_MS);
  await sleep(SETTLE_MS);
  expect(eventsOf(this, alias).map(({ event }) => event), `events of client "${alias}"`).to.deep.equal(expected);
});

Then('client {string} should have received only {string}', async function (alias, eventName) {
  await sleep(SETTLE_MS);
  expect(eventsOf(this, alias).map(({ event }) => event), `events of client "${alias}"`).to.deep.equal([eventName]);
});

Then('client {string} should have received nothing within {int} seconds', async function (alias, seconds) {
  await sleep(seconds * 1000);
  expect(eventsOf(this, alias).map(({ event }) => event), `events of client "${alias}"`).to.deep.equal([]);
});

Then('clients {string} and {string} should have received identical payloads', function (first, second) {
  // The JSON text, so key order and every value's representation count too.
  const asText = (alias) => eventsOf(this, alias).map(({ event, payload }) => `${event} ${JSON.stringify(payload)}`);
  expect(asText(first).length, `events of client "${first}"`).to.be.greaterThan(0);
  expect(asText(second), `client "${second}" vs client "${first}"`).to.deep.equal(asText(first));
});

Then('every payload client {string} received should have _id {string}', function (alias, id) {
  const ids = eventsOf(this, alias).map(({ payload }) => payload && payload._id);
  expect(ids.length).to.be.greaterThan(0);
  expect(ids, `payload _ids of client "${alias}"`).to.deep.equal(ids.map(() => id));
});

Then('the last event client {string} received should have _id {string}', function (alias, id) {
  const events = eventsOf(this, alias);
  const last = events[events.length - 1];
  expect(last && last.payload && last.payload._id).to.equal(id);
});

When(
  'an event for the place of {string} with a ts {int} seconds older than the newest bus event is written to {string}',
  async function (alias, seconds, name) {
    eventsOf(this, alias);
    expect(name, 'a scratch bus collection').to.not.equal(DEFAULT_COLLECTION);
    const collection = mongoose.connection.db.collection(name);
    const [newest] = await collection.find({ kind: 'event' }).sort({ $natural: -1 }).limit(1).toArray();
    expect(newest, 'an event on the bus').to.not.equal(undefined);
    // A hand-written ts (mongod keeps a non-empty one as written): an insert that got its ts
    // `seconds` before the newest event but only now takes its place in the collection.
    await collection.insertOne({
      _id: new mongoose.mongo.ObjectId(),
      ts: new mongoose.mongo.Timestamp({ t: newest.ts.t - seconds, i: 1 }),
      kind: 'event',
      origin: 'qa-lagging-writer',
      event: 'new-dev',
      position: { latitude: -23.551, longitude: -46.633 },
      techs: ['ReactJS'],
      payload: '{"_id":"qa-lagging-event"}',
    });
  }
);

When(
  '{int} events for the place of {string} with the same ts, just after the newest bus document, are written to {string}',
  async function (count, alias, name) {
    eventsOf(this, alias);
    expect(name, 'a scratch bus collection').to.not.equal(DEFAULT_COLLECTION);
    const collection = mongoose.connection.db.collection(name);
    const [newest] = await collection.find({}).sort({ $natural: -1 }).limit(1).toArray();
    expect(newest, 'a document on the bus (the start marker)').to.not.equal(undefined);
    // One hand-written ts for all (mongod keeps a non-empty one as written), just after the
    // newest document, so it is after the instance's start marker and not dated ahead.
    const ts = new mongoose.mongo.Timestamp({ t: newest.ts.t, i: newest.ts.i + 1000 });
    const docs = Array.from({ length: count }, (_, i) => ({
      _id: new mongoose.mongo.ObjectId(),
      ts,
      kind: 'event',
      origin: 'qa-same-ts-writer',
      event: 'new-dev',
      position: { latitude: -23.551, longitude: -46.633 },
      techs: ['ReactJS'],
      payload: JSON.stringify({ _id: `qa-same-ts-${i + 1}` }),
    }));
    await collection.insertMany(docs, { ordered: true });
  }
);

Then('the last event client {string} received should list the techs {string}', function (alias, techs) {
  const events = eventsOf(this, alias);
  const last = events[events.length - 1];
  expect(last && last.payload && last.payload.techs).to.deep.equal(techs.split(',').map((tech) => tech.trim()));
});

// --- Bus writes -------------------------------------------------------------------------------

// The delay ends early when the scenario ends (After): otherwise a delay longer than the rest of
// the scenario writes this scenario's event to the shared bus during the NEXT scenario, whose
// instances then deliver it (seen as a stray dev-updated in mi-pr3-review.feature QA-MI3-8 run
// after QA-MI3-7). Woken in After, the write lands before the next scenario's start markers.
Given('the next bus write of instance {string} takes {int} ms', function (name, ms) {
  const world = this;
  let delayed = false;
  stubBusMethod(this, name, 'insertMany', async function slow(real, ...args) {
    if (!delayed) {
      delayed = true;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        world.busDelayWakers = [...(world.busDelayWakers || []), () => { clearTimeout(timer); resolve(); }];
      });
    }
    return real(...args);
  });
});

Given('the next bus write of instance {string} fails', function (name) {
  let failed = false;
  stubBusMethod(this, name, 'insertMany', function failing(real, ...args) {
    if (failed) return real(...args);
    failed = true;
    return Promise.reject(new mongoose.mongo.MongoServerError({ message: 'simulated bus write failure', code: 50 }));
  });
});

Given('instance {string} has written its events to the bus', async function (name) {
  await instanceNamed(this, name).context.bus.idle();
});

// --- Instances --------------------------------------------------------------------------------

/**
 * @param {object} world
 * @param {string} name
 * @param {object} [options] - createServer options
 */
async function startNamedInstance(world, name, options) {
  const instance = await startTestInstance(world, options);
  world.instancesByName[name] = { context: instance.context, url: instance.url, server: instance.server };
}

When('backend instance {string} starts', async function (name) {
  await startNamedInstance(this, name);
});

When('backend instance {string} starts with the bus collection {string}', async function (name, collectionName) {
  await startNamedInstance(this, name, { eventBus: { collectionName } });
});

When('instance {string} is closed', async function (name) {
  const instance = instanceNamed(this, name);
  const server = instance.server || (name === 'A' ? this.server : null);
  expect(server, `the server of instance "${name}"`).to.not.equal(null);
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await instance.context.close();
});

Then('instance {string} should not be tailing the bus', function (name) {
  const status = instanceNamed(this, name).context.bus.status();
  expect(status.state, `bus state of instance "${name}"`).to.equal('stopped');
  expect(status.tailing, `instance "${name}" tailing`).to.equal(false);
});

Then('instance {string} should run without the bus', async function (name) {
  const { bus } = instanceNamed(this, name).context;
  await bus.ready();
  expect(bus.status().state, `bus state of instance "${name}"`).to.equal('disabled');
});

// --- Collections ------------------------------------------------------------------------------

// Collections a scenario created for one instance's bus, dropped after it (no tailer is left by
// then: hooks.js closed every instance; this After runs first, so close them here too).
After(async function () {
  if (!this.scratchBusCollections || this.scratchBusCollections.length === 0) return;
  const contexts = [this.context, ...(this.extraInstances || []).map(({ context }) => context)];
  await Promise.all(contexts.map((context) => context.close()));
  for (const name of this.scratchBusCollections) {
    await mongoose.connection.db.dropCollection(name).catch(() => {});
  }
  this.scratchBusCollections = [];
});

/** @param {object} world @param {string} name */
async function dropAfterScenario(world, name) {
  expect(name, 'a scratch bus collection, never the real one').to.not.equal(DEFAULT_COLLECTION);
  world.scratchBusCollections = [...(world.scratchBusCollections || []), name];
  await mongoose.connection.db.dropCollection(name).catch(() => {});
}

Given('a collection {string} that is not capped holds {int} document(s)', async function (name, count) {
  await dropAfterScenario(this, name);
  await mongoose.connection.db.createCollection(name);
  const docs = Array.from({ length: count }, (_, i) => ({ note: `not a bus event ${i}` }));
  await mongoose.connection.db.collection(name).insertMany(docs);
});

Given('a capped bus collection {string} that keeps at most {int} documents', async function (name, max) {
  await dropAfterScenario(this, name);
  await mongoose.connection.db.createCollection(name, { capped: true, size: 4096, max });
});

Then('the collection {string} should still not be capped and hold {int} document(s)', async function (name, count) {
  const [info] = await mongoose.connection.db.listCollections({ name }).toArray();
  expect(info, `collection ${name}`).to.not.equal(undefined);
  expect(Boolean(info.options && info.options.capped), `${name} capped`).to.equal(false);
  expect(await mongoose.connection.db.collection(name).countDocuments()).to.equal(count);
});

// --- Cursors on the database ------------------------------------------------------------------

/**
 * The bus cursors MongoDB has open for an instance (its tailer's filter names its origin), idle or
 * in a getMore.
 * @param {string} origin
 * @returns {Promise<{ id: unknown, ns: string }[]>}
 */
async function busCursorsOf(origin) {
  const ops = await mongoose.connection.client.db('admin')
    .aggregate([{ $currentOp: { idleCursors: true, allUsers: true } }])
    .toArray();
  return ops
    .filter((op) => {
      const filter = op.cursor && op.cursor.originatingCommand && op.cursor.originatingCommand.filter;
      return filter && filter.origin && filter.origin.$ne === origin;
    })
    .map((op) => ({ id: op.cursor.cursorId, ns: op.ns }));
}

Then(/^the database should have (\d+) tailing bus cursors? of instance "([^"]*)"$/, async function (count, name) {
  const { origin } = instanceNamed(this, name).context.bus;
  let found = [];
  await waitFor(async () => {
    found = await busCursorsOf(origin);
    return found.length === Number(count);
  }, 2000);
  expect(found.length, `bus cursors of instance "${name}" on the database`).to.equal(Number(count));
});

When('the tailing bus cursor of instance {string} is killed on the database', async function (name) {
  const { origin } = instanceNamed(this, name).context.bus;
  let found = [];
  await waitFor(async () => {
    found = await busCursorsOf(origin);
    return found.length === 1;
  }, 2000);
  expect(found.length, `bus cursors of instance "${name}"`).to.equal(1);
  const [{ id, ns }] = found;
  const collection = ns.slice(ns.indexOf('.') + 1);
  // $currentOp may answer a small cursor id as a plain number; killCursors needs a BSON long.
  const cursorId = mongoose.mongo.Long.fromValue(id);
  const result = await mongoose.connection.db.command({ killCursors: collection, cursors: [cursorId] });
  expect(result.cursorsKilled.length, 'cursors killed').to.equal(1);
});

When('the bus collection is dropped on the database', async function () {
  this.cursorsOpenedBeforeDrop = {};
  for (const [name, { context }] of Object.entries(this.instancesByName)) {
    this.cursorsOpenedBeforeDrop[name] = context.bus.status().cursorsOpened;
  }
  await mongoose.connection.db.dropCollection(DEFAULT_COLLECTION);
});

Then('the bus collection should be capped again within {int} seconds', async function (seconds) {
  const capped = await waitFor(async () => {
    const [info] = await mongoose.connection.db.listCollections({ name: DEFAULT_COLLECTION }).toArray();
    return Boolean(info && info.options && info.options.capped);
  }, seconds * 1000);
  expect(capped, `${DEFAULT_COLLECTION} created capped again`).to.equal(true);
});

When('instance {string} has re-opened its bus cursor since the drop', async function (name) {
  const { bus } = instanceNamed(this, name).context;
  const before = this.cursorsOpenedBeforeDrop[name];
  // Re-opened, and the new cursor stays open on the database (not one that died at once).
  const reopened = await waitFor(async () => bus.status().cursorsOpened > before && bus.status().tailing
    && (await busCursorsOf(bus.origin)).length === 1, 6000);
  expect(reopened, `instance "${name}" should have re-opened its bus cursor`).to.equal(true);
});

Given('opening a bus cursor on instance {string} fails with a network error', function (name) {
  this.busFindAttempts = 0;
  this.busFindFails = true;
  stubBusMethod(this, name, 'find', (real, ...args) => {
    if (!this.busFindFails) return real(...args);
    this.busFindAttempts += 1;
    throw new mongoose.mongo.MongoNetworkError('simulated network error');
  });
});

When('opening a bus cursor on instance {string} works again', function (name) {
  instanceNamed(this, name); // the instance exists
  this.busFindFails = false;
});

When('{int} ms pass', async function (ms) {
  await sleep(ms);
});

Then('instance {string} should have tried to open a bus cursor between {int} and {int} times', function (name, min, max) {
  instanceNamed(this, name);
  expect(this.busFindAttempts, 'bus cursor openings').to.be.within(min, max);
});

// --- Holding an instance's delivery -----------------------------------------------------------

Given('instance {string} holds the next event it receives from the bus', function (name) {
  const { events } = instanceNamed(this, name).context;
  const receive = events.receive;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  this.releaseHeldBusEvent = release;
  this.heldBusEventReceived = new Promise((received) => {
    // The bus awaits onEvent, so while this is pending the tailer reads no further.
    events.receive = async (doc) => {
      events.receive = receive;
      received();
      await gate;
      return receive(doc);
    };
  });
});

Given('instance {string} fails to push the next event it receives from the bus', function (name) {
  const { events } = instanceNamed(this, name).context;
  const receive = events.receive;
  events.receive = () => {
    events.receive = receive;
    throw new TypeError('simulated push failure');
  };
  this.restoreReceive = () => { events.receive = receive; };
});

After(function () {
  if (this.restoreReceive) this.restoreReceive();
});

When('instance {string} has received the held event', async function (name) {
  instanceNamed(this, name);
  const received = await Promise.race([this.heldBusEventReceived.then(() => true), sleep(3000).then(() => false)]);
  expect(received, `instance "${name}" should have received an event from the bus`).to.equal(true);
  this.cursorsOpenedWhenHeld = instanceNamed(this, name).context.bus.status().cursorsOpened;
});

When('instance {string} is released', function (name) {
  instanceNamed(this, name);
  this.releaseHeldBusEvent();
});

When('instance {string} has re-opened its bus cursor', async function (name) {
  const { bus } = instanceNamed(this, name).context;
  const reopened = await waitFor(
    () => bus.status().cursorsOpened > this.cursorsOpenedWhenHeld && bus.status().tailing,
    5000
  );
  expect(reopened, `instance "${name}" should have re-opened its bus cursor`).to.equal(true);
});

// --- Logs -------------------------------------------------------------------------------------

const realConsoleWarn = console.warn;
const realConsoleError = console.error;

After(function () {
  console.warn = realConsoleWarn;
  console.error = realConsoleError;
});

Given("the server's warnings and errors are captured", function () {
  this.capturedLines = [];
  const capture = (...args) => {
    this.capturedLines.push(args.map((arg) => (typeof arg === 'string' ? arg : util.inspect(arg))).join(' '));
  };
  console.warn = capture;
  console.error = capture;
});

/** @param {object} world @param {string} text @returns {string[]} */
function linesContaining(world, text) {
  expect(world.capturedLines, 'logs should be captured').to.be.an('array');
  return world.capturedLines.filter((line) => line.includes(text));
}

Then(/^the server should have logged (\d+) lines? containing "(.*)"$/, async function (count, text) {
  await sleep(50);
  const unescaped = text.replace(/\\"/g, '"');
  expect(linesContaining(this, unescaped), `log lines containing ${unescaped}: ${JSON.stringify(this.capturedLines)}`)
    .to.have.length(Number(count));
});

Then('the server should log a line containing {string} within {int} seconds', async function (text, seconds) {
  const logged = await waitFor(() => linesContaining(this, text).length > 0, seconds * 1000);
  expect(logged, `a log line containing ${text}: ${JSON.stringify(this.capturedLines)}`).to.equal(true);
});

Then("no captured log line should contain the developer's data or a session token", function () {
  const secrets = ['gaearon', 'Dan Abramov', 'ReactJS', '-23.55', '-46.63', this.sessionToken, testSessionToken('socket-viewer')];
  for (const line of this.capturedLines) {
    for (const secret of secrets.filter(Boolean)) {
      expect(line.includes(secret), `log line ${JSON.stringify(line)} contains ${secret}`).to.equal(false);
    }
  }
});
