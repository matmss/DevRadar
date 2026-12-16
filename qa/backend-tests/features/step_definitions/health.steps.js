// Steps for health.feature: GET /healthz and GET /readyz (multi-instance PR5,
// dev/docs/08-health-endpoint-spec.md, dev/backend/src/services/health.js).
//
// Instances: "A" is the scenario's own (hooks.js), more come from support/testApp.js
// startTestInstance (multi-instance.steps.js "backend instances ... share the database"). "with a
// MongoDB check I control" builds them with createServer's `health` seam: a connection whose
// readyState the steps set and a ping the steps steer (while "answering" it is the real admin ping
// on the suite's shared connection), so no scenario stops the shared MongoMemoryServer. "checks a
// MongoDB server of its own" starts a separate MongoMemoryServer and points only the readiness
// check at it, through the same seam, so the default admin ping meets a real mongod that stops or
// is paused. Every request dials 127.0.0.1 (BUG-013).
const { Given, When, Then, After } = require('@cucumber/cucumber');
const { expect } = require('chai');
const os = require('os');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const { createApp } = require('../../../../dev/backend/src/app');
const { createTestApp, startTestInstance } = require('../support/testApp');
const { instanceNamed, listenOnLoopback } = require('../support/instances');

// A single probe never takes longer than the 1 s ping timeout plus scheduling; 1500 ms allows a
// loaded machine and still tells "bounded" from "hangs" (the driver waits 30 s and more).
const CALL_BOUND_MS = 1500;
// A probe that does not answer at all fails the step instead of hanging the run.
const CALL_DEADLINE_MS = 10000;
const POLL_MS = 100;
const LONG_STEP = { timeout: 60000 };

// What a failing ping rejects with: a driver-like message carrying a URI with credentials and a
// host, which must never reach a response or a log line.
const FAKE_URI = 'mongodb://devradar:hunter2@db-7.internal.example:27017/devradar';
const FAKE_FAILURE = `connect ECONNREFUSED ${FAKE_URI}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {object} world @returns {Record<string, object>} */
function instances(world) {
  if (!world.instancesByName) world.instancesByName = {};
  return world.instancesByName;
}

// --- Controlled MongoDB checks ----------------------------------------------------------------

/**
 * The `health` option of createServer for an instance whose MongoDB check the steps steer, plus
 * its control: `mode` "answering" (the real admin ping, after `delayMs`), "failing" (rejects with
 * FAKE_FAILURE) or "hanging" (pending until "answers again"); `readyState` of its connection;
 * `pings` sent so far.
 */
function controlledCheck() {
  const control = { mode: 'answering', delayMs: 0, readyState: 1, pings: 0, held: [] };
  const connection = {
    get readyState() { return control.readyState; },
    get db() { return mongoose.connection.db; },
  };
  const ping = () => {
    control.pings += 1;
    if (control.mode === 'failing') return Promise.reject(new Error(FAKE_FAILURE));
    if (control.mode === 'hanging') return new Promise((resolve) => { control.held.push(resolve); });
    const real = () => mongoose.connection.db.admin().ping();
    return control.delayMs > 0 ? sleep(control.delayMs).then(real) : real();
  };
  return { control, options: { connection, ping } };
}

/** @param {object} world @param {string} name */
function checkOf(world, name) {
  const control = world.checks && world.checks[name];
  if (!control) throw new Error(`Instance "${name}" has no MongoDB check under the scenario's control`);
  return control;
}

After(function () {
  // Hanging pings answer, so no promise of this scenario stays pending.
  for (const control of Object.values(this.checks || {})) control.held.splice(0).forEach((resolve) => resolve());
  this.checks = {};
});

Given(
  'backend instances {string} and {string} share the database, each with a MongoDB check I control',
  async function (first, second) {
    // The scenario's own instance is rebuilt with the seam (nothing listened on the old one yet).
    await this.context.close();
    const a = controlledCheck();
    const built = createTestApp({ health: a.options });
    this.app = built.app;
    this.server = built.server;
    this.context = built.context;
    const url = await listenOnLoopback(this.server);
    await this.context.bus.ready();
    const b = controlledCheck();
    const other = await startTestInstance(this, { health: b.options });
    this.checks = { [first]: a.control, [second]: b.control };
    this.instancesByName = {
      [first]: { context: this.context, url, server: this.server },
      [second]: { context: other.context, url: other.url, server: other.server },
    };
  }
);

