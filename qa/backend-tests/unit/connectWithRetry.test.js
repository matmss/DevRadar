// dev/backend/src/utils/connectWithRetry.js: the first MongoDB connection at startup is retried
// on transient errors, fatal errors stop at once, and the logs carry only the error's class name
// and code (spec dev/docs/10-startup-mongo-retry-spec.md, AC-2, AC-3, AC-4, AC-5 fake-error case,
// AC-6 log text). The whole process (index.js against a real mongod) is covered by
// features/startup-retry.feature; Jest cannot open a MongoDB connection with driver 7.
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
const mongoose = require('../../../dev/backend/node_modules/mongoose');
const {
  connectWithRetry,
  isTransientConnectError,
  describeError,
  retryDelayMs,
} = require('../../../dev/backend/src/utils/connectWithRetry');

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
  const querySrv = Object.assign(new Error('querySrv ENOTFOUND _mongodb._tcp.host-4k1.invalid'), {
    code: 'ENOTFOUND', syscall: 'querySrv', hostname: '_mongodb._tcp.host-4k1.invalid',
  });
  const errnoError = (code) => Object.assign(new Error(`getaddrinfo ${code} host-4k1.invalid`), { code });

  const transient = [
    ['MongooseServerSelectionError', selectionError()],
    ['MongoServerSelectionError', new MongoServerSelectionError('Server selection timed out', { servers: new Map(), error: null })],
    ['MongoNetworkError', new MongoNetworkError('connection refused')],
    ['MongoNetworkTimeoutError', new MongoNetworkTimeoutError('timed out')],
    ['ENOTFOUND (getaddrinfo)', errnoError('ENOTFOUND')],
    ['ENOTFOUND (querySrv)', querySrv],
    ['EAI_AGAIN', errnoError('EAI_AGAIN')],
    ['ECONNREFUSED', errnoError('ECONNREFUSED')],
    ['ECONNRESET', errnoError('ECONNRESET')],
    ['ETIMEDOUT', errnoError('ETIMEDOUT')],
    ['EHOSTUNREACH', errnoError('EHOSTUNREACH')],
    ['ENETUNREACH', errnoError('ENETUNREACH')],
    ['ESERVFAIL', errnoError('ESERVFAIL')],
    ['ECANCELLED', errnoError('ECANCELLED')],
  ];

  let parseError;
  try {
    // A real driver parse error for a malformed URI, as `mongoose.connect('mongodb://')` gets.
    new MongoClient('mongodb://'); // eslint-disable-line no-new
  } catch (err) {
    parseError = err;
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
  });
});
