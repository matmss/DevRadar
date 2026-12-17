// Steps of graceful-shutdown-review.feature: QA's review of multi-instance PR6 (graceful shutdown,
// spec dev/docs/09-graceful-shutdown-spec.md; dev/backend/src/shutdown.js). Reuses the in-process
// shutdown steps of graceful-shutdown.steps.js ("instance X shuts down gracefully", "receives
// SIGTERM", "should exit with code", its After that disposes the shutdowns), the held-write steps of
// account-lease.steps.js and the child-process steps of startup-retry.steps.js. Every connection
// dials 127.0.0.1 (BUG-013).
const { After, Given, When, Then } = require('@cucumber/cucumber');
const http = require('http');
const net = require('net');
const { expect } = require('chai');
const Dev = require('../../../../dev/backend/src/models/Dev');
const { instanceNamed } = require('../support/instances');
const { LOOPBACK } = require('../support/loopback');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > deadline) return false;
    await sleep(10);
  }
}

/** @param {object} world @param {string} name @returns {number} the instance's port */
function portOf(world, name) {
  return Number(new URL(instanceNamed(world, name).url).port);
}

/** The stored dev of the signed-in "gaearon" fixture (one per scenario here), or null. */
async function myStoredDev() {
  const devs = await Dev.collection.find({}).toArray();
  return devs.find((dev) => String(dev.github_username).toLowerCase() === 'gaearon') || null;
}

After({ tags: '@graceful-shutdown-review' }, function () {
  if (this.restoreLoginLookup) this.restoreLoginLookup();
  this.restoreLoginLookup = null;
  if (this.releaseLoginLookup) this.releaseLoginLookup();
  this.releaseLoginLookup = null;
  for (const socket of this.reviewSockets || []) socket.destroy();
  this.reviewSockets = [];
});

// --- QA-S-1: pipelined requests -------------------------------------------------------------------

/** Parses every complete HTTP/1.1 answer (Content-Length bodies only) in `text`. */
function parseAnswers(text) {
  const answers = [];
  let rest = text;
  for (;;) {
    const end = rest.indexOf('\r\n\r\n');
    if (end < 0) break;
    const head = rest.slice(0, end).split('\r\n');
    const status = Number(head[0].split(' ')[1]);
    const headers = {};
    for (const line of head.slice(1)) {
      const at = line.indexOf(':');
      headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
    }
    const length = Number(headers['content-length'] || 0);
    if (rest.length < end + 4 + length) break;
    answers.push({ status, headers, body: rest.slice(end + 4, end + 4 + length) });
    rest = rest.slice(end + 4 + length);
  }
  return answers;
}