Given('the MongoDB check of instance {string} fails', function (name) {
  checkOf(this, name).mode = 'failing';
});

Given('the MongoDB check of instance {string} hangs', function (name) {
  checkOf(this, name).mode = 'hanging';
});

Given('the MongoDB check of instance {string} takes {int} ms', function (name, ms) {
  const control = checkOf(this, name);
  control.mode = 'answering';
  control.delayMs = ms;
});

Given('the MongoDB connection of instance {string} is not open', function (name) {
  checkOf(this, name).readyState = 0; // mongoose: disconnected
});

When('the MongoDB check of instance {string} answers again', function (name) {
  const control = checkOf(this, name);
  control.mode = 'answering';
  control.delayMs = 0;
  control.readyState = 1;
  control.held.splice(0).forEach((resolve) => resolve());
});

Then(/^the MongoDB check of instance "([^"]*)" should have pinged (\d+) times?$/, function (name, count) {
  expect(checkOf(this, name).pings, `pings sent by instance "${name}"`).to.equal(Number(count));
});

// --- A MongoDB server of its own --------------------------------------------------------------

After({ timeout: 30000 }, async function () {
  if (!this.ownMongod) return;
  if (this.ownMongodPaused) mongodProcess(this).kill('SIGCONT');
  this.ownMongodPaused = false;
  if (this.ownConnection) await this.ownConnection.close(true).catch(() => {});
  await this.ownMongod.stop({ doCleanup: true, force: true }).catch(() => {});
  this.ownConnection = null;
  this.ownMongod = null;
});

/** @param {object} world @returns {import('child_process').ChildProcess} */
function mongodProcess(world) {
  const child = world.ownMongod.instanceInfo && world.ownMongod.instanceInfo.instance.mongodProcess;
  if (!child) throw new Error('The scenario\'s own MongoDB server is not running');
  return child;
}

Given('backend instance {string} checks a MongoDB server of its own', LONG_STEP, async function (name) {
  this.ownMongod = await MongoMemoryServer.create();
  this.ownConnection = await mongoose.createConnection(this.ownMongod.getUri()).asPromise();
  const instance = await startTestInstance(this, { health: { connection: this.ownConnection } });
  instances(this)[name] = { context: instance.context, url: instance.url, server: instance.server };
});

When('that MongoDB server stops', LONG_STEP, async function () {
  await this.ownMongod.stop({ doCleanup: false, force: false });
});

When('that MongoDB server starts again', LONG_STEP, async function () {
  await this.ownMongod.start(true); // same port and data directory
});

When('that MongoDB server is paused', function () {
  mongodProcess(this).kill('SIGSTOP'); // the connection stays open; nothing answers
  this.ownMongodPaused = true;
});

When('that MongoDB server resumes', function () {
  mongodProcess(this).kill('SIGCONT');
  this.ownMongodPaused = false;
});

// --- Instances --------------------------------------------------------------------------------

When('the scenario\'s instance starts listening as {string}', async function (name) {
  const url = await listenOnLoopback(this.server);
  await this.context.bus.ready();
  instances(this)[name] = { context: this.context, url, server: this.server };
});

When(/^instance "([^"]*)" begins draining(?: again)?$/, function (name) {
  instanceNamed(this, name).context.beginDraining();
});

When('the push bus of instance {string} stops', async function (name) {
  await instanceNamed(this, name).context.bus.stop();
});

Then('instance {string} should have no open bus cursor within {int} seconds', async function (name, seconds) {
  const { bus } = instanceNamed(this, name).context;
  const deadline = Date.now() + seconds * 1000;
  while (bus.status().tailing && Date.now() < deadline) await sleep(25);
  expect(bus.status().tailing, `instance "${name}" has a bus cursor open`).to.equal(false);
  expect(bus.status().state, `bus state of instance "${name}"`).to.equal('tailing');
});

// Contexts of apps built with createApp() alone (never listening), closed after the scenario.
After(async function () {
  for (const context of this.unlistenedContexts || []) await context.close();
  this.unlistenedContexts = [];
});

// --- Requests ---------------------------------------------------------------------------------

/**
 * @param {import('supertest').SuperTest<import('supertest').Test> | object} target - a URL or an app
 * @param {string} method
 * @param {string} path
 * @returns {Promise<{ response: import('supertest').Response, ms: number }>}
 */
