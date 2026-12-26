// Steps of graceful-shutdown.feature (multi-instance PR6, spec dev/docs/09-graceful-shutdown-spec.md;
// dev/backend/src/shutdown.js).
//
// In process: "instance X shuts down gracefully" builds X's shutdown with the module's seams: an
// emitter of the test for the signals, an `exit` that records the code and a snapshot of X at that
// moment (never the real process.exit), recorded log lines, and a stand-in for the MongoDB
// connection (the suite's one real connection must stay open; step 8 is observed through it).
// Reuses the instance, sign-in, profile, bus and socket steps of multi-instance.steps.js,
// account-lease.steps.js, push-bus.steps.js, shared-auth.steps.js, health.steps.js and
// realtime.steps.js.
//
// Child processes (@backend-process): startup-retry.steps.js's process and MongoDB steps and hooks,
// plus the shutdown settings and a probe line for the mongoose connection's close
// (fixtures/shutdown/mongoose-close-probe.js). Every connection dials 127.0.0.1 (BUG-013).
const { After, Given, When, Then } = require('@cucumber/cucumber');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const path = require('path');
const { expect } = require('chai');
const request = require('supertest');
const io = require('socket.io-client');
const { MongoClient } = require('../../../../dev/backend/node_modules/mongodb');
const AccountLease = require('../../../../dev/backend/src/models/AccountLease');
const { createShutdown } = require('../../../../dev/backend/src/shutdown');

// Lower bounds ("no sooner than N ms after the signal") allow 25 ms of slack; upper bounds stay
// exact. The test reads Date.now() just before the signal, but Node measures a timer from libuv's
// loop time, cached at the start of the loop iteration: a timer set late in a long tick (the
// signal handler runs inside one) starts counting earlier than that Date.now(), so it fires early
// by as much as the tick had already run. CI saw 1 ms ("expected 1499 to be at least 1500",
// nightly 2026-12-22, PR #124) and 2 ms ("expected 798 to be at least 799", PR #140) with a
// 1 ms slack. The features' lower bounds are 800 and 1500 ms, so 25 ms still tells a timer that
// waited from one that did not.
const CLOCK_SLACK_MS = 25;
const { instanceNamed } = require('../support/instances');
const { startTcpBalancer } = require('../support/tcp-balancer');
const { LOOPBACK, tcpProbe, startBackendProcess } = require('../support/backend-process');
const { TEST_JWT_SECRET } = require('../support/auth-config');
const { testSessionToken } = require('../support/session');
const Dev = require('../../../../dev/backend/src/models/Dev');

const PROBE = path.resolve(__dirname, '../fixtures/shutdown/mongoose-close-probe.js');
const SOCKET_VIEWER = 'socket-viewer';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls `check` every 10 ms until it returns true or `ms` passes.
 * @returns {Promise<boolean>} whether it held in time
 */
async function waitFor(check, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (check()) return true;
    if (Date.now() > deadline) return false;
    await sleep(10);
  }
}

After({ tags: '@graceful-shutdown' }, async function () {
  for (const record of Object.values(this.shutdowns || {})) record.shutdown.dispose();
  this.shutdowns = {};
  for (const socket of this.silentSockets || []) socket.destroy();
  this.silentSockets = [];
  // A delayed lease release must land in this scenario, before hooks.js empties the collection.
  for (const wake of this.leaseReleaseWakers || []) wake();
  this.leaseReleaseWakers = [];
  if (this.restoreLeaseUpdateOne) this.restoreLeaseUpdateOne();
  this.restoreLeaseUpdateOne = null;
  for (const agent of this.keepAliveAgents || []) agent.destroy();
  this.keepAliveAgents = [];
  if (this.balancer) await this.balancer.close();
  this.balancer = null;
});

// --- In process: the shutdown of a named instance -------------------------------------------------

/** @param {object} world @param {string} name @returns {object} the instance's shutdown record */
function shutdownOf(world, name) {
  const record = world.shutdowns && world.shutdowns[name];
  if (!record) throw new Error(`Instance "${name}" has no graceful shutdown in this scenario`);
  return record;
}

/**
 * @param {object} world
 * @param {string} name
 * @param {{ drainDelayMs: number, requestWaitMs: number, timeoutMs?: number }} timings
 */
