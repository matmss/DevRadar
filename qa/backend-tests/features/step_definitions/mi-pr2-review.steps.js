// Steps for mi-pr2-review.feature (QA review of multi-instance PR2, the dev_events push bus).
// Instances come from multi-instance.steps.js / push-bus.steps.js; scratch bus collections are
// registered in `world.scratchBusCollections`, which push-bus.steps.js drops after the scenario.
const { Given, When, Then, After } = require('@cucumber/cucumber');
const { expect } = require('chai');
const io = require('socket.io-client');
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const { DEFAULT_COLLECTION } = require('../../../../dev/backend/src/services/devEventBus');
const { instanceNamed } = require('../support/instances');
const { testSessionToken } = require('../support/session');

const { Timestamp, ObjectId } = mongoose.mongo;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NATIVE_VIEWER = 'native-viewer';

/** @param {() => boolean | Promise<boolean>} predicate @param {number} timeoutMs */
async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

/** @param {string} name @returns {import('mongodb').Collection} */
function scratch(name) {
  expect(name, 'a scratch bus collection, never the real one').to.not.equal(DEFAULT_COLLECTION);
  return mongoose.connection.db.collection(name);
}

// --- QA-MI2-1: the native app's WebSocket handshake -------------------------------------------

/**
 * @param {import('socket.io-client').Socket} socket
 * @returns {Promise<string>} 'accepted', 'refused' or 'timeout'
 */
function handshakeOutcome(socket) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 3000);
    socket.on('connect', () => { clearTimeout(timer); resolve('accepted'); });
    socket.on('connect_error', (err) => {
      clearTimeout(timer);
      this.nativeConnectError = (err.data && err.data.code) || err.message;
      resolve('refused');
    });
  });
}

// React Native's native WebSocket (Android WebSocketModule.kt getDefaultOrigin, iOS SocketRocket)
// sends "Origin: http(s)://<host>[:port]" of the URL it dials; its XHR (polling) sends none.
When(
  "a native app client connects to instance {string} with WebSocket only, sending the backend's own origin like React Native",
  async function (name) {
    const { url } = instanceNamed(this, name);
    const socket = io(url, {
      // dev/mobile/src/services/socket.js since PR2
      transports: ['websocket'],
      extraHeaders: { Origin: new URL(url).origin },
      auth: { token: testSessionToken(NATIVE_VIEWER) },
      query: { latitude: '-23.5505', longitude: '-46.6333', techs: 'ReactJS' },
      forceNew: true,
      reconnection: false,
    });
    this.sockets.push(socket); // closed by hooks.js
    this.nativeSocket = socket;
    this.handshakeResult = await handshakeOutcome.call(this, socket);
  }
);

When(
  "a native app client connects to instance {string} polling first, then upgrading with the backend's own origin like React Native",
  async function (name) {
    const { url } = instanceNamed(this, name);
    const socket = io(url, {
      // the pre-PR2 app: default transports (polling, then the WebSocket upgrade)
      transportOptions: { websocket: { extraHeaders: { Origin: new URL(url).origin } } },
      auth: { token: testSessionToken(NATIVE_VIEWER) },
      query: { latitude: '-23.5505', longitude: '-46.6333', techs: 'ReactJS' },
      forceNew: true,
      reconnection: false,
    });
    this.sockets.push(socket);
    this.nativeSocket = socket;
    this.handshakeResult = await handshakeOutcome.call(this, socket);
  }
);

Then('that native app connection should be accepted', function () {
  expect(this.handshakeResult, `native app handshake (connect_error: ${this.nativeConnectError})`).to.equal('accepted');
});

Then('that native app connection should have upgraded to WebSocket', async function () {
  const { engine } = this.nativeSocket.io;
  const upgraded = await waitFor(() => engine.transport && engine.transport.name === 'websocket', 3000);
  expect(upgraded, `transport is ${engine.transport && engine.transport.name}`).to.equal(true);
});

