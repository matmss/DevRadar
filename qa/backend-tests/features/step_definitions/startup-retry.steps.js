// Steps of startup-retry.feature (spec dev/docs/10-startup-mongo-retry-spec.md): the real backend
// as a child process (support/backend-process.js) against a MongoMemoryServer of its own, started
// late, stopped, restarted or with access control, per scenario. graceful-shutdown.feature's
// child-process scenarios (@backend-process, multi-instance PR6) reuse these steps and hooks.
const { Before, After, Given, When, Then } = require('@cucumber/cucumber');
const net = require('net');
const { expect } = require('chai');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient } = require('../../../../dev/backend/node_modules/mongodb');
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const {
  LOOPBACK,
  freePort,
  tcpProbe,
  startBackendProcess,
  runRetryProbe,
  stopBackendProcesses,
  DNS_PRELOAD,
} = require('../support/backend-process');
const { startFakeDns } = require('../support/fake-dns');
const { startFakeMongod, helloDoc } = require('../support/fake-mongod');
const { TEST_JWT_SECRET } = require('../support/auth-config');
const { testSessionToken } = require('../support/session');

const DB_NAME = 'devradar_retry';
// The driver's own URI option: a failed attempt takes 2 s instead of the default 30 s.
const SELECTION = 'serverSelectionTimeoutMS=2000';
const RETRY_LINE = /^MongoDB connection attempt \d+ failed /;
const CONNECTED_LINE = /^MongoDB connected after (\d+) attempts$/;
const LISTENING_LINE = /^Server listening on port \d+$/;
const STACK_FRAME = /^\s+at /m;
// Long enough for the attempts these scenarios wait for (2 s each plus backoff), on a loaded machine.
const WAIT_MS = 25000;
const STEP_TIMEOUT = { timeout: WAIT_MS + 5000 };

Before({ tags: '@startup-retry or @backend-process' }, function () {
  this.backendProcesses = [];
  this.backendTempDirs = [];
  this.scenarioMongods = [];
  this.mongoClients = [];
  this.portBlockers = [];
  this.fakeDnsServers = [];
});

After({ tags: '@startup-retry or @backend-process', timeout: 30000 }, async function () {
  await stopBackendProcesses(this);
  for (const client of this.mongoClients) await client.close(true).catch(() => {});
  for (const mongod of this.scenarioMongods) {
    await mongod.stop({ doCleanup: true, force: true }).catch(() => {});
  }
  for (const blocker of this.portBlockers) await new Promise((resolve) => { blocker.close(() => resolve()); });
  for (const fake of this.fakeDnsServers) await fake.close();
});

