// dev/backend/src/utils/connectWithRetry.js: the first MongoDB connection at startup is retried
// on transient errors, fatal errors stop at once, and the logs carry only error class names,
// codes and the topology type (spec dev/docs/10-startup-mongo-retry-spec.md, AC-2, AC-3, AC-4,
// AC-5 fake-error case, AC-6 log text, AC-11 abort), plus config/port.js (AC-12). The whole
// process (index.js against a real mongod) is covered by features/startup-retry.feature; Jest
// cannot open a MongoDB connection with driver 7. QA's review cases (QA-F5-1, QA-F5-2):
// unit/connectWithRetryReview.test.js.
const {
  MongoServerError,
  MongoParseError,
  MongoAPIError,
  MongoMissingCredentialsError,
  MongoNetworkError,
  MongoNetworkTimeoutError,
  MongoServerSelectionError,
  MongoClient,
} = require('../../../dev/backend/node_modules/mongodb');
const { PoolClearedError } = require('../../../dev/backend/node_modules/mongodb/lib/cmap/errors');
const { ServerDescription } = require('../../../dev/backend/node_modules/mongodb/lib/sdam/server_description');
const { TopologyDescription } = require('../../../dev/backend/node_modules/mongodb/lib/sdam/topology_description');
const dns = require('dns');
const mongoose = require('../../../dev/backend/node_modules/mongoose');
const {
  connectWithRetry,
  isTransientConnectError,
  isAbortError,
  describeError,
  retryDelayMs,
  TRANSIENT_CODES,
} = require('../../../dev/backend/src/utils/connectWithRetry');
const { parsePort } = require('../../../dev/backend/src/config/port');

const URI = 'mongodb://usr-9f3:pw-7q2x@host-4k1.invalid:27017/db';
const SECRETS = ['pw-7q2x', 'usr-9f3', 'host-4k1', 'mongodb://', '27017', URI];