function shutDownGracefully(world, name, timings) {
  const instance = instanceNamed(world, name);
  const record = {
    name,
    signals: new EventEmitter(),
    lines: [],
    firstSignalAt: null,
    lastSignalAt: null,
    exitCode: null,
    exitAt: null,
    snapshot: null,
    mongooseCloses: 0,
    mongooseCloseHangs: false,
  };
  // The suite shares one mongoose connection: step 8 closes this stand-in instead.
  const mongoose = {
    connection: {
      close: () => {
        record.mongooseCloses += 1;
        return record.mongooseCloseHangs ? new Promise(() => {}) : Promise.resolve();
      },
    },
  };
  record.shutdown = createShutdown({
    server: instance.server,
    context: instance.context,
    mongoose,
    signals: record.signals,
    log: {
      info: (text) => record.lines.push(['info', text]),
      warn: (text) => record.lines.push(['warn', text]),
    },
    // What the process would look like when it exits: taken synchronously, as process.exit would end it.
    exit: (code) => {
      record.exitCode = code;
      record.exitAt = Date.now();
      record.snapshot = {
        connectionCount: instance.context.realtime.connectionCount(),
        steps: record.shutdown.status().steps.length,
        myUpdateAnsweredAt: world.myUpdate ? world.myUpdate.answeredAt : null,
        events: JSON.parse(JSON.stringify(world.receivedEvents || {})),
        // Started now: a release that happened before the exit is in what it reads.
        leases: AccountLease.collection.find({}).toArray(),
      };
    },
    timings: { timeoutMs: 25000, ...timings },
  });
  world.shutdowns = { ...(world.shutdowns || {}), [name]: record };
}

Given(
  'instance {string} shuts down gracefully, with a drain delay of {int} ms and a request wait of {int} ms',
  function (name, drainDelayMs, requestWaitMs) {
    shutDownGracefully(this, name, { drainDelayMs, requestWaitMs });
  }
);

Given(
  'instance {string} shuts down gracefully, with a drain delay of {int} ms, a request wait of {int} ms and a ceiling of {int} ms',
  function (name, drainDelayMs, requestWaitMs, timeoutMs) {
    shutDownGracefully(this, name, { drainDelayMs, requestWaitMs, timeoutMs });
  }
);

Given('the MongoDB connection of instance {string} never closes', function (name) {
  shutdownOf(this, name).mongooseCloseHangs = true;
});

Given('the server context of instance {string} was already closed', async function (name) {
  await instanceNamed(this, name).context.close();
});

When(/^instance "([^"]*)" receives (SIGTERM|SIGINT)$/, function (name, signal) {
  const record = shutdownOf(this, name);
  const at = Date.now();
  if (record.firstSignalAt === null) record.firstSignalAt = at;
  record.lastSignalAt = at;
  record.signals.emit(signal);
});

/** @returns {number | null} ms from the first signal to the start of the step `name` */
function stepStartedAfterSignal(record, name) {
  const step = record.shutdown.status().steps.find((entry) => entry.name === name);
  return step ? step.startedAt - record.firstSignalAt : null;
}

/** Waits for the exit (at most `ms` after `from`), then checks its code and time. */
async function expectExit(record, code, from, ms) {
  await Promise.race([record.shutdown.done(), sleep(Math.max(0, from + ms - Date.now()) + 50)]);
  const { status } = { status: record.shutdown.status() };
  expect(record.exitCode, `exit code; steps: ${JSON.stringify(status.steps)}; log: ${JSON.stringify(record.lines)}`).to.equal(code);
  expect(record.exitAt - from, 'ms from the signal to the exit').to.be.at.most(ms);
}

Then(
  /^instance "([^"]*)" should exit with code (\d+) within (\d+) ms of the (signal|last signal)$/,
  { timeout: 20000 },
  async function (name, code, ms, which) {
    const record = shutdownOf(this, name);
    const from = which === 'signal' ? record.firstSignalAt : record.lastSignalAt;
    await expectExit(record, Number(code), from, Number(ms));
  }
);

Then(
  'instance {string} should exit with code {int} between {int} and {int} ms after the signal',
  { timeout: 20000 },
  async function (name, code, min, max) {
    const record = shutdownOf(this, name);
    await expectExit(record, code, record.firstSignalAt, max);
    expect(record.exitAt - record.firstSignalAt, 'ms from the signal to the exit').to.be.at.least(min - CLOCK_SLACK_MS);
  }
);

Then('instance {string} should not have exited after {int} ms', async function (name, ms) {
  const record = shutdownOf(this, name);
  await sleep(Math.max(0, record.firstSignalAt + ms - Date.now()));
  expect(record.exitCode, `exited: ${JSON.stringify(record.lines)}`).to.equal(null);
});

Then('instance {string} should still be listening', function (name) {
  expect(instanceNamed(this, name).server.listening).to.equal(true);
  expect(stepStartedAfterSignal(shutdownOf(this, name), 'listener'), 'the listener step').to.equal(null);
});