/** @param {object} world @returns {object} the scenario's (only) backend process */
function backend(world) {
  expect(world.backendProcesses, 'no backend process was started').to.have.length.greaterThan(0);
  return world.backendProcesses[world.backendProcesses.length - 1];
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * Starts this scenario's MongoDB on world.mongoPort.
 * @param {object} world
 * @param {{ user?: string, password?: string }} [auth]
 */
async function startScenarioMongod(world, auth) {
  const mongod = await MongoMemoryServer.create({
    instance: { port: world.mongoPort, ip: LOOPBACK },
    ...(auth ? { auth: { enable: true, customRootName: auth.user, customRootPwd: auth.password } } : {}),
  });
  world.scenarioMongods.push(mongod);
  world.mongod = mongod;
  const { port } = new URL(mongod.getUri());
  expect(Number(port), 'MongoMemoryServer did not take the chosen port').to.equal(world.mongoPort);
}

async function choosePort(world) {
  world.mongoPort = await freePort();
  world.mongoUri = `mongodb://${LOOPBACK}:${world.mongoPort}/${DB_NAME}?${SELECTION}`;
}

/** @param {number} port @param {string} path @param {string} [token] */
function call(port, path, token) {
  return fetch(`http://${LOOPBACK}:${port}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(15000),
  });
}

/** @param {Response} res @returns {Promise<object | null>} */
async function jsonBody(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return null; }
}

/** Polls `check` until it returns a truthy value or `timeoutMs` passes. */
async function eventually(check, timeoutMs, describe) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await check();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`${describe} not seen within ${timeoutMs} ms (last: ${last && last.message ? last.message : JSON.stringify(last)})`);
    await sleep(250);
  }
}

/** A MongoDB client of the test's own on the scenario's MongoDB, closed by the After hook. */
async function scenarioDb(world) {
  const client = new MongoClient(`mongodb://${LOOPBACK}:${world.mongoPort}/?${SELECTION}`);
  world.mongoClients.push(client);
  await client.connect();
  return client.db(DB_NAME);
}

/** The quoted strings of a step argument like `"a", "b" or "c"`. */
function quoted(list) {
  return [...list.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
}

// --- MongoDB ------------------------------------------------------------------------------------

Given('MongoDB is not running yet on the port the backend will use', async function () {
  await choosePort(this);
});

Given('MongoDB is running on the port the backend will use', { timeout: 60000 }, async function () {
  await choosePort(this);
  await startScenarioMongod(this);
});

Given(
  'MongoDB with access control is running on the port the backend will use, with user {string} and password {string}',
  { timeout: 60000 },
  async function (user, password) {
    await choosePort(this);
    await startScenarioMongod(this, { user, password });
  }
);

Given(
  'MongoDB with access control was set up on the port the backend will use, with user {string} and password {string}, and is stopped',
  { timeout: 60000 },
  async function (user, password) {
    await choosePort(this);
    // Set up first (the root user is created now, through the localhost exception), then stopped
    // with its data kept: restarting it later needs no user creation, so the backend can never
    // reach it in the window before its user exists.
    await startScenarioMongod(this, { user, password });
    await this.mongod.stop({ doCleanup: false, force: false });
    expect(await tcpProbe(this.mongoPort)).to.equal('refused');
  }
);

Given('a MongoDB on the port the backend will use that answers the handshake as MongoDB 4.2', async function () {
  // Wire version 8 is MongoDB 4.2; driver 7 needs 9 (4.4) at least. The fake mongod
  // (support/fake-mongod.js, QA's) answers every handshake so; closed by startup-retry-review.steps.js.
  const fake = await startFakeMongod(() => ({ doc: helloDoc({ maxWireVersion: 8 }) }));
  this.fakeMongods = [...(this.fakeMongods || []), fake];
  this.mongoPort = fake.port;
  this.mongoUri = `mongodb://${LOOPBACK}:${fake.port}/${DB_NAME}?${SELECTION}`;
});

Given('a DNS server that refuses every query', async function () {
  this.fakeDns = await startFakeDns('refused');
  this.fakeDnsServers.push(this.fakeDns);
});

Given('another process listens on 127.0.0.1 on a port', async function () {
  const blocker = net.createServer();
  this.blockedPort = await freePort();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(this.blockedPort, LOOPBACK, resolve);
  });
  this.portBlockers.push(blocker);
});

Then('the DNS server should have been asked at least {int} times', function (count) {
  expect(this.fakeDns.queries()).to.be.at.least(count);
});

When('MongoDB starts on that port', { timeout: 60000 }, async function () {
  await startScenarioMongod(this);
});

When('that MongoDB starts again', { timeout: 60000 }, async function () {
  await this.mongod.start(true);
});

When('MongoDB stops', { timeout: 30000 }, async function () {
  await this.mongod.stop({ doCleanup: false, force: false });
});

// --- The backend process ------------------------------------------------------------------------

When('the backend process is started', async function () {
  await startBackendProcess(this, { mongoUri: this.mongoUri, jwtSecret: TEST_JWT_SECRET });
});

When('the backend process is started with MONGO_URI {string}', async function (mongoUri) {
  await startBackendProcess(this, { mongoUri, jwtSecret: TEST_JWT_SECRET });
});

When('the backend process is started with user {string} and password {string}', async function (user, password) {
  const mongoUri = `mongodb://${user}:${password}@${LOOPBACK}:${this.mongoPort}/${DB_NAME}?authSource=admin&${SELECTION}`;
  await startBackendProcess(this, { mongoUri, jwtSecret: TEST_JWT_SECRET });
});

When('the backend process is started without credentials', async function () {
  await startBackendProcess(this, { mongoUri: this.mongoUri, jwtSecret: TEST_JWT_SECRET });
});

When('the backend process is started with PORT {string}', async function (port) {
  await startBackendProcess(this, { mongoUri: this.mongoUri, jwtSecret: TEST_JWT_SECRET, port });
});

When('the backend process is started on that port', async function () {
  await startBackendProcess(this, { mongoUri: this.mongoUri, jwtSecret: TEST_JWT_SECRET, port: this.blockedPort });
});

When('the backend process is started with MONGO_URI {string} and that DNS server', async function (mongoUri) {
  await startBackendProcess(this, {
    mongoUri,
    jwtSecret: TEST_JWT_SECRET,
    env: { DEVRADAR_TEST_DNS: this.fakeDns.address },
    preloads: [DNS_PRELOAD],
  });
});

When(/^the backend has logged (\d+) failed MongoDB connection attempts?$/, STEP_TIMEOUT, async function (count) {
  await backend(this).waitForLines(RETRY_LINE, Number(count), WAIT_MS);
});

When('the backend is listening', STEP_TIMEOUT, async function () {
  await backend(this).waitForLines(LISTENING_LINE, 1, WAIT_MS);
});

When("the backend's live event bus has logged that it is re-opening", { timeout: 45000 }, async function () {
  await backend(this).waitForLines(/^Live event bus: (tailing failed|the tailing cursor ended), re-opening/, 1, 40000);
});

// Before the backend logs anything, this is the only safe moment to signal it: a fixed delay can
// end before Node has loaded the backend on a loaded machine (QA-S-4 flake).
When('the backend has installed its signal handlers', STEP_TIMEOUT, async function () {
  const handle = backend(this);
  await eventually(() => {
    if (handle.exit) throw new Error(`the backend ended (${JSON.stringify(handle.exit)}). Output:\n${handle.text()}`);
    return handle.signalHandlersInstalled();
  }, WAIT_MS, 'the backend\'s signal handlers');
});

When(/^the backend process gets (SIGTERM|SIGINT)$/, function (signal) {
  const handle = backend(this);
  expect(handle.exit, 'the backend had already ended').to.equal(null);
  this.signalSentAt = Date.now() - handle.startedAt;
  handle.child.kill(signal);
});

Then('the backend process should still be running', function () {
  const handle = backend(this);
  expect(handle.exit, `the backend ended. Output:\n${handle.text()}`).to.equal(null);
});

Then(/^the backend process should end by (SIGTERM|SIGINT) within (\d+) seconds?$/, async function (signal, seconds) {
  const handle = backend(this);
  const limitMs = Number(seconds) * 1000;
  const exit = await Promise.race([handle.closed, sleep(limitMs + 1000).then(() => null)]);
  expect(exit, 'the backend did not end').to.not.equal(null);
  expect(exit.signal).to.equal(signal);
  expect(exit.at - this.signalSentAt).to.be.at.most(limitMs);
});

// "Fast" is measured from the process's first output line (Node and the backend's modules take a
// while to load on a busy machine); the bound from the start only tells it from the old 30 s.
Then(
  /^the backend process should exit with code (\d+) within (\d+) seconds of starting and within (\d+) seconds? of its first line$/,
  { timeout: 25000 },
  async function (code, seconds, afterFirstLine) {
    const handle = backend(this);
    const limitMs = Number(seconds) * 1000;
    const exit = await Promise.race([handle.closed, sleep(limitMs + 5000).then(() => null)]);
    expect(exit, `the backend did not exit. Output:\n${handle.text()}`).to.not.equal(null);
    expect(exit.code, `Output:\n${handle.text()}`).to.equal(Number(code));
    expect(exit.at, 'exit took too long after the start').to.be.at.most(limitMs);
    expect(handle.lines.length, 'the backend printed nothing').to.be.above(0);
    expect(exit.at - handle.lines[0].at, 'exit took too long after the first line').to.be.at.most(Number(afterFirstLine) * 1000);
  }
);

// --- Its log ------------------------------------------------------------------------------------

Then(
  /^the backend should log "MongoDB connected after <n> attempts" once, with n above (\d+)$/,
  STEP_TIMEOUT,
  async function (floor) {
    const handle = backend(this);
    const [line] = await handle.waitForLines(CONNECTED_LINE, 1, WAIT_MS);
    expect(Number(CONNECTED_LINE.exec(line.text)[1])).to.be.above(Number(floor));
    expect(line.stream).to.equal('stdout');
    // Its number is the attempt that connected: one more than the retry lines before it.
    expect(handle.matching(RETRY_LINE)).to.have.length(Number(CONNECTED_LINE.exec(line.text)[1]) - 1);
    expect(handle.matching(CONNECTED_LINE)).to.have.length(1);
  }
);

Then('the backend should then log "Server listening on port <its port>" once', STEP_TIMEOUT, async function () {
  const handle = backend(this);
  await handle.waitForLines(LISTENING_LINE, 1, WAIT_MS);
  await sleep(500); // a second listen, if any, would log right after the first
  const texts = handle.lines.map((line) => line.text);
  expect(handle.matching(LISTENING_LINE).map((line) => line.text)).to.deep.equal([`Server listening on port ${handle.port}`]);
  const connectedAt = texts.findIndex((text) => CONNECTED_LINE.test(text));
  const listeningAt = texts.findIndex((text) => LISTENING_LINE.test(text));
  expect(connectedAt, 'no "connected after" line').to.be.at.least(0);
  expect(listeningAt, 'listening was logged before MongoDB was connected').to.be.above(connectedAt);
});

Then('the backend should not have logged {string}', function (text) {
  const handle = backend(this);
  expect(handle.lines.filter((line) => line.text.includes(text)), `Output:\n${handle.text()}`).to.deep.equal([]);
});

Then('the backend should have logged {string} once', function (text) {
  const handle = backend(this);
  expect(handle.lines.filter((line) => line.text.includes(text)), `Output:\n${handle.text()}`).to.have.length(1);
});

Then(
  /^every retry line should have the form "MongoDB connection attempt <n> failed \(MongooseServerSelectionError: Unknown, MongoNetworkError code ECONNREFUSED\); retrying in <s> s"$/,
  function () {
    const retries = backend(this).matching(RETRY_LINE);
    expect(retries.length).to.be.at.least(1);
    retries.forEach((line, index) => {
      expect(line.stream).to.equal('stderr');
      expect(line.text).to.match(
        new RegExp(`^MongoDB connection attempt ${index + 1} failed \\(MongooseServerSelectionError: Unknown, MongoNetworkError code ECONNREFUSED\\); retrying in \\d+\\.\\d s$`)
      );
    });
  }
);

Then('the backend output should be exactly the line {string}', function (template) {
  const handle = backend(this);
  const text = template.replace('<its port>', String(handle.port));
  expect(handle.lines.map((line) => line.text).filter((line) => line.trim() !== '')).to.deep.equal([text]);
  expect(handle.lines.find((line) => line.text === text).stream).to.equal('stderr');
});

Then(/^the backend output should contain none of (.*)$/, function (list) {
  const handle = backend(this);
  const output = handle.text();
  const forbidden = quoted(list);
  if (list.includes('the MongoDB address')) forbidden.push(`${LOOPBACK}:${this.mongoPort}`, `:${this.mongoPort}`);
  for (const text of forbidden) {
    expect(output.includes(text), `the output contains "${text}":\n${output}`).to.equal(false);
  }
  if (list.includes('a stack frame')) expect(output).to.not.match(STACK_FRAME);
});

// --- What the backend answers -------------------------------------------------------------------

Then("the backend's port should refuse connections", async function () {
  expect(await tcpProbe(backend(this).port)).to.equal('refused');
});

Then(
  "the backend's database should get the devs indexes and the TTL indexes of auth_one_time, rate_limits and account_leases",
  { timeout: 20000 },
  async function () {
    const db = await scenarioDb(this);
    const names = async (collection) => (await db.collection(collection).indexes()).map((index) => index.name);
    await eventually(async () => {
      const devs = await names('devs');
      const ttl = await Promise.all(['auth_one_time', 'rate_limits', 'account_leases'].map(async (collection) => {
        const indexes = await db.collection(collection).indexes();
        return indexes.some((index) => index.expireAfterSeconds === 0);
      }));
      return devs.includes('github_id_unique') && devs.includes('github_username_unique_ci') && ttl.every(Boolean);
    }, 15000, 'the devs and TTL indexes');
  }
);

Then("the backend's live event bus should have inserted its start marker in dev_events", { timeout: 20000 }, async function () {
  const db = await scenarioDb(this);
  await eventually(() => db.collection('dev_events').findOne({ kind: 'marker' }), 15000, 'a bus start marker');
});

Then(
  /^a signed-in GET "([^"]*)" on the backend process should answer (\d+)(?: with code "([^"]*)")?$/,
  { timeout: 20000 },
  async function (path, status, code) {
    const res = await call(backend(this).port, path, testSessionToken('startupretry'));
    const body = await jsonBody(res);
    expect(res.status, JSON.stringify(body)).to.equal(Number(status));
    if (code) expect(body.code).to.equal(code);
  }
);

