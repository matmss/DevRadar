// QA review of the startup MongoDB retry (spec dev/docs/10-startup-mongo-retry-spec.md, F-5):
// real errors the driver raises at the first connection that the helper misclassifies.
//
// QA-F5-1  A DNS server that does not answer. The SRV lookup of a mongodb+srv:// URI (the shape of
//          .env.example) goes through c-ares, whose timeout code is `ETIMEOUT` (dns.TIMEOUT), not
//          the socket code `ETIMEDOUT`. The driver retries it once, then throws Node's error as is
//          (connection_string.js retryDNSTimeoutFor). Decided (spec section 8, question 2): DNS
//          errors are retried. Today: fatal, exit 1 after about 50 s.
// QA-F5-2  A MongoDB that goes away while the first connection is being set up. The driver's
//          `MongoPoolClearedError` is a MongoNetworkError subclass (cause: the monitor's
//          MongoNetworkError) with its own `name`, so the name-based rule 1 calls it fatal.
//          Today: exit 1 (reproduced end to end in features/startup-retry-review.feature).
const dgram = require('dgram');
const { Resolver } = require('dns').promises;
const { MongoNetworkError } = require('../../../dev/backend/node_modules/mongodb');
const { PoolClearedError } = require('../../../dev/backend/node_modules/mongodb/lib/cmap/errors');
const {
  connectWithRetry,
  isTransientConnectError,
} = require('../../../dev/backend/src/utils/connectWithRetry');

/** A UDP "DNS server" on 127.0.0.1 that never answers. */
function silentDnsServer() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    socket.on('message', () => {});
    socket.bind(0, '127.0.0.1', () => resolve(socket));
  });
}

/** Node's own error for an SRV query whose DNS server times out (what the driver rethrows). */
async function realSrvTimeoutError() {
  const server = await silentDnsServer();
  try {
    const resolver = new Resolver({ timeout: 100, tries: 1 });
    resolver.setServers([`127.0.0.1:${server.address().port}`]);
    await resolver.resolve('_mongodb._tcp.cluster0.example.test', 'SRV');
    throw new Error('the silent DNS server answered');
  } catch (err) {
    return err;
  } finally {
    server.close();
  }
}

function quietLog() {
  const lines = [];
  return {
    lines,
    log: {
      log: (...args) => lines.push(['log', args.join(' ')]),
      warn: (...args) => lines.push(['warn', args.join(' ')]),
      error: (...args) => lines.push(['error', args.join(' ')]),
    },
  };
}

async function retriesOnce(err) {
  const { lines, log } = quietLog();
  let calls = 0;
  const connect = async () => {
    calls += 1;
    if (calls === 1) throw err;
    return {};
  };
  const outcome = await connectWithRetry({ uri: 'mongodb+srv://cluster0.example.test/db', connect, log, sleep: async () => {} })
    .then((result) => result, (rejected) => ({ rejected: rejected && rejected.name }));
  return { outcome, lines, calls };
}

describe('QA-F5-1: a DNS timeout of the mongodb+srv:// lookup is retried (DNS errors are transient)', () => {
  it('the real Node error is ETIMEOUT from querySrv', async () => {
    const err = await realSrvTimeoutError();
    expect(err.code).toBe('ETIMEOUT');
    expect(err.syscall).toBe('querySrv');
  });

  it('is classified transient', async () => {
    const err = await realSrvTimeoutError();
    expect(isTransientConnectError(err)).toBe(true);
  });

  it('gets a retry line and a second attempt, not the fatal line', async () => {
    const err = await realSrvTimeoutError();
    const { outcome, lines, calls } = await retriesOnce(err);
    expect(lines.map(([level]) => level)).toEqual(['warn', 'log']);
    expect(lines[0][1]).toMatch(/^MongoDB connection attempt 1 failed \(Error, code ETIMEOUT\); retrying in /);
    expect(calls).toBe(2);
    expect(outcome).toEqual({ attempts: 2 });
  });
});

describe('QA-F5-2: a pool cleared during the first connection (MongoDB went away) is retried', () => {
  // As the driver builds it when the monitor's heartbeat fails while the connect-time checkout's
  // handshake is in flight (cmap/connection_pool.js, "The pool might have closed since we started
  // trying to create a connection").
  const poolCleared = () => new PoolClearedError({
    address: '127.0.0.1:27017',
    serverError: new MongoNetworkError('connection <monitor> to 127.0.0.1:27017 closed'),
  });

  it('is a MongoNetworkError (the driver says so) with its own name', () => {
    const err = poolCleared();
    expect(err).toBeInstanceOf(MongoNetworkError);
    expect(err.name).toBe('MongoPoolClearedError');
  });

  it('is classified transient', () => {
    expect(isTransientConnectError(poolCleared())).toBe(true);
  });

  it('gets a retry line and a second attempt, not the fatal line', async () => {
    const { outcome, lines, calls } = await retriesOnce(poolCleared());
    expect(lines.map(([level]) => level)).toEqual(['warn', 'log']);
    expect(lines[0][1]).toMatch(/^MongoDB connection attempt 1 failed \(MongoPoolClearedError\); retrying in /);
    expect(calls).toBe(2);
    expect(outcome).toEqual({ attempts: 2 });
  });
});