async function call(target, method, path) {
  const started = performance.now();
  const response = await request(target)[method.toLowerCase()](path).timeout({ deadline: CALL_DEADLINE_MS });
  return { response, ms: performance.now() - started };
}

/** @param {object} world @param {{ response: object, ms: number }} result */
function keep(world, { response, ms }) {
  world.response = response;
  world.responseMs = ms;
}

When(/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) "([^"]*)" is called on instance "([^"]*)"$/, async function (method, path, name) {
  keep(this, await call(instanceNamed(this, name).url, method, path));
});

When('GET {string} is called on instance {string} with If-None-Match {string}', async function (path, name, tag) {
  const started = performance.now();
  const response = await request(instanceNamed(this, name).url).get(path).set('If-None-Match', tag)
    .timeout({ deadline: CALL_DEADLINE_MS });
  keep(this, { response, ms: performance.now() - started });
});

When(/^(GET|HEAD) "([^"]*)" is called on an app built with createApp only$/, async function (method, path) {
  const app = createApp();
  this.unlistenedContexts = [...(this.unlistenedContexts || []), app.locals.context];
  keep(this, await call(app, method, path));
});

When(/^(GET|HEAD) "([^"]*)" is called on the scenario's instance before it listens$/, async function (method, path) {
  expect(this.server.listening, 'the scenario\'s instance is not listening yet').to.equal(false);
  // supertest serves the app on a server of its own; the instance's server never emits `listening`.
  keep(this, await call(this.app, method, path));
});

When('{int} concurrent GET {string} calls are made on instance {string}', async function (count, path, name) {
  const { url } = instanceNamed(this, name);
  const results = await Promise.all(Array.from({ length: count }, () => call(url, 'GET', path)));
  this.responses = results.map(({ response }) => response);
});

Then('every one of them should answer {int}', function (status) {
  expect(this.responses.map((response) => response.status)).to.deep.equal(this.responses.map(() => status));
});

/**
 * Probes `path` on `name` until it answers `status` or `seconds` pass. Every answer must be 200 or
 * 503 (never 500) and come within CALL_BOUND_MS (never hangs).
 */
Then(
  'GET {string} on instance {string} should answer {int} within {int} seconds',
  LONG_STEP,
  async function (path, name, status, seconds) {
    const { url } = instanceNamed(this, name);
    const deadline = performance.now() + seconds * 1000;
    const seen = [];
    for (;;) {
      const result = await call(url, 'GET', path);
      seen.push(`${result.response.status} in ${Math.round(result.ms)} ms`);
      expect([200, 503], `readiness answers so far: ${seen.join(', ')}`).to.include(result.response.status);
      expect(result.ms, `a single call (answers so far: ${seen.join(', ')})`).to.be.at.most(CALL_BOUND_MS);
      if (result.response.status === status) {
        keep(this, result);
        return;
      }
      if (performance.now() > deadline) {
        throw new Error(`GET ${path} on instance "${name}" did not answer ${status} within ${seconds} s: ${seen.join(', ')}`);
      }
      await sleep(POLL_MS);
    }
  }
);

Then(
  'GET {string} on instance {string} should answer {int} on every call for {int} ms',
  LONG_STEP,
  async function (path, name, status, duration) {
    const { url } = instanceNamed(this, name);
    const until = performance.now() + duration;
    let calls = 0;
    do {
      const result = await call(url, 'GET', path);
      calls += 1;
      expect(result.response.status, `call ${calls} of GET ${path} on instance "${name}"`).to.equal(status);
      expect(result.ms, `call ${calls} took`).to.be.at.most(CALL_BOUND_MS);
      keep(this, result);
      await sleep(POLL_MS);
    } while (performance.now() < until);
  }
);

Then('without a token, these calls on instance {string} should answer:', async function (name, table) {
  const { url } = instanceNamed(this, name);
  for (const { method, path, status } of table.hashes()) {
    const { response } = await call(url, method, path);
    expect(response.status, `${method} ${path} without a token`).to.equal(Number(status));
  }
});

// --- Responses --------------------------------------------------------------------------------

Then('the response should be {int} with body {string}', function (status, body) {
  expect(this.response.status, 'status').to.equal(status);
  expect(this.response.headers['content-type'], 'content type').to.match(/^application\/json/);
  expect(this.response.text, 'body').to.equal(body);
});