Then(
  /^GET "([^"]*)" (?:without a token )?on the backend process should answer (\d+)(?: with code "([^"]*)")?(?: within (\d+) seconds)?$/,
  { timeout: 30000 },
  async function (path, status, code, seconds) {
    const { port } = backend(this);
    const check = async () => {
      const res = await call(port, path);
      const body = await jsonBody(res);
      // Without a code (e.g. the health routes' { status: "ok" }), the status alone is checked.
      // (Cucumber passes an unmatched optional group as null.)
      const codeMatches = !code || (body && body.code === code);
      return res.status === Number(status) && codeMatches ? { status: res.status, body } : { status: res.status, body, message: `got ${res.status} ${JSON.stringify(body)}` };
    };
    if (seconds) {
      await eventually(async () => {
        const result = await check();
        return result.message ? null : result;
      }, Number(seconds) * 1000, `${status} ${code} on ${path}`);
      return;
    }
    const result = await check();
    expect(result.message, result.message).to.equal(undefined);
  }
);

// --- The retry probe (AC-10) --------------------------------------------------------------------

When(
  "the retry probe makes {int} failed attempts against a closed port, then connects to the suite's MongoDB",
  { timeout: 60000 },
  async function (failures) {
    const closedPort = await freePort();
    const closedUri = `mongodb://${LOOPBACK}:${closedPort}/devradar_probe?serverSelectionTimeoutMS=200`;
    const { host, port } = mongoose.connection;
    const reachableUri = `mongodb://${host}:${port}/devradar_probe_${process.pid}_${Date.now()}`;
    this.probe = await runRetryProbe([closedUri, reachableUri, String(failures)], 45000);
  }
);

