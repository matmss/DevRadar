// QA re-check of multi-instance PR6 after the review fixes (dev/backend/src/shutdown.js, QA-S-3 fix).
//
// QA-S-5. shutdown.js tracks every API request from startup (index.js installs it before listening),
// not only during a shutdown. Since the QA-S-3 fix, a request leaves the `responses` map only when
// its response closes AFTER the handler ended it (`writableEnded`). A client that hangs up first
// closes the response while the handler still runs; when the handler then ends it, nothing removes
// the entry: only requestsInFlight() purges, and that runs in step 4 and status() alone. So in
// normal operation every request whose client hung up keeps its ServerResponse (with its request:
// headers, Authorization token, parsed body; and its socket) in memory until the process exits.
const http = require('http');
const net = require('net');
const v8 = require('v8');
const vm = require('vm');
const { createShutdown } = require('../../../dev/backend/src/shutdown');

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function collect() {
  for (let i = 0; i < 6; i += 1) {
    gc();
    await sleep(20);
  }
}

describe('QA-S-5: requests whose client hung up are not kept once their handler answered', () => {
  let server;
  let shutdown;
  const refs = [];

  beforeAll(async () => {
    // A handler that answers 150 ms later, as one waiting on MongoDB would.
    server = http.createServer((req, res) => {
      refs.push({ url: req.url, ref: new WeakRef(res) });
      setTimeout(() => {
        res.setHeader('Content-Type', 'application/json');
        res.end('{"ok":true}');
      }, req.url.startsWith('/hung-up') ? 150 : 0);
    });
    const context = {
      realtime: { ownsRequest: () => false, close: async () => {} },
      writesByAccount: { size: () => 0 },
      beginShutdown() {},
      bus: { idle: async () => {} },
      accountLeases: { idle: async () => {} },
      close: async () => {},
    };
    // As index.js does: installed at startup, no signal yet.
    shutdown = createShutdown({
      server,
      context,
      mongoose: { connection: { close: async () => {} } },
      exit: () => {},
      log: { info() {}, warn() {} },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    shutdown.dispose();
    await new Promise((resolve) => server.close(resolve));
  });

  test('neither answered nor hung-up requests stay reachable after their handler ended', async () => {
    const { port } = server.address();
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => {
        http.get({ host: '127.0.0.1', port, path: `/answered-${i}`, agent: false }, (res) => {
          res.resume();
          res.on('end', resolve);
        });
      });
    }
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.write(`GET /hung-up-${i} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret-${i}\r\n\r\n`);
          setTimeout(() => { socket.destroy(); resolve(); }, 20); // the client gives up
        });
      });
    }
    await sleep(400); // every handler has ended its response by now
    await collect();
    const alive = (prefix) => refs.filter(({ url, ref }) => url.startsWith(prefix) && ref.deref() !== undefined).length;
    // Deliberately no shutdown.status() here: it purges the map and would hide the leak.
    expect({ answered: alive('/answered'), hungUp: alive('/hung-up') }).toEqual({ answered: 0, hungUp: 0 });
  });
});