Then('instance {string} should have closed its listener within {int} ms of the signal', async function (name, ms) {
  const record = shutdownOf(this, name);
  await waitFor(() => stepStartedAfterSignal(record, 'listener') !== null, ms + 100);
  const after = stepStartedAfterSignal(record, 'listener');
  expect(after, 'the listener step should have run').to.not.equal(null);
  expect(after, 'ms from the signal to the listener close').to.be.at.most(ms);
  expect(instanceNamed(this, name).server.listening).to.equal(false);
});

Then('instance {string} should have closed its listener no sooner than {int} ms after the signal', function (name, ms) {
  const after = stepStartedAfterSignal(shutdownOf(this, name), 'listener');
  expect(after, 'the listener step should have run').to.not.equal(null);
  expect(after, 'ms from the signal to the listener close').to.be.at.least(ms - CLOCK_SLACK_MS);
});

/** "requests (cut short)" -> requests:cut_short; "drain delay (skipped)"; plain names are done. */
function parseSteps(list) {
  return list.split(',').map((item) => {
    const match = /^\s*(.+?)(?:\s+\((cut short|skipped)\))?\s*$/.exec(item);
    const outcome = match[2] ? match[2].replace(' ', '_') : 'done';
    return `${match[1]}:${outcome}`;
  });
}

Then('instance {string} should have run the steps {string}', async function (name, list) {
  const record = shutdownOf(this, name);
  await waitFor(() => record.exitCode !== null, 5000);
  const ran = record.shutdown.status().steps.map((step) => `${step.name}:${step.outcome}`);
  expect(ran).to.deep.equal(parseSteps(list));
});

Then('instance {string} should have stopped during the step {string}', function (name, step) {
  const { steps } = shutdownOf(this, name).shutdown.status();
  const last = steps[steps.length - 1];
  expect(`${last.name}:${last.outcome}`, JSON.stringify(steps)).to.equal(`${step}:cut_short`);
});

Then('instance {string} should run no further step within {int} ms', async function (name, ms) {
  const record = shutdownOf(this, name);
  expect(record.snapshot, 'the instance should have exited').to.not.equal(null);
  await sleep(ms);
  const { steps, state } = record.shutdown.status();
  expect(steps, JSON.stringify(steps)).to.have.length(record.snapshot.steps);
  expect(steps.every((step) => step.outcome !== 'running'), JSON.stringify(steps)).to.equal(true);
  expect(state).to.equal('exited');
  expect(record.lines.filter(([, text]) => text.startsWith('Shutdown complete'))).to.deep.equal([]);
});

Then('instance {string} should have closed its MongoDB connection once', function (name) {
  expect(shutdownOf(this, name).mongooseCloses).to.equal(1);
});

Then('instance {string} should have logged exactly:', function (name, table) {
  const expected = table.raw().map(([level, text]) => [level.trim(), text.trim()]);
  expect(shutdownOf(this, name).lines).to.deep.equal(expected);
});

Then('the test process should still be running', function () {
  // Reaching this step is the proof: a real process.exit would have ended the Cucumber run.
  expect(process.exitCode === undefined || process.exitCode === 0).to.equal(true);
  expect(Object.values(this.shutdowns).every((record) => record.exitCode !== null)).to.equal(true);
});

// --- In process: what the instance still does ------------------------------------------------------

When('I call GET {string} signed in on instance {string}', async function (urlPath, name) {
  this.response = await request(instanceNamed(this, name).url).get(urlPath).set('Authorization', `Bearer ${this.sessionToken}`);
});

Then('GET {string} on instance {string} should still answer {int}', async function (urlPath, name, status) {
  const response = await request(instanceNamed(this, name).url).get(urlPath);
  expect(response.status).to.equal(status);
});

/** @param {object} world @param {string} name @returns {number} the instance's port */
function portOf(world, name) {
  return Number(new URL(instanceNamed(world, name).url).port);
}

Then(/^a new TCP connection to instance "([^"]*)" should be (accepted|refused)$/, async function (name, outcome) {
  expect(await tcpProbe(portOf(this, name))).to.equal(outcome === 'accepted' ? 'open' : 'refused');
});

// --- In process: profile writes in flight -----------------------------------------------------------

/**
 * Starts `test` now; `world[key]` settles as { response, error } and records when it was answered.
 * @param {object} world
 * @param {string} key
 * @param {import('supertest').Test | Promise<object>} test
 */
function inBackground(world, key, test) {
  const entry = { answeredAt: null };
  entry.outcome = Promise.resolve(test).then(
    (response) => { entry.answeredAt = Date.now(); return { response }; },
    (error) => { entry.answeredAt = Date.now(); return { error }; }
  );
  world[key] = entry;
}