Then('the response should be {int} with no body', function (status) {
  expect(this.response.status, 'status').to.equal(status);
  expect(this.response.text || '', 'body').to.equal('');
});

Then('the response header {string} should be {string}', function (name, value) {
  expect(this.response.headers[name.toLowerCase()], `${name} header`).to.equal(value);
});

Then('the response should have no {string} header', function (name) {
  expect(this.response.headers[name.toLowerCase()], `${name} header`).to.equal(undefined);
});

Then('the call should have taken at most {int} ms', function (ms) {
  expect(this.responseMs).to.be.at.most(ms);
});

When('I keep the response as {string}', function (label) {
  this.keptResponses = { ...(this.keptResponses || {}), [label]: this.response };
});

/** @param {string} labels - comma-separated @returns {string[]} */
const labelList = (labels) => labels.split(',').map((label) => label.trim()).filter(Boolean);

Then(
  'the responses kept as {string} should all be 503 with the same bytes, exactly {string}',
  function (labels, body) {
    const kept = labelList(labels).map((label) => {
      const response = this.keptResponses && this.keptResponses[label];
      expect(response, `a response kept as "${label}"`).to.not.equal(undefined);
      return [label, response];
    });
    for (const [label, response] of kept) {
      expect(response.status, `"${label}" status`).to.equal(503);
      expect(Buffer.from(response.text).equals(Buffer.from(body)), `"${label}" body ${response.text}`).to.equal(true);
    }
  }
);

/**
 * What a public probe must never reveal (spec rule 5, AC-7), found in a response's body or headers.
 * @param {object} world
 * @param {import('supertest').Response} response
 * @returns {string[]}
 */
function deploymentLeaks(world, response) {
  const headers = Object.entries(response.headers).map(([key, value]) => `${key}: ${value}`).join('\n');
  const text = `${response.text || ''}\n${headers}`;
  const lower = text.toLowerCase();
  const leaks = [];
  if (/\d+\.\d+\.\d+/.test(text) || /version/i.test(text) || text.includes(process.version)) leaks.push('a version string');
  if (/uptime/i.test(text)) leaks.push('uptime');
  const host = os.hostname().toLowerCase();
  const shortHost = host.split('.')[0];
  if (host && lower.includes(host)) leaks.push('the host name');
  if (shortHost.length >= 4 && lower.includes(shortHost)) leaks.push('the short host name');
  if (/[0-9a-f]{24}/i.test(text)) leaks.push('a 24-hex id');
  if (/mongo/i.test(text)) leaks.push('mongo');
  if (text.includes('dev_events')) leaks.push('dev_events');
  if (text.includes('account_leases')) leaks.push('account_leases');
  for (const { context } of Object.values(world.instancesByName || {})) {
    if (text.includes(context.bus.origin)) leaks.push('an instance origin id');
  }
  return leaks;
}

Then('no kept response should reveal anything about the deployment', function () {
  const kept = Object.entries(this.keptResponses || {});
  expect(kept.length, 'responses kept').to.be.greaterThan(0);
  for (const [label, response] of kept) {
    expect(deploymentLeaks(this, response), `response "${label}": ${response.status} ${response.text}`).to.deep.equal([]);
  }
});

// --- Logs -------------------------------------------------------------------------------------
// Recorded by claim-guard.steps.js ("the server's log lines are being recorded": this.logLines).

Then('the readiness lines logged should be exactly:', async function (table) {
  await sleep(50);
  expect(this.logLines, 'a previous step should record the log').to.be.an('array');
  const lines = this.logLines.filter(({ text }) => text.startsWith('Readiness:'));
  expect(lines.map(({ level, text }) => ({ level, text }))).to.deep.equal(table.hashes());
});

Then('no recorded log line should contain a connection string, an id or an error message', function () {
  expect(this.logLines, 'a previous step should record the log').to.be.an('array');
  const forbidden = [
    'mongodb://', 'hunter2', 'db-7.internal', 'ECONNREFUSED', FAKE_FAILURE,
    `${mongoose.connection.host}:${mongoose.connection.port}`,
  ];
  for (const { text } of this.logLines) {
    for (const value of forbidden) expect(text.includes(value), `log line ${JSON.stringify(text)} contains ${value}`).to.equal(false);
    expect(text, 'a 24-hex id in a log line').to.not.match(/[0-9a-f]{24}/i);
  }
});