// Two writes of the same account: whichever reaches the database first is held there ("the next
// profile write is held at the database"), the other queues behind it in writesByAccount, so both
// are performed once released, whatever order their handlers ran in.
When(
  'I pipeline two PUT {string} with techs {string} then {string} on one connection to instance {string}',
  async function (putPath, firstTechs, secondTechs, name) {
    const auth = `Authorization: Bearer ${this.sessionToken}\r\n`;
    const putWith = (techs) => {
      const body = JSON.stringify({ techs, latitude: '-23.5512', longitude: '-46.6331' });
      return `PUT ${putPath} HTTP/1.1\r\nHost: ${LOOPBACK}\r\n${auth}`
        + `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    };
    const first = putWith(firstTechs);
    const second = putWith(secondTechs);
    const socket = net.connect({ host: LOOPBACK, port: portOf(this, name) });
    this.reviewSockets = [...(this.reviewSockets || []), socket];
    const pipelined = { text: '', closed: false };
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => { pipelined.text += chunk; });
    socket.on('close', () => { pipelined.closed = true; });
    socket.on('error', () => {});
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    // Both requests in one write: the second is on the wire before the first is answered.
    socket.write(first + second);
    this.pipelined = pipelined;
  }
);

Then(
  'the pipelined connection should get {int} answers, with status {int} then {int}, within {int} ms',
  async function (count, first, second, ms) {
    const { pipelined } = this;
    await waitFor(() => parseAnswers(pipelined.text).length >= count || pipelined.closed, ms);
    // Let a last chunk arrive after the close.
    await sleep(50);
    const answers = parseAnswers(pipelined.text);
    const stored = await myStoredDev();
    const context = `answers: ${JSON.stringify(answers.map(({ status, headers, body }) => ({ status, connection: headers.connection, body })))}; `
      + `connection closed: ${pipelined.closed}; stored techs: ${JSON.stringify(stored && stored.techs)}`;
    expect(answers.map(({ status }) => status), context).to.deep.equal([first, second]);
  }
);

// --- QA-S-3: a client that hangs up before its write reached the account queue ---------------------

// Holds the next login lookup of a profile write (services/devOwnership.js findDevByLogin, the read
// inLoginOrder makes BEFORE it queues the write in writesByAccount) until "the held login lookup is
// released". An own property over the shared collection's method, removed by its first match.
Given('the next login lookup of a profile write is held', function () {
  const { collection } = Dev;
  const own = Object.prototype.hasOwnProperty.call(collection, 'findOne');
  const original = collection.findOne;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  this.releaseLoginLookup = release;
  const restore = () => {
    if (own) collection.findOne = original;
    else delete collection.findOne;
  };
  this.restoreLoginLookup = restore;
  this.loginLookupReached = new Promise((reached) => {
    collection.findOne = function heldLookup(filter, ...rest) {
      const keys = filter && typeof filter === 'object' ? Object.keys(filter) : [];
      if (keys.length !== 1 || keys[0] !== 'github_username') return original.call(this, filter, ...rest);
      restore();
      reached();
      return gate.then(() => original.call(this, filter, ...rest));
    };
  });
});

When(
  'I start updating my profile on instance {string} with techs {string} and hang up once the login lookup is reached',
  async function (name, techs) {
    const payload = JSON.stringify({ techs, latitude: '-23.5512', longitude: '-46.6331' });
    // The server side of this request's connection, to see the hang-up arrive there.
    const { server } = instanceNamed(this, name);
    let serverSocket = null;
    const capture = (incoming) => {
      if (incoming.method === 'PUT' && incoming.url === '/devs/me' && !serverSocket) serverSocket = incoming.socket;
    };
    server.prependListener('request', capture);
    const req = http.request({
      host: LOOPBACK,
      port: portOf(this, name),
      method: 'PUT',
      path: '/devs/me',
      agent: false,
      headers: {
        Authorization: `Bearer ${this.sessionToken}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    });
    req.on('error', () => {});
    req.on('response', (res) => res.resume());
    req.end(payload);
    const reached = await Promise.race([this.loginLookupReached.then(() => true), sleep(3000).then(() => false)]);
    expect(reached, 'the update should have reached its login lookup').to.equal(true);
    // The client gives up (a timeout, a lost network): the server sees the connection close while
    // the handler is still running.
    req.destroy();
    server.removeListener('request', capture);
    const seen = await waitFor(() => Boolean(serverSocket) && serverSocket.destroyed, 2000);
    expect(seen, 'the hang-up should have reached the server').to.equal(true);
    await sleep(20); // the response's 'close' follows the socket's
  }
);

When('the held login lookup is released', function () {
  this.releaseLoginLookup();
});

Then('my stored profile should have techs {string} within {int} ms', async function (techs, ms) {
  const wanted = techs.split(',').map((tech) => tech.trim());
  let stored = null;
  await waitFor(async () => {
    stored = await myStoredDev();
    return Boolean(stored) && JSON.stringify(stored.techs) === JSON.stringify(wanted);
  }, ms);
  expect(stored && stored.techs, 'my stored techs').to.deep.equal(wanted);
});