function putMine(world, name, techs, latitude, longitude) {
  return request(instanceNamed(world, name).url)
    .put('/devs/me')
    .set('Authorization', `Bearer ${world.sessionToken}`)
    .send({ techs, latitude, longitude });
}

When(
  'I start updating my profile on instance {string} with techs {string}, latitude {string} and longitude {string}',
  function (name, techs, latitude, longitude) {
    inBackground(this, 'myUpdate', putMine(this, name, techs, latitude, longitude));
  }
);

// Holds the next profile write at the database for good (account-lease.steps.js; its After
// releases it), and starts my update, which then never finishes on its own.
Given('a profile update of mine on instance {string} never gets past the database', async function (name) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  this.releaseHeldWrite = release;
  const realFindOneAndUpdate = Dev.findOneAndUpdate;
  const reached = new Promise((resolve) => {
    Dev.findOneAndUpdate = function held(...args) {
      Dev.findOneAndUpdate = realFindOneAndUpdate;
      resolve();
      return gate.then(() => realFindOneAndUpdate.apply(Dev, args));
    };
  });
  inBackground(this, 'myUpdate', putMine(this, name, 'Go', '-23.5512', '-46.6331'));
  const arrived = await Promise.race([reached.then(() => true), sleep(2000).then(() => false)]);
  expect(arrived, 'the update should have reached the database').to.equal(true);
});

Then('my update should be answered {int} with techs {string}', { timeout: 15000 }, async function (status, techs) {
  expect(this.myUpdate, 'an update was started').to.not.equal(undefined);
  const { response, error } = await this.myUpdate.outcome;
  expect(error, 'the update failed').to.equal(undefined);
  expect(response.status, JSON.stringify(response.body)).to.equal(status);
  expect(response.body.techs).to.deep.equal(techs.split(',').map((tech) => tech.trim()));
});

When('I start deleting my profile on instance {string} in the background', function (name) {
  inBackground(
    this,
    'myDelete',
    request(instanceNamed(this, name).url).delete('/devs/me').set('Authorization', `Bearer ${this.sessionToken}`)
  );
});

Then('my delete in the background should be answered {int}', { timeout: 15000 }, async function (status) {
  const { response, error } = await this.myDelete.outcome;
  expect(error, 'the delete failed').to.equal(undefined);
  expect(response.status, JSON.stringify(response.body)).to.equal(status);
});

// --- In process: the state when the instance exited ---------------------------------------------------

/** @param {object} world @param {string} name @returns {object} the snapshot taken at the exit */
function snapshotOf(world, name) {
  const { snapshot, lines } = shutdownOf(world, name);
  expect(snapshot, `instance "${name}" should have exited; log: ${JSON.stringify(lines)}`).to.not.equal(null);
  return snapshot;
}

Then(
  'when instance {string} exited, my update had been answered and client {string} had received {string}',
  function (name, alias, eventName) {
    const snapshot = snapshotOf(this, name);
    expect(snapshot.myUpdateAnsweredAt, 'my update should have been answered before the exit').to.not.equal(null);
    expect(snapshot.myUpdateAnsweredAt).to.be.at.most(shutdownOf(this, name).exitAt);
    const events = (snapshot.events[alias] || []).map(({ event }) => event);
    expect(events, `events of client "${alias}" at the exit`).to.include(eventName);
  }
);

Then(
  'when instance {string} exited, the lease of my account was stored free, its watermark naming instance {string}\'s {string} bus event',
  async function (name, origin, eventName) {
    const leases = await snapshotOf(this, name).leases;
    expect(leases, JSON.stringify(leases)).to.have.length(1);
    const [lease] = leases;
    expect(lease.owner, 'the lease should be free').to.equal(null);
    expect(lease.lastEvent, 'the lease should keep a watermark').to.be.an('object');
    const { bus } = instanceNamed(this, origin).context;
    const [event] = await bus.collection()
      .find({ kind: 'event', origin: bus.origin, event: eventName })
      .sort({ ts: -1 })
      .limit(1)
      .toArray();
    expect(event, `a "${eventName}" bus event of instance "${origin}"`).to.not.equal(undefined);
    expect(lease.lastEvent.origin).to.equal(bus.origin);
    expect(String(lease.lastEvent.id)).to.equal(String(event._id));
  }
);

Then('when instance {string} exited, no account lease was held', async function (name) {
  const leases = await snapshotOf(this, name).leases;
  expect(leases.filter((lease) => lease.owner !== null), JSON.stringify(leases)).to.deep.equal([]);
});

Then('when instance {string} exited, it had {int} sockets connected', function (name, count) {
  expect(snapshotOf(this, name).connectionCount).to.equal(count);
});

// --- In process: the lease hand-back of step 6 ----------------------------------------------------------