function recorder() {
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

function selectionError() {
  // The message names the host, as the driver's does.
  return new mongoose.Error.MongooseServerSelectionError(`connect ECONNREFUSED host-4k1.invalid:27017 (${URI})`);
}

function authError(code = 18) {
  return new MongoServerError({
    message: `Authentication failed. ${URI}`,
    code,
    codeName: code === 18 ? 'AuthenticationFailed' : 'Unauthorized',
  });
}

/** connect() that fails with the given errors in turn, then succeeds. */
function failingThen(errors) {
  const queue = [...errors];
  return jest.fn(async () => {
    if (queue.length > 0) throw queue.shift();
    return {};
  });
}

/** Lets the helper's promise chain run without moving the fake clock. */
const settle = () => jest.advanceTimersByTimeAsync(0);

afterEach(() => {
  jest.useRealTimers();
});

describe('connectWithRetry: first try (AC-2)', () => {
  it('connects once, logs nothing and leaves no timer pending', async () => {
    jest.useFakeTimers();
    const { lines, log } = recorder();
    const connect = failingThen([]);
    await expect(connectWithRetry({ uri: URI, connect, log })).resolves.toEqual({ attempts: 1 });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith(URI);
    expect(lines).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('connectWithRetry: backoff schedule (AC-3)', () => {
  it('starts at once, then waits d/2 + random*d/2 with d = 1, 2, 4, 8, 16, 30, 30, 30 s', async () => {
    jest.useFakeTimers();
    const { lines, log } = recorder();
    const failures = 8;
    const connect = failingThen(Array.from({ length: failures }, selectionError));
    const random = () => 0.5;
    const done = connectWithRetry({ uri: URI, connect, log, random });

    await settle();
    expect(connect).toHaveBeenCalledTimes(1); // the first attempt is immediate

    const ceilings = [1, 2, 4, 8, 16, 30, 30, 30];
    for (let i = 0; i < failures; i += 1) {
      const waitMs = ceilings[i] * 1000 * 0.75;
      await jest.advanceTimersByTimeAsync(waitMs - 1);
      expect(connect).toHaveBeenCalledTimes(i + 1); // not before its wait is over
      expect(jest.getTimerCount()).toBe(1); // exactly one pending retry timer, no leak
      await jest.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(i + 2);
    }

    await expect(done).resolves.toEqual({ attempts: failures + 1 });
    expect(jest.getTimerCount()).toBe(0); // no timer once connected
    expect(lines.filter(([level]) => level === 'warn')).toHaveLength(failures);
    expect(lines[lines.length - 1]).toEqual(['log', `MongoDB connected after ${failures + 1} attempts`]);
  });

  it('numbers each warn line by attempt and states the wait in seconds', async () => {
    jest.useFakeTimers();
    const { lines, log } = recorder();
    const connect = failingThen([selectionError(), selectionError(), selectionError()]);
    const done = connectWithRetry({ uri: URI, connect, log, random: () => 0 });
    await jest.advanceTimersByTimeAsync(10000);
    await done;
    expect(lines).toEqual([
      ['warn', 'MongoDB connection attempt 1 failed (MongooseServerSelectionError); retrying in 0.5 s'],
      ['warn', 'MongoDB connection attempt 2 failed (MongooseServerSelectionError); retrying in 1.0 s'],
      ['warn', 'MongoDB connection attempt 3 failed (MongooseServerSelectionError); retrying in 2.0 s'],
      ['log', 'MongoDB connected after 4 attempts'],
    ]);
  });

  it('keeps retrying past any count: there is no attempt limit', async () => {
    jest.useFakeTimers();
    const { lines, log } = recorder();
    const connect = failingThen(Array.from({ length: 60 }, selectionError));
    const done = connectWithRetry({ uri: URI, connect, log, random: () => 0 });
    await jest.advanceTimersByTimeAsync(60 * 30000);
    await expect(done).resolves.toEqual({ attempts: 61 });
    expect(lines.filter(([level]) => level === 'error')).toEqual([]);
  });

  it('computes the delay bounds: d/2 at random 0, close to d at random near 1, capped at 30 s', () => {
    const schedule = { initialMs: 1000, maxMs: 30000 };
    expect(retryDelayMs(1, () => 0, schedule)).toBe(500);
    expect(retryDelayMs(1, () => 0.999, schedule)).toBeCloseTo(999.5);
    expect(retryDelayMs(5, () => 0, schedule)).toBe(8000);
    expect(retryDelayMs(6, () => 0, schedule)).toBe(15000);
    expect(retryDelayMs(40, () => 0.999, schedule)).toBeLessThan(30000);
    expect(retryDelayMs(1000, () => 0, schedule)).toBe(15000);
  });

  it('accepts an injected sleep and backoff', async () => {
    const { log } = recorder();
    const waits = [];
    const sleep = jest.fn(async (ms) => { waits.push(ms); });
    const connect = failingThen([selectionError(), selectionError(), selectionError()]);
    await connectWithRetry({
      uri: URI, connect, log, sleep, random: () => 0, backoff: { initialMs: 10, maxMs: 20 },
    });
    expect(waits).toEqual([5, 10, 10]);
  });
});

describe('connectWithRetry: classification (AC-4)', () => {
  // Node's DNS errors as the driver rethrows them for a mongodb+srv:// URI (c-ares, node:dns):
  // `querySrv <code> _mongodb._tcp.<host>`. getaddrinfo's for a plain host, socket errors as
  // `connect <code> <host:port>`.
  const srvError = (code, syscall = 'querySrv') => Object.assign(
    new Error(`${syscall} ${code} _mongodb._tcp.host-4k1.invalid`),
    { code, errno: undefined, syscall, hostname: '_mongodb._tcp.host-4k1.invalid' }
  );
  const getaddrinfoError = (code) => Object.assign(
    new Error(`getaddrinfo ${code} host-4k1.invalid`),
    { code, syscall: 'getaddrinfo', hostname: 'host-4k1.invalid' }
  );
  const socketError = (code) => Object.assign(
    new Error(`connect ${code} 127.0.0.1:27017`),
    { code, syscall: 'connect', address: '127.0.0.1', port: 27017 }
  );
  const poolCleared = () => new PoolClearedError({
    address: 'host-4k1.invalid:27017',
    serverError: new MongoNetworkError('connection to host-4k1.invalid:27017 closed'),
  });

  const transient = [
    ['MongooseServerSelectionError', selectionError()],
    ['MongoServerSelectionError', new MongoServerSelectionError('Server selection timed out', { servers: new Map(), error: null })],
    ['MongoNetworkError', new MongoNetworkError('connection refused')],
    ['MongoNetworkTimeoutError (a subclass)', new MongoNetworkTimeoutError('timed out')],
    ['MongoPoolClearedError (a MongoNetworkError subclass, QA-F5-2)', poolCleared()],
    ['a subclass of MongoNetworkError the helper does not know by name', new (class SomeFutureNetworkError extends MongoNetworkError {
      get name() { return 'SomeFutureNetworkError'; }
    })('closed')],
    ['querySrv ETIMEOUT (DNS server not answering, QA-F5-1)', srvError('ETIMEOUT')],
    ['queryTxt ETIMEOUT', srvError('ETIMEOUT', 'queryTxt')],
    ['querySrv ENOTFOUND', srvError('ENOTFOUND')],
    ['querySrv ENODATA', srvError('ENODATA')],
    ['querySrv EREFUSED', srvError('EREFUSED')],
    ['querySrv ESERVFAIL', srvError('ESERVFAIL')],
    ['querySrv ECONNREFUSED', srvError('ECONNREFUSED')],
    ['querySrv ENOTIMP', srvError('ENOTIMP')],
    ['querySrv ECANCELLED', srvError('ECANCELLED')],
    ['getaddrinfo ENOTFOUND', getaddrinfoError('ENOTFOUND')],
    ['getaddrinfo EAI_AGAIN', getaddrinfoError('EAI_AGAIN')],
    ['getaddrinfo EAI_FAIL', getaddrinfoError('EAI_FAIL')],
    ['connect ECONNREFUSED', socketError('ECONNREFUSED')],
    ['connect ECONNRESET', socketError('ECONNRESET')],
    ['connect ETIMEDOUT', socketError('ETIMEDOUT')],
    ['connect EHOSTUNREACH', socketError('EHOSTUNREACH')],
    ['connect ENETUNREACH', socketError('ENETUNREACH')],
  ];

  // The node:dns codes that mean "no usable answer right now" (spec rule 1, QA-F5-3): retried.
  const RETRIED_DNS = ['NOTFOUND', 'NODATA', 'TIMEOUT', 'SERVFAIL', 'REFUSED', 'CONNREFUSED', 'CANCELLED',
    'BADRESP', 'EOF', 'FORMERR', 'NOTIMP'];
  // The others: the request can never work (a misformatted name, bad flags) or this process's
  // resolver is broken. A malformed URI or an unknown error: fatal (spec rule 2).
  const FATAL_DNS = ['BADNAME', 'BADFLAGS', 'BADFAMILY', 'BADHINTS', 'BADSTR', 'BADQUERY',
    'NOTINITIALIZED', 'NOMEM', 'FILE', 'DESTRUCTION', 'NONAME', 'LOADIPHLPAPI', 'ADDRGETNETWORKPARAMS'];

  it('retries exactly the node:dns codes of a lookup with no usable answer right now (spec question 2, QA-F5-3)', () => {
    for (const key of RETRIED_DNS) {
      expect(typeof dns[key]).toBe('string');
      expect([dns[key], isTransientConnectError(srvError(dns[key]))]).toEqual([dns[key], true]);
      expect(TRANSIENT_CODES.has(dns[key])).toBe(true);
    }
    for (const key of FATAL_DNS) {
      expect(typeof dns[key]).toBe('string');
      expect([dns[key], isTransientConnectError(srvError(dns[key]))]).toEqual([dns[key], false]);
    }
    // Every code node:dns exports is in one list or the other: a new one is a decision, not a default.
    const exported = Object.keys(dns).filter((key) => /^[A-Z]+$/.test(key) && typeof dns[key] === 'string');
    expect([...RETRIED_DNS, ...FATAL_DNS]).toEqual(expect.arrayContaining(exported));
  });

  let parseError;
  try {
    // A real driver parse error for a malformed URI, as `mongoose.connect('mongodb://')` gets.
    new MongoClient('mongodb://'); // eslint-disable-line no-new
  } catch (err) {
    parseError = err;
  }
  let srvParseError;
  try {
    // A malformed SRV URI stays fatal: the DNS codes above are lookup failures, not this.
    new MongoClient('mongodb+srv://host-4k1.invalid:27017/db'); // eslint-disable-line no-new
  } catch (err) {
    srvParseError = err;
  }

  const fatal = [
    ['MongoServerError code 18 (AuthenticationFailed)', authError(18), 'MongoServerError, code 18'],
    ['MongoServerError code 13 (Unauthorized)', authError(13), 'MongoServerError, code 13'],
    ['MongoParseError (real, from the driver)', parseError, 'MongoParseError'],
    ['MongoParseError', new MongoParseError(`bad option in ${URI}`), 'MongoParseError'],
    ['MongoAPIError', new MongoAPIError('Option "srvHost" must not be empty'), 'MongoAPIError'],
    ['MongoMissingCredentialsError', new MongoMissingCredentialsError('missing'), 'MongoMissingCredentialsError'],
    ['a plain MongooseError', new mongoose.Error('The `uri` parameter to `openUri()` must be a string'), 'MongooseError'],
    ['a plain Error', new Error(URI), 'Error'],
    ['an Error with a numeric code', Object.assign(new Error('x'), { code: 11600 }), 'Error, code 11600'],
    ['a non-error value', URI, 'unknown error'],
    ['null', null, 'unknown error'],
    ['an object that looks transient but is no Error', { name: 'MongoNetworkError', code: 'ECONNREFUSED' }, 'MongoNetworkError, code ECONNREFUSED'],
    ['a mongodb+srv:// URI with a port (MongoParseError, still fatal)', srvParseError, 'MongoParseError'],
  ];

  it.each(transient)('retries %s', async (_label, err) => {
    expect(isTransientConnectError(err)).toBe(true);
    const { lines, log } = recorder();
    const connect = failingThen([err]);
    const sleep = jest.fn(async () => {});
    await expect(connectWithRetry({ uri: URI, connect, log, sleep })).resolves.toEqual({ attempts: 2 });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(lines.map(([level]) => level)).toEqual(['warn', 'log']);
  });

  it.each(fatal)('does not retry %s: one call, one error line, rejects with the error', async (_label, err, described) => {
    expect(isTransientConnectError(err)).toBe(false);
    jest.useFakeTimers();
    const { lines, log } = recorder();
    const connect = jest.fn(async () => { throw err; });
    const outcome = connectWithRetry({ uri: URI, connect, log }).then(
      () => 'resolved',
      (rejected) => rejected
    );
    await settle();
    await expect(outcome).resolves.toBe(err);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(lines).toEqual([
      ['error', `MongoDB connection failed, not retrying (${described}). Check MONGO_URI and the credentials.`],
    ]);
  });
});

describe('connectWithRetry: nothing but the class name and code is logged (AC-6)', () => {
  function assertClean(lines) {
    const text = lines.map(([, line]) => line).join('\n');
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/\n\s+at /); // no stack frame
    expect(text).not.toMatch(/Authentication failed|ECONNREFUSED host|querySrv/);
  }

  it('retry and recovery lines carry no URI, credential, host or message', async () => {
    const { lines, log } = recorder();
    const errors = [
      selectionError(),
      Object.assign(new Error(`querySrv ENOTFOUND _mongodb._tcp.host-4k1.invalid ${URI}`), { code: 'ENOTFOUND' }),
      new MongoNetworkError(`connection to host-4k1.invalid:27017 closed ${URI}`),
    ];
    await connectWithRetry({ uri: URI, connect: failingThen(errors), log, sleep: async () => {} });
    expect(lines).toHaveLength(4);
    assertClean(lines);
  });

  it('the fatal line carries no URI, credential, host, message or stack', async () => {
    const { lines, log } = recorder();
    const err = authError(18);
    await expect(connectWithRetry({ uri: URI, connect: async () => { throw err; }, log })).rejects.toBe(err);
    assertClean(lines);
  });

  it('an error name or code that is not a plain identifier is never echoed', () => {
    const odd = Object.assign(new Error('x'), { name: `Error ${URI}`, code: `E ${URI}` });
    expect(describeError(odd)).toBe('unknown error');
    const oddCode = Object.assign(new Error('x'), { code: 'host-4k1.invalid:27017' });
    expect(describeError(oddCode)).toBe('Error');
    expect(describeError(Object.assign(new Error('x'), { code: 1.5 }))).toBe('Error');
    expect(describeError(undefined)).toBe('unknown error');
    // Codes are numbers or upper-case constants: a host-like value never passes.
    expect(describeError(Object.assign(new Error('x'), { code: 'host-4k1' }))).toBe('Error');
    expect(describeError(Object.assign(new Error('x'), { code: 'cluster0' }))).toBe('Error');
    expect(describeError(Object.assign(new Error('x'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })))
      .toBe('Error, code UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  });
});

describe('connectWithRetry: a server selection error names its topology, never its hosts (gap 3, AC-6)', () => {
  /** A real driver topology description, as `err.reason` of a server selection error. */
  function topology(type, servers, extra = {}) {
    const description = new TopologyDescription(
      type,
      new Map(servers.map(([address, error]) => [address, new ServerDescription(address, undefined, error ? { error } : {})]))
    );
    return Object.assign(description, extra);
  }
  function withReason(reason) {
    const err = selectionError();
    err.reason = reason;
    return err;
  }
  const refused = (address) => new MongoNetworkError(`connect ECONNREFUSED ${address}`, {
    cause: Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' }),
  });

  const cases = [
    [
      'MongoDB down: the type and the network error with its cause code',
      topology('Unknown', [['host-4k1.invalid:27017', refused('host-4k1.invalid:27017')]]),
      'MongooseServerSelectionError: Unknown, MongoNetworkError code ECONNREFUSED',
    ],
    [
      'TLS against a server without TLS: ECONNRESET',
      topology('Unknown', [['host-4k1.invalid:27017', new MongoNetworkError('closed', {
        cause: Object.assign(new Error('socket hang up host-4k1.invalid'), { code: 'ECONNRESET' }),
      })]]),
      'MongooseServerSelectionError: Unknown, MongoNetworkError code ECONNRESET',
    ],
    [
      'an untrusted certificate',
      topology('Unknown', [['host-4k1.invalid:27017', new MongoNetworkError('certificate', {
        cause: Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }),
      })]]),
      'MongooseServerSelectionError: Unknown, MongoNetworkError code UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    ],
    [
      'a replicaSet that matches no server (no error, only the type)',
      topology('ReplicaSetNoPrimary', [['host-4k1.invalid:27017', null]]),
      'MongooseServerSelectionError: ReplicaSetNoPrimary',
    ],
    [
      'a server older than MongoDB 4.4: the compatibility error, never its text (it names the host)',
      topology('Unknown', [['host-4k1.invalid:27017', null]], {
        compatibilityError: 'Server at host-4k1.invalid:27017 reports wire version 8, but this version of the driver requires at least 9 (MongoDB 4.4).',
      }),
      'MongooseServerSelectionError: Unknown, MongoCompatibilityError',
    ],
    [
      'several servers with the same error: listed once',
      topology('ReplicaSetNoPrimary', [
        ['host-4k1.invalid:27017', refused('host-4k1.invalid:27017')],
        ['host-4k2.invalid:27017', refused('host-4k2.invalid:27017')],
      ]),
      'MongooseServerSelectionError: ReplicaSetNoPrimary, MongoNetworkError code ECONNREFUSED',
    ],
  ];

  it.each(cases)('%s', async (_label, reason, described) => {
    const err = withReason(reason);
    expect(isTransientConnectError(err)).toBe(true);
    const { lines, log } = recorder();
    await connectWithRetry({ uri: URI, connect: failingThen([err]), log, sleep: async () => {}, random: () => 0 });
    expect(lines[0]).toEqual(['warn', `MongoDB connection attempt 1 failed (${described}); retrying in 0.5 s`]);
    const text = lines.map(([, line]) => line).join('\n');
    for (const secret of [...SECRETS, 'host-4k2', 'certificate', 'wire version']) expect(text).not.toContain(secret);
  });

  it('skips a type, error name or code that is not a plain identifier, and lists at most 5 details', () => {
    const odd = new MongoNetworkError('x');
    Object.defineProperty(odd, 'name', { value: 'Error host-4k1.invalid:27017' });
    const reason = topology('Unknown', [
      ['a:1', odd],
      ...['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].map((code, i) => [
        `b${i}:1`, new MongoNetworkError('x', { cause: Object.assign(new Error('x'), { code }) }),
      ]),
    ]);
    reason.type = 'host-4k1.invalid';
    const described = describeError(withReason(reason));
    expect(described).toBe('MongooseServerSelectionError: MongoNetworkError code ECONNREFUSED, MongoNetworkError code ECONNRESET, '
      + 'MongoNetworkError code ETIMEDOUT, MongoNetworkError code EHOSTUNREACH, MongoNetworkError code ENETUNREACH');
  });
});

describe('connectWithRetry: an AbortSignal stops the retrying (gap 6, for PR6)', () => {
  it('a signal aborted during the wait ends it at once: no further attempt, no timer, rejects with AbortError, logs nothing more', async () => {
    jest.useFakeTimers();
    const { lines, log } = recorder();
    const controller = new AbortController();
    const connect = jest.fn(async () => { throw selectionError(); });
    const outcome = connectWithRetry({ uri: URI, connect, log, random: () => 0, signal: controller.signal })
      .then(() => 'resolved', (err) => err);
    await settle();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
    controller.abort();
    await settle();
    const err = await outcome;
    expect(isAbortError(err)).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(lines.map(([level]) => level)).toEqual(['warn']);
  });

  it('a signal aborted before the start makes no attempt', async () => {
    const controller = new AbortController();
    controller.abort();
    const connect = jest.fn(async () => {});
    const { lines, log } = recorder();
    const err = await connectWithRetry({ uri: URI, connect, log, signal: controller.signal }).catch((e) => e);
    expect(isAbortError(err)).toBe(true);
    expect(connect).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it('an attempt in flight that succeeds after the abort still rejects (index.js must not listen)', async () => {
    const controller = new AbortController();
    let finish;
    const connect = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { lines, log } = recorder();
    const outcome = connectWithRetry({ uri: URI, connect, log, signal: controller.signal }).catch((e) => e);
    await Promise.resolve();
    controller.abort();
    finish({});
    expect(isAbortError(await outcome)).toBe(true);
    expect(lines).toEqual([]);
  });

  it('an attempt in flight that fails after the abort rejects with AbortError, not the fatal line', async () => {
    const controller = new AbortController();
    let fail;
    const connect = jest.fn(() => new Promise((_resolve, reject) => { fail = reject; }));
    const { lines, log } = recorder();
    const outcome = connectWithRetry({ uri: URI, connect, log, signal: controller.signal }).catch((e) => e);
    await Promise.resolve();
    controller.abort();
    fail(authError(18));
    expect(isAbortError(await outcome)).toBe(true);
    expect(lines).toEqual([]);
  });

  it('only its own rejection is an AbortError', () => {
    expect(isAbortError(selectionError())).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
  });
});

describe('parsePort (index.js checks PORT before the first MongoDB attempt)', () => {
  it.each([
    [undefined, 3333],
    ['', 3333],
    ['3333', 3333],
    ['1', 1],
    ['65535', 65535],
  ])('accepts %p as %p', (value, port) => {
    expect(parsePort(value)).toBe(port);
  });

  it.each(['0', '65536', '99999', '-1', '33.3', ' 3333', 'abc', '3333abc', '0x10', '123456'])('refuses %p with one line', (value) => {
    expect(() => parsePort(value)).toThrow(/^Invalid PORT ".*": it must be a TCP port number from 1 to 65535\.$/);
  });

  it('shows at most 20 characters of the value', () => {
    expect(() => parsePort('x'.repeat(100))).toThrow(`Invalid PORT "${'x'.repeat(20)}"`);
  });
});