Then('the probe should exit by itself with code 0', function () {
  const { code, signal, stdout, stderr } = this.probe;
  expect({ code, signal }, `stdout:\n${stdout}\nstderr:\n${stderr}`).to.deep.equal({ code: 0, signal: null });
});

Then('the probe should have logged {int} retry lines and {string}', function (count, connected) {
  const retries = this.probe.stderr.split('\n').filter((line) => RETRY_LINE.test(line));
  expect(retries).to.have.length(count);
  expect(this.probe.stdout.split('\n')).to.include(connected);
});

Then('the probe should have reported the Dev indexes {string} and {string}', function (first, second) {
  const line = this.probe.stdout.split('\n').find((text) => text.startsWith('Dev indexes: '));
  expect(line, this.probe.stdout).to.be.a('string');
  const names = line.slice('Dev indexes: '.length).split(',');
  expect(names).to.include.members([first, second]);
});

Then(
  'the probe output should contain no "MaxListenersExceededWarning", no "UnhandledPromiseRejection" and no other process warning',
  function () {
    const output = `${this.probe.stdout}\n${this.probe.stderr}`;
    expect(output).to.not.include('MaxListenersExceededWarning');
    expect(output).to.not.include('UnhandledPromiseRejection');
    expect(output).to.not.match(/\(node:\d+\)/);
    const unexpected = this.probe.stderr.split('\n').filter((line) => line !== '' && !RETRY_LINE.test(line));
    expect(unexpected).to.deep.equal([]);
  }
);