Given('instance {string} has handed its account leases back', async function (name) {
  await instanceNamed(this, name).context.accountLeases.idle();
});

// The next release that stores a watermark (a finished write handing its lease back) is written
// `ms` late. Shared by every instance (one collection), so only for scenarios where one instance
// writes. Woken and restored by the After hook.
Given('the next account lease hand-back takes {int} ms', function (ms) {
  const world = this;
  const { collection } = AccountLease;
  const real = collection.updateOne;
  let delayed = false;
  collection.updateOne = function updateOne(filter, update, ...rest) {
    const set = Array.isArray(update) && update[0] && update[0].$set;
    if (!delayed && set && set.owner === null && set.lastEvent) {
      delayed = true;
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        world.leaseReleaseWakers = [...(world.leaseReleaseWakers || []), () => { clearTimeout(timer); resolve(); }];
      }).then(() => real.call(this, filter, update, ...rest));
    }
    return real.call(this, filter, update, ...rest);
  };
  world.restoreLeaseUpdateOne = () => { collection.updateOne = real; };
});

// --- In process: a WebSocket client that never answers the close (step 5) -------------------------------

/**
 * Reads the server's WebSocket frames (unmasked) from `buffer`; returns their opcodes and the
 * bytes left over (an incomplete frame).
 * @param {Buffer} buffer
 * @returns {{ opcodes: number[], rest: Buffer }}
 */
function readFrames(buffer) {
  const opcodes = [];
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) break;
    const opcode = buffer[offset] & 0x0f;
    let length = buffer[offset + 1] & 0x7f;
    let header = 2;
    if (length === 126) {
      if (buffer.length - offset < 4) break;
      length = buffer.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (buffer.length - offset < 10) break;
      length = Number(buffer.readBigUInt64BE(offset + 2));
      header = 10;
    }
    if (buffer.length - offset < header + length) break;
    opcodes.push(opcode);
    offset += header + length;
  }
  return { opcodes, rest: buffer.subarray(offset) };
}

