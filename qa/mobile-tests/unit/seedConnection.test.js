/**
 * @jest-environment node
 */
// QA, spec 17 (d) AC-9 (R10): e2e/support/seed.js opens a new TCP connection for every request.
//
// After a long Detox scenario the next harness call failed with `read ECONNRESET`: Node's global
// agent keeps sockets alive (Node 19+), and seed.js reused one that the harness backend (Node's
// default keepAliveTimeout, 5 s) had already closed. Waiting longer than keepAliveTimeout is no
// proof (an idle client normally sees the close and opens a new socket, spec 17 section 6), so this
// test asks the direct question instead: a stub server that keeps every connection alive, two
// seed.js calls one after the other, two different TCP connections. With main's seed.js (no agent
// of its own) both calls share one kept-alive socket and the test fails.
//
// Runs the real seed.js, in Jest's Node environment, so axios (dev/mobile's copy, pinned by
// unit/jest.config.js; the same 1.x line as qa's) picks its Node `http` adapter, as in a Detox run.
// The test checks that adapter is the one in use: with the fetch adapter, undici's own pool would
// ignore seed.js's agent and the result would say nothing about the Detox run.
const { execFileSync } = require('child_process');
const http = require('http');

const SEED = '../e2e/support/seed';

/** A stub harness backend on 127.0.0.1 that keeps every connection alive (BUG-013: loopback only). */
async function startKeepAliveStub() {
  const connections = [];
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        connection: connections.indexOf(req.socket),
        connectionHeader: req.headers.connection,
        body,
      });
      const json = req.url === '/__test__/session' ? { token: 'stub-token', github_id: 4242 } : {};
      const text = JSON.stringify(json);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
      res.end(text);
    });
  });
  // Far longer than the test: the server never closes an idle connection by itself.
  server.keepAliveTimeout = 60000;
  server.headersTimeout = 61000;
  server.on('connection', (socket) => connections.push(socket));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
  return { port: server.address().port, connections, requests, close };
}

describe('e2e/support/seed.js connections (spec 17 AC-9)', () => {
  let stub;
  let seed;
  const savedPort = process.env.E2E_BACKEND_PORT;

  beforeEach(async () => {
    stub = await startKeepAliveStub();
    // e2e-config.js reads the port when it is loaded: a fresh module registry per test.
    process.env.E2E_BACKEND_PORT = String(stub.port);
    jest.resetModules();
    seed = require(SEED);
  });

  afterEach(async () => {
    if (savedPort === undefined) delete process.env.E2E_BACKEND_PORT;
    else process.env.E2E_BACKEND_PORT = savedPort;
    await stub.close();
  });

  it('axios runs on its Node http adapter here, as in a Detox run (the precondition of the test)', () => {
    const axios = require('axios');
    const adapter = axios.getAdapter(axios.defaults.adapter);
    expect(adapter.adapterName || adapter.name).toBe('http');
    expect(adapter).toBe(axios.getAdapter('http'));
  });

  it('two seed.js calls one after the other use two different TCP connections', async () => {
    await seed.resetBackend();
    const token = await seed.sessionTokenFor('qa-dc-user');
    expect(token).toBe('stub-token');

    expect(stub.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'POST /__test__/reset',
      'POST /__test__/session',
    ]);
    const [first, second] = stub.requests;
    expect({ first: first.connection, second: second.connection, connections: stub.connections.length })
      .toEqual({ first: 0, second: 1, connections: 2 });
  });

  // The functions that make two requests in one call (session, then the write) share the client too.
  it('a two-request seed.js call (seedDeveloper) uses a new connection for each request', async () => {
    await seed.seedDeveloper({ login: 'qa-dc-seeded', techs: ['ReactJS'] });

    expect(stub.requests.map(({ url }) => url)).toEqual(['/__test__/session', '/__test__/seed-dev']);
    expect(JSON.parse(stub.requests[1].body)).toMatchObject({ github_username: 'qa-dc-seeded', github_id: 4242 });
    expect(stub.requests.map(({ connection }) => connection)).toEqual([0, 1]);
    // Each request asks the server to close its connection, so no socket is left for reuse.
    expect(stub.requests.map(({ connectionHeader }) => connectionHeader)).toEqual(['close', 'close']);
  });
});

// QA-DC-1 (the cause of (d), spec 17 says "likely, not proven"): the reset needs no idle wait, only
// a Detox step that blocks the event loop while the server's keep-alive time runs out. app.js's
// adb/simctl helpers are execFileSync, and launchSignedIn() runs setDeviceLocation() (up to seven
// synchronous adb calls on Android) right before seed.sessionTokenFor(). The client cannot see the
// server's close during the block, the agent hands out the idle socket at once, and the request
// gets `read ECONNRESET`. Node's server defaults (keepAliveTimeout 5000 + keepAliveTimeoutBuffer
// 1000 ms; the harness backend sets neither), the loop blocked 7 s; same process, as Jest runs
// Detox's single worker in band with its globalSetup's backend (a separate server process fails
// the same way, QA scratch probe). With main's seed.js this fails with ECONNRESET every time
// (3/3 runs); with a new connection per request it passes.
describe('e2e/support/seed.js after a blocked event loop (spec 17 AC-10, QA-DC-1)', () => {
  const savedPort = process.env.E2E_BACKEND_PORT;
  let server;

  afterEach(async () => {
    if (savedPort === undefined) delete process.env.E2E_BACKEND_PORT;
    else process.env.E2E_BACKEND_PORT = savedPort;
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  /** Blocks the event loop with a synchronous child process, as app.js's adb()/simctl() do. */
  const blockEventLoop = (ms) => execFileSync(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`]);

  it('a call made right after a synchronous step longer than the server keep-alive does not fail with ECONNRESET', async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const text = JSON.stringify(req.url === '/__test__/session' ? { token: 'stub-token', github_id: 1 } : {});
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
        res.end(text);
      });
    });
    // Node's defaults, as the harness backend: shorter keep-alive times did not reproduce the reset.
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.E2E_BACKEND_PORT = String(server.address().port);
    jest.resetModules();
    const seed = require(SEED);

    await seed.resetBackend();
    // The step goes on from an I/O callback (as after a Detox websocket answer), then blocks.
    await new Promise((resolve) => require('fs').readFile(__filename, resolve));
    blockEventLoop(7000);
    let outcome;
    try {
      outcome = await seed.sessionTokenFor('qa-dc-user');
    } catch (err) {
      outcome = `${err.code}: ${err.message}`;
    }
    expect(outcome).toBe('stub-token');
  }, 30000);
});