// --- Scratch bus collections and hand-written bus documents -----------------------------------

Given('a scratch bus collection {string} for this scenario', async function (name) {
  scratch(name);
  this.scratchBusCollections = [...(this.scratchBusCollections || []), name];
  await mongoose.connection.db.dropCollection(name).catch(() => {});
  // The same options the bus itself uses, smaller.
  await mongoose.connection.db.createCollection(name, { capped: true, size: 1024 * 1024, max: 5000 });
});

/** A bus event far from every socket of these scenarios (Manaus), so it is never pushed. */
function handWrittenEvent(fields) {
  return {
    ts: new Timestamp({ t: 0, i: 0 }), // mongod fills an empty Timestamp in the second field
    kind: 'event',
    origin: 'qa-hand-written',
    event: 'new-dev',
    position: { latitude: -3.119, longitude: -60.0217 },
    techs: ['ReactJS'],
    payload: '{"_id":"qa-hand-written"}',
    ...fields,
  };
}

When('a bus document whose _id cannot be turned into a string is written to {string}', async function (name) {
  // String({ toString: 1 }) throws "Cannot convert object to primitive value"
  await scratch(name).insertOne({ _id: { toString: 1 }, ...handWrittenEvent({}) });
});

When('a bus event dated one hour ahead, matching no socket, is written to {string}', async function (name) {
  const t = Math.floor(Date.now() / 1000) + 3600;
  await scratch(name).insertOne({ _id: new ObjectId(), ...handWrittenEvent({ ts: new Timestamp({ t, i: 1 }) }) });
});

When('{int} malformed bus documents are written to {string}', async function (count, name) {
  // payload is not a string: devEventBus.js wellFormed() refuses them
  const docs = Array.from({ length: count }, () => ({ _id: new ObjectId(), ...handWrittenEvent({ payload: 42 }) }));
  await scratch(name).insertMany(docs);
});

When('instance {string} has re-opened its bus cursor after the kill', async function (name) {
  const { bus } = instanceNamed(this, name).context;
  const reopened = await waitFor(() => bus.status().cursorsOpened >= 2 && bus.status().tailing, 5000);
  expect(reopened, `instance "${name}" should have re-opened its bus cursor`).to.equal(true);
  // the re-opened cursor's first getMore has run
  await sleep(300);
});

// --- QA-MI2-4: a drop between ensureCollection() and insertMany() -----------------------------

const droppingStubs = [];
After(function () {
  while (droppingStubs.length > 0) {
    const collection = droppingStubs.pop();
    delete collection.insertMany;
  }
});

Given('the bus collection of instance {string} is dropped just before its next bus write', function (name) {
  const collection = instanceNamed(this, name).context.bus.collection();
  expect(collection, `instance "${name}" bus collection`).to.not.equal(null);
  scratch(collection.collectionName);
  const real = collection.insertMany;
  collection.insertMany = async function droppedFirst(...args) {
    delete collection.insertMany;
    await mongoose.connection.db.dropCollection(collection.collectionName);
    return real.apply(this, args);
  };
  droppingStubs.push(collection);
});

Then('the bus collection {string} should be capped within {int} seconds', async function (name, seconds) {
  scratch(name);
  let info;
  const capped = await waitFor(async () => {
    [info] = await mongoose.connection.db.listCollections({ name }).toArray();
    return Boolean(info && info.options && info.options.capped);
  }, seconds * 1000);
  expect(capped, `${name} should be capped again, found ${JSON.stringify(info && info.options)}`).to.equal(true);
});

// --- Logs ---------------------------------------------------------------------------------------

Then('the server should have logged at most {int} lines containing {string}', async function (max, text) {
  expect(this.capturedLines, 'logs should be captured').to.be.an('array');
  const lines = this.capturedLines.filter((line) => line.includes(text));
  expect(lines.length, `log lines containing "${text}" (first: ${JSON.stringify(lines.slice(0, 2))})`).to.be.at.most(max);
});
