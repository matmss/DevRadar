// Steps for mi-pr2-recheck.feature (QA re-check of multi-instance PR2 at 518b314). Scratch bus
// collections are registered in `world.scratchBusCollections`, dropped by push-bus.steps.js.
const { Given, When, Then, After } = require('@cucumber/cucumber');
const { expect } = require('chai');
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const { DEFAULT_COLLECTION } = require('../../../../dev/backend/src/services/devEventBus');
const { instanceNamed } = require('../support/instances');

const { Timestamp, ObjectId } = mongoose.mongo;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} name @returns {import('mongodb').Collection} */
function scratch(name) {
  expect(name, 'a scratch bus collection, never the real one').to.not.equal(DEFAULT_COLLECTION);
  return mongoose.connection.db.collection(name);
}

/**
 * A hand-written bus event as publish() writes it (origin: no instance's).
 * @param {{ ts?: Timestamp, latitude?: number, longitude?: number, payloadId?: string }} options
 */
function busEvent({ ts = new Timestamp({ t: 0, i: 0 }), latitude = -3.119, longitude = -60.0217, payloadId }) {
  const _id = new ObjectId();
  return {
    _id,
    ts,
    kind: 'event',
    origin: 'qa-hand-written',
    event: 'new-dev',
    position: { latitude, longitude },
    techs: ['ReactJS'],
    payload: JSON.stringify({ _id: payloadId || _id.toHexString(), techs: ['ReactJS'] }),
  };
}

/** @param {number} minutes @param {number} i @returns {Timestamp} */
function tsAhead(minutes, i) {
  return new Timestamp({ t: Math.floor(Date.now() / 1000) + minutes * 60, i });
}

Given('a scratch bus collection {string} that holds up to {int} documents', async function (name, max) {
  scratch(name);
  this.scratchBusCollections = [...(this.scratchBusCollections || []), name];
  await mongoose.connection.db.dropCollection(name).catch(() => {});
  await mongoose.connection.db.createCollection(name, { capped: true, size: 16 * 1024 * 1024, max });
});

Given(
  '{int} bus events dated {int} minutes ahead at latitude {string}, longitude {string} are written to {string}',
  async function (count, minutes, latitude, longitude, name) {
    const docs = Array.from({ length: count }, (_, i) => busEvent({
      ts: tsAhead(minutes, i + 1), latitude: Number(latitude), longitude: Number(longitude),
    }));
    await scratch(name).insertMany(docs);
  }
);

When(
  'a bus event dated {int} minutes ahead at latitude {string}, longitude {string} with payload _id {string} is written to {string}',
  async function (minutes, latitude, longitude, payloadId, name) {
    await scratch(name).insertOne(busEvent({
      ts: tsAhead(minutes, 1), latitude: Number(latitude), longitude: Number(longitude), payloadId,
    }));
  }
);

When('{int} bus events matching no socket are written to {string}', { timeout: 30000 }, async function (count, name) {
  for (let done = 0; done < count; done += 1000) {
    const docs = Array.from({ length: Math.min(1000, count - done) }, () => busEvent({}));
    await scratch(name).insertMany(docs);
  }
});

// --- Holding a new instance's first bus read (so its socket is connected before it) ------------

const { Collection } = mongoose.mongo;
const realFind = Collection.prototype.find;
After(function () {
  Collection.prototype.find = realFind;
  if (this.releaseHeldBusCursor) this.releaseHeldBusCursor();
});

Given('the first bus cursor opened on {string} waits until released', function (name) {
  scratch(name);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  this.releaseHeldBusCursor = release;
  Collection.prototype.find = function heldFind(...args) {
    const cursor = realFind.apply(this, args);
    // only the tailer's cursor (findOne also goes through find)
    if (this.collectionName !== name || !(args[1] && args[1].tailable)) return cursor;
    Collection.prototype.find = realFind;
    const iterate = cursor[Symbol.asyncIterator].bind(cursor);
    cursor[Symbol.asyncIterator] = async function* held() {
      await gate;
      yield* { [Symbol.asyncIterator]: iterate };
    };
    return cursor;
  };
});

When('the held bus cursor is released', function () {
  expect(this.releaseHeldBusCursor, 'a held bus cursor').to.be.a('function');
  this.releaseHeldBusCursor();
});

Then('client {string} should have received at most {int} event(s) whose payload _id is {string}', function (alias, count, id) {
  const events = this.receivedEvents[alias];
  expect(events, `client "${alias}"`).to.be.an('array');
  const matching = events.filter(({ payload }) => payload && payload._id === id);
  expect(matching.length, `events of client "${alias}" with payload _id ${id}`).to.be.at.most(count);
});

// --- Counting what an instance receives from the bus (events.receive is looked up per event) ----

Given('instance {string} counts the bus events it receives', function (name) {
  const { events } = instanceNamed(this, name).context;
  const receive = events.receive;
  const counts = new Map();
  this.busReceiveCounts = { ...(this.busReceiveCounts || {}), [name]: counts };
  events.receive = (doc) => {
    const key = String(doc._id);
    counts.set(key, (counts.get(key) || 0) + 1);
    return receive(doc);
  };
});

Then(
  'instance {string} should have received {int} bus events within {int} seconds',
  { timeout: 60000 },
  async function (name, count, seconds) {
    const counts = this.busReceiveCounts[name];
    const deadline = Date.now() + seconds * 1000;
    while (counts.size < count && Date.now() < deadline) await sleep(50);
    expect(counts.size, `distinct bus events instance "${name}" received`).to.equal(count);
  }
);

Then('instance {string} should have received no bus event twice', function (name) {
  const counts = this.busReceiveCounts[name];
  const twice = [...counts.values()].filter((n) => n > 1).length;
  expect(twice, `bus events instance "${name}" received more than once (of ${counts.size})`).to.equal(0);
});