// A raw TCP client that completes Socket.io's WebSocket upgrade (engine.io level, no token needed:
// the token is checked at the Socket.io CONNECT packet, which it never sends) and then never writes
// again: it does not answer the server's close frame, like a phone that went silent. ws would wait
// 30 s for its answer.
Given('a WebSocket client that never answers the close frame is connected to instance {string}', async function (name) {
  const port = portOf(this, name);
  const client = { opcodes: [], closedAt: null, socket: null };
  await new Promise((resolve, reject) => {
    const socket = net.connect(port, LOOPBACK);
    client.socket = socket;
    let head = Buffer.alloc(0);
    let upgraded = false;
    let frames = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      if (!upgraded) {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end === -1) return;
        const status = head.subarray(0, head.indexOf('\r\n')).toString();
        if (!/^HTTP\/1\.1 101 /.test(status)) {
          reject(new Error(`The WebSocket upgrade was refused: ${status}`));
          return;
        }
        upgraded = true;
        chunk = head.subarray(end + 4);
        resolve();
      }
      frames = Buffer.concat([frames, chunk]);
      const { opcodes, rest } = readFrames(frames);
      client.opcodes.push(...opcodes);
      frames = rest;
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      client.closedAt = Date.now();
      if (!upgraded) reject(new Error('The connection closed before the WebSocket upgrade'));
    });
    socket.on('connect', () => {
      socket.write([
        'GET /socket.io/?EIO=4&transport=websocket HTTP/1.1',
        `Host: ${LOOPBACK}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'));
    });
  });
  // Engine.io's open packet arrives first (a text frame).
  expect(await waitFor(() => client.opcodes.includes(1), 2000), 'the engine.io open packet should arrive').to.equal(true);
  this.silentClient = client;
  this.silentSockets = [...(this.silentSockets || []), client.socket];
});

Then(
  'the silent WebSocket client should have got a close frame and still be connected {int} ms after the signal',
  async function (ms) {
    const record = shutdownOf(this, 'A');
    const client = this.silentClient;
    await sleep(Math.max(0, record.firstSignalAt + ms - Date.now()));
    expect(client.opcodes, 'the server should have sent a close frame (opcode 8)').to.include(8);
    expect(client.closedAt, 'the connection should still be open').to.equal(null);
  }
);

Then(
  'the silent WebSocket client should be disconnected between {int} and {int} ms after the signal',
  async function (from, to) {
    const record = shutdownOf(this, 'A');
    const client = this.silentClient;
    const closed = await waitFor(() => client.closedAt !== null, Math.max(0, record.firstSignalAt + to - Date.now()));
    expect(closed, `the connection should be closed within ${to} ms of the signal`).to.equal(true);
    expect(client.closedAt - record.firstSignalAt).to.be.at.least(from - CLOCK_SLACK_MS);
  }
);

// --- In process: keep-alive connections (AC-3) ---------------------------------------------------------

/**
 * One HTTP request over a keep-alive agent of its own; resolves with the response and its socket.
 * @returns {Promise<{ status: number, headers: object, body: string, socket: import('net').Socket }>}
 */
function keepAliveRequest(world, name, method, urlPath, { body, token } = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  world.keepAliveAgents = [...(world.keepAliveAgents || []), agent];
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: LOOPBACK,
      port: portOf(world, name),
      method,
      path: urlPath,
      agent,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text, socket: req.socket }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** @param {import('net').Socket} socket @returns {{ closed: boolean }} updated when it closes */
function watchClose(socket) {
  const state = { closed: socket.destroyed };
  socket.once('close', () => { state.closed = true; });
  return state;
}

Given('an idle keep-alive connection to instance {string} has served GET {string}', async function (name, urlPath) {
  const { status, socket } = await keepAliveRequest(this, name, 'GET', urlPath);
  expect(status).to.equal(200);
  this.idleConnection = watchClose(socket);
  expect(this.idleConnection.closed, 'the keep-alive connection should stay open').to.equal(false);
});

When(
  'I start updating my profile on instance {string} over a keep-alive connection, with techs {string}, latitude {string} and longitude {string}',
  function (name, techs, latitude, longitude) {
    const sent = keepAliveRequest(this, name, 'PUT', '/devs/me', {
      body: { techs, latitude, longitude },
      token: this.sessionToken,
    }).then((answer) => ({ ...answer, closeState: watchClose(answer.socket), body: JSON.parse(answer.body) }));
    inBackground(this, 'myUpdate', sent);
  }
);

Then('the idle keep-alive connection should still be open after {int} ms', async function (ms) {
  await sleep(ms);
  expect(this.idleConnection.closed).to.equal(false);
});

Then('the idle keep-alive connection should be closed within {int} ms', async function (ms) {
  expect(await waitFor(() => this.idleConnection.closed, ms), 'the idle connection should be closed').to.equal(true);
});

Then(
  'that answer should carry "Connection: close" and its connection should be closed within {int} ms',
  async function (ms) {
    const { response } = await this.myUpdate.outcome;
    expect(response.headers.connection).to.equal('close');
    expect(await waitFor(() => response.closeState.closed, ms), 'the connection should be closed').to.equal(true);
  }
);

// --- In process: a socket behind a load balancer (AC-7) --------------------------------------------------

Given(
  'a TCP load balancer sends each new connection to instance {string}, or to instance {string} when {string} refuses it',
  async function (first, second, again) {
    expect(again).to.equal(first);
    this.balancer = await startTcpBalancer([portOf(this, first), portOf(this, second)]);
  }
);

Given(
  'a client {string} with default reconnection is connected through the load balancer over WebSocket at latitude {string}, longitude {string} watching techs {string}',
  async function (alias, latitude, longitude, techs) {
    // The mobile client's shape (dev/mobile/src/services/socket.js): WebSocket only, token in the
    // handshake auth, socket.io-client's default reconnection.
    const socket = io(this.balancer.url, {
      transports: ['websocket'],
      forceNew: true,
      auth: { token: testSessionToken(SOCKET_VIEWER) },
      query: { latitude, longitude, techs },
    });
    const record = { connects: 0, disconnects: [] };
    socket.on('connect', () => { record.connects += 1; });
    socket.on('disconnect', (reason) => { record.disconnects.push({ reason, at: Date.now() }); });
    this.receivedEvents[alias] = [];
    socket.onAny((event, payload) => this.receivedEvents[alias].push({ event, payload }));
    this.sockets.push(socket); // closed (and reconnection stopped) by hooks.js
    this.socketsByAlias = { ...(this.socketsByAlias || {}), [alias]: socket };
    this.reconnectingClients = { ...(this.reconnectingClients || {}), [alias]: record };
    expect(await waitFor(() => record.connects === 1, 3000), `client "${alias}" should be connected`).to.equal(true);
  }
);

Then(
  'client {string} should have been disconnected with reason {string} within {int} ms',
  async function (alias, reason, ms) {
    const record = this.reconnectingClients[alias];
    expect(await waitFor(() => record.disconnects.length > 0, ms), 'a disconnect').to.equal(true);
    expect(record.disconnects.map((entry) => entry.reason)).to.deep.equal([reason]);
  }
);

Then('client {string} should have reconnected by itself within {int} ms', async function (alias, ms) {
  const record = this.reconnectingClients[alias];
  expect(await waitFor(() => record.connects === 2, ms), `client "${alias}" should have reconnected`).to.equal(true);
  expect(this.socketsByAlias[alias].connected).to.equal(true);
});

// --- Child processes (@backend-process) ---------------------------------------------------------------

/** @param {object} world @returns {object} the scenario's (last) backend process */
function processOf(world) {
  expect(world.backendProcesses, 'no backend process was started').to.have.length.greaterThan(0);
  return world.backendProcesses[world.backendProcesses.length - 1];
}

/** @param {object} world @returns {number} ms since the process started, now */
function processNow(world) {
  return Date.now() - processOf(world).startedAt;
}

/**
 * @param {object} world
 * @param {Record<string, string>} env - SHUTDOWN_* settings
 */
async function startWithProbe(world, env) {
  await startBackendProcess(world, { mongoUri: world.mongoUri, jwtSecret: TEST_JWT_SECRET, env, preloads: [PROBE] });
}

When('the backend process is started with the default shutdown settings', async function () {
  await startWithProbe(this, {});
});

When(
  'the backend process is started with SHUTDOWN_DRAIN_DELAY_MS {string}, SHUTDOWN_REQUEST_WAIT_MS {string} and SHUTDOWN_TIMEOUT_MS {string}',
  async function (drain, wait, timeout) {
    await startWithProbe(this, {
      SHUTDOWN_DRAIN_DELAY_MS: drain,
      SHUTDOWN_REQUEST_WAIT_MS: wait,
      SHUTDOWN_TIMEOUT_MS: timeout,
    });
  }
);

/** A client of the test's own on the scenario's MongoDB (closed by startup-retry.steps.js's After). */
async function processDb(world) {
  if (!world.shutdownDb) {
    const client = new MongoClient(`mongodb://${LOOPBACK}:${world.mongoPort}/?serverSelectionTimeoutMS=2000`);
    world.mongoClients.push(client);
    await client.connect();
    world.shutdownDb = { client, db: client.db(new URL(world.mongoUri).pathname.slice(1)) };
  }
  return world.shutdownDb;
}

/** @returns {Promise<number>} connections the mongod has from a mongoose client (the backend's) */
async function mongooseConnections(world) {
  const { client } = await processDb(world);
  const ops = await client.db('admin')
    .aggregate([{ $currentOp: { allUsers: true, idleConnections: true } }])
    .toArray();
  return ops.filter((op) => /mongoose/i.test(String(op.clientMetadata && op.clientMetadata.driver && op.clientMetadata.driver.name))).length;
}

Given('a developer is stored in the backend process\'s database, and its bus documents are counted', async function () {
  const { db } = await processDb(this);
  await db.collection('devs').insertOne({
    github_id: 810438,
    github_username: 'gaearon',
    name: 'Dan Abramov',
    techs: ['ReactJS'],
    location: { type: 'Point', coordinates: [-46.633, -23.551] },
  });
  this.storedDevs = await db.collection('devs').find({}).toArray();
  this.busDocuments = await db.collection('dev_events').find({}).toArray();
});

Then('MongoDB should see a connection from the backend process', async function () {
  expect(await mongooseConnections(this), 'connections from the backend\'s mongoose').to.be.above(0);
});

Then('MongoDB should see no connection from the backend process within {int} seconds', async function (seconds) {
  const deadline = Date.now() + seconds * 1000;
  let count = await mongooseConnections(this);
  while (count > 0 && Date.now() < deadline) {
    await sleep(100);
    count = await mongooseConnections(this);
  }
  expect(count, 'connections from the backend\'s mongoose').to.equal(0);
});

Then(
  'no account lease should be held in the backend process\'s database, and the developer and the bus documents should be untouched',
  async function () {
    const { db } = await processDb(this);
    expect(await db.collection('account_leases').countDocuments({ owner: { $ne: null } })).to.equal(0);
    expect(await db.collection('devs').find({}).toArray()).to.deep.equal(this.storedDevs);
    expect(await db.collection('dev_events').find({}).toArray()).to.deep.equal(this.busDocuments);
  }
);

Then(
  'GET {string} on the backend process should answer {int} within {int} ms of the signal',
  async function (urlPath, status, ms) {
    const handle = processOf(this);
    let last = null;
    const ok = await (async () => {
      for (;;) {
        try {
          const res = await fetch(`http://${LOOPBACK}:${handle.port}${urlPath}`, { signal: AbortSignal.timeout(2000) });
          last = res.status;
          if (res.status === status) return true;
        } catch (err) {
          last = err.cause ? err.cause.code : err.name;
        }
        if (processNow(this) - this.signalSentAt > ms) return false;
        await sleep(20);
      }
    })();
    expect(ok, `last answer: ${last}`).to.equal(true);
    expect(processNow(this) - this.signalSentAt, 'ms after the signal').to.be.at.most(ms + 100);
  }
);

Then(
  'the backend process\'s port should keep accepting connections until {int} ms after the signal, then refuse them',
  { timeout: 20000 },
  async function (ms) {
    const handle = processOf(this);
    let lastOpen = null;
    let firstRefused = null;
    while (firstRefused === null && processNow(this) - this.signalSentAt < ms + 4000) {
      const before = processNow(this);
      const outcome = await tcpProbe(handle.port);
      if (outcome === 'open') lastOpen = before - this.signalSentAt;
      else if (outcome === 'refused') firstRefused = processNow(this) - this.signalSentAt;
      else throw new Error(`unexpected probe outcome ${outcome}`);
      await sleep(50);
    }
    expect(firstRefused, `the port never refused (last open at ${lastOpen} ms)`).to.not.equal(null);
    expect(firstRefused, 'ms after the signal when the port first refused').to.be.at.least(ms);
    expect(lastOpen, 'ms after the signal when the port last accepted').to.be.at.least(ms - 500);
  }
);

Then('the backend process\'s port should refuse connections within {int} ms of the signal', async function (ms) {
  const handle = processOf(this);
  for (;;) {
    if (await tcpProbe(handle.port) === 'refused') break;
    expect(processNow(this) - this.signalSentAt, 'the port still accepts').to.be.at.most(ms);
    await sleep(20);
  }
  expect(processNow(this) - this.signalSentAt).to.be.at.most(ms + 50);
});

Then(
  'the backend process should exit with code {int} within {int} ms of the signal',
  { timeout: 30000 },
  async function (code, ms) {
    const handle = processOf(this);
    const left = Math.max(0, this.signalSentAt + ms - processNow(this));
    const exit = await Promise.race([handle.closed, sleep(left + 1000).then(() => null)]);
    expect(exit, `the backend did not exit. Output:\n${handle.text()}`).to.not.equal(null);
    expect(exit.signal, `Output:\n${handle.text()}`).to.equal(null);
    expect(exit.code, `Output:\n${handle.text()}`).to.equal(code);
    expect(exit.at - this.signalSentAt, `ms from the signal to the exit. Output:\n${handle.text()}`).to.be.at.most(ms);
  }
);

/** The quoted strings of a step argument like `"a", "b", "c"`. */
function quoted(list) {
  return [...list.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
}

Then(/^the backend process should have logged, in this order: (.*)$/, function (list) {
  const handle = processOf(this);
  const wanted = quoted(list);
  const texts = handle.lines.map((line) => line.text);
  const positions = wanted.map((text) => texts.indexOf(text));
  expect(positions.every((at) => at >= 0), `missing lines. Output:\n${handle.text()}`).to.equal(true);
  expect([...positions].sort((a, b) => a - b), `out of order. Output:\n${handle.text()}`).to.deep.equal(positions);
});

Then('the backend process should have logged exactly these lines on stderr:', function (table) {
  const handle = processOf(this);
  const stderr = handle.lines.filter((line) => line.stream === 'stderr').map((line) => line.text);
  expect(stderr).to.deep.equal(table.raw().map(([text]) => text.trim()));
});

Then('the backend process should have logged the warning {string}', function (text) {
  const handle = processOf(this);
  const found = handle.lines.filter((line) => line.stream === 'stderr' && line.text === text);
  expect(found, `Output:\n${handle.text()}`).to.have.length(1);
});

// SIGSTOP: the connections stay open and nothing answers (a hung or unreachable MongoDB). The
// server's stop() is wrapped to resume it first, so startup-retry.steps.js's After can stop it.
Given('the backend\'s MongoDB is paused', function () {
  const { mongod } = this;
  const child = mongod.instanceInfo && mongod.instanceInfo.instance.mongodProcess;
  expect(child, 'the scenario\'s MongoDB should be running').to.not.equal(undefined);
  child.kill('SIGSTOP');
  const realStop = mongod.stop.bind(mongod);
  mongod.stop = (...args) => {
    child.kill('SIGCONT');
    return realStop(...args);
  };
});

Given('a signed-in PUT {string} is sent to the backend process without waiting for its answer', function (urlPath) {
  const handle = processOf(this);
  // Settles when the process ends (or answers); never awaited, never an unhandled rejection.
  fetch(`http://${LOOPBACK}:${handle.port}${urlPath}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${testSessionToken('shutdown')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ techs: 'ReactJS', latitude: '-23.5512', longitude: '-46.6331' }),
  }).catch(() => {});
});
