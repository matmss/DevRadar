const { When, Then } = require('@cucumber/cucumber');
const { expect } = require('chai');
const request = require('supertest');
const io = require('socket.io-client');
const { withSession } = require('../support/session');

When('I request the list of all developers from origin {string}', async function (origin) {
  this.response = await withSession(request(this.app).get('/devs'), this).set('Origin', origin);
});

When('a browser at origin {string} sends a preflight for {string} {string}', async function (origin, method, path) {
  this.response = await request(this.app)
    .options(path)
    .set('Origin', origin)
    .set('Access-Control-Request-Method', method)
    .set('Access-Control-Request-Headers', 'content-type');
});

Then('the response should allow origin {string}', function (origin) {
  expect(this.response.headers['access-control-allow-origin']).to.equal(origin);
});

Then('the response should not allow any origin', function () {
  expect(this.response.headers).to.not.have.property('access-control-allow-origin');
});

// Sends the session token of a previous "I am signed in as" step in the handshake `auth`
// payload, so only the origin decides the outcome.
When('a signed-in browser client at origin {string} connects via WebSocket watching techs {string}', async function (origin, techs) {
  if (!this.server.listening) await new Promise((resolve) => this.server.listen(0, resolve));
  const { port } = this.server.address();

  const socket = io(`http://127.0.0.1:${port}`, {
    auth: { token: this.sessionToken },
    query: { latitude: '-23.5505', longitude: '-46.6333', techs },
    transports: ['websocket'],
    extraHeaders: { Origin: origin },
    forceNew: true,
    reconnection: false,
  });
  this.sockets.push(socket);

  this.handshakeResult = await new Promise((resolve) => {
    socket.on('connect', () => resolve('accepted'));
    socket.on('connect_error', () => resolve('refused'));
    setTimeout(() => resolve('timeout'), 2000);
  });
});

/**
 * Connects to the scenario's server with the session token of "I am signed in as" and resolves
 * 'accepted', 'refused' or 'timeout'.
 * @param {object} world
 * @param {object} options - socket.io-client options (transports, extraHeaders)
 * @returns {Promise<string>}
 */
async function handshakeWith(world, options) {
  if (!world.server.listening) await new Promise((resolve) => world.server.listen(0, '127.0.0.1', resolve));
  const { port } = world.server.address();
  const socket = io(`http://127.0.0.1:${port}`, {
    auth: { token: world.sessionToken },
    query: { latitude: '-23.5505', longitude: '-46.6333', techs: 'ReactJS' },
    forceNew: true,
    reconnection: false,
    ...options,
  });
  world.sockets.push(socket);
  return new Promise((resolve) => {
    socket.on('connect', () => resolve('accepted'));
    socket.on('connect_error', () => resolve('refused'));
    setTimeout(() => resolve('timeout'), 2000);
  });
}

When('a signed-in browser client at origin {string} connects via polling watching techs {string}', async function (origin, techs) {
  this.handshakeResult = await handshakeWith(this, {
    transports: ['polling'],
    extraHeaders: { Origin: origin },
    query: { latitude: '-23.5505', longitude: '-46.6333', techs },
  });
});

When("a signed-in client connects via WebSocket with the backend's own origin on another port", async function () {
  if (!this.server.listening) await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  const { port } = this.server.address();
  this.handshakeResult = await handshakeWith(this, {
    transports: ['websocket'],
    extraHeaders: { Origin: `http://127.0.0.1:${port === 65535 ? port - 1 : port + 1}` },
  });
});

When(
  'a signed-in client connects via WebSocket with origin {string} and X-Forwarded-Host {string}',
  async function (origin, forwardedHost) {
    this.handshakeResult = await handshakeWith(this, {
      transports: ['websocket'],
      extraHeaders: { Origin: origin, 'X-Forwarded-Host': forwardedHost },
    });
  }
);

Then('that WebSocket connection should be refused', function () {
  expect(this.handshakeResult).to.equal('refused');
});

Then('that WebSocket connection should be accepted', function () {
  expect(this.handshakeResult).to.equal('accepted');
});
