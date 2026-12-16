// dev/backend/src/shutdown.js (multi-instance PR6, spec dev/docs/09-graceful-shutdown-spec.md): the
// step sequencer, against stand-ins for the HTTP server, the server context and mongoose, with Jest's
// fake timers. Order of the steps, each step's bound (one warn line, then the next step), exit codes,
// SIGINT skipping the drain delay, the ceiling, the second signal, the startup case, and that nothing
// is left running once it exited. The real thing (real servers, sockets, MongoDB and processes):
// features/graceful-shutdown.feature.
const { EventEmitter } = require('events');
const { createShutdown, SIGNALS } = require('../../../dev/backend/src/shutdown');

/** A pending promise and its resolver. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** An http.Server stand-in: listening, close() and closeIdleConnections() are recorded. */
function fakeServer({ listening = true } = {}) {
  const server = new EventEmitter();
  server.listening = listening;
  server.close = jest.fn(() => { server.listening = false; });
  server.closeIdleConnections = jest.fn();
  return server;
}

/** A server context stand-in; `calls` records the order of what the sequence called. */
function fakeContext() {
  const calls = [];
  const context = {
    calls,
    queued: 0,
    busIdle: Promise.resolve(),
    leasesIdle: Promise.resolve(),
    closed: Promise.resolve(),
    beginShutdown: jest.fn(() => calls.push('beginShutdown')),
    writesByAccount: { size: () => context.queued },
    realtime: {
      ownsRequest: (req) => req.url.startsWith('/socket.io/'),
      close: jest.fn(async () => { calls.push('realtime.close'); }),
    },
    bus: { idle: jest.fn(() => { calls.push('bus.idle'); return context.busIdle; }) },
    accountLeases: { idle: jest.fn(() => { calls.push('leases.idle'); return context.leasesIdle; }) },
    close: jest.fn(() => { calls.push('context.close'); return context.closed; }),
  };
  return context;
}

function fakeMongoose(context) {
  const mongoose = {
    closed: Promise.resolve(),
    connection: { close: jest.fn(() => { context.calls.push('mongoose.close'); return mongoose.closed; }) },
  };
  return mongoose;
}

/** An API request (or Socket.io's, by its URL) in flight: `finish()` closes its response. */
function sendRequest(server, url = '/devs/me') {
  const req = { url };
  const res = new EventEmitter();
  res.headersSent = false;
  res.headers = {};
  res.setHeader = jest.fn((name, value) => { res.headers[name.toLowerCase()] = value; });
  server.emit('request', req, res);
  return { req, res, finish: () => res.emit('close') };
}

/** A WebSocket upgrade: `end()` closes its TCP connection. */
function upgrade(server) {
  const socket = new EventEmitter();
  server.emit('upgrade', { url: '/socket.io/?EIO=4&transport=websocket' }, socket);
  return { end: () => socket.emit('close') };
}

/** Builds a shutdown over fresh stand-ins; `lines` records [level, text]. */
function setup({ timings = {}, listening = true, startup = null } = {}) {
  const server = fakeServer({ listening });
  const context = fakeContext();
  const mongoose = fakeMongoose(context);
  const signals = new EventEmitter();
  const lines = [];
  const exit = jest.fn();
  const shutdown = createShutdown({
    server,
    context,
    mongoose,
    startup,
    signals,
    exit,
    log: { info: (text) => lines.push(['info', text]), warn: (text) => lines.push(['warn', text]) },
    timings,
  });
  return { server, context, mongoose, signals, lines, exit, shutdown };
}

const warnings = (lines) => lines.filter(([level]) => level === 'warn').map(([, text]) => text);
const stepNames = (shutdown) => shutdown.status().steps.map(({ name, outcome }) => `${name}:${outcome}`);

/** Lets every pending promise callback run (fake timers do not need to move). */
async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('graceful shutdown sequence', () => {
  it('SIGTERM: readiness first, the drain delay, then listener, requests, sockets, bus and leases, context, MongoDB, exit 0', async () => {
    const { server, context, signals, lines, exit, shutdown } = setup();
    signals.emit('SIGTERM');
    expect(lines).toEqual([['info', 'Shutting down (SIGTERM)']]);
    expect(context.beginShutdown).toHaveBeenCalledTimes(1);
    expect(server.close).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(4999);
    expect(server.close).not.toHaveBeenCalled(); // still serving during the drain delay
    expect(server.listening).toBe(true);

    await jest.advanceTimersByTimeAsync(1);
    await flush();
    await jest.advanceTimersByTimeAsync(100);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(context.calls).toEqual([
      'beginShutdown',
      'realtime.close',
      'bus.idle',
      'leases.idle',
      'context.close',
      'mongoose.close',
    ]);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(lines).toEqual([
      ['info', 'Shutting down (SIGTERM)'],
      ['info', 'Shutdown complete; exiting with code 0'],
    ]);
    expect(stepNames(shutdown)).toEqual([
      'readiness:done',
      'drain delay:done',
      'listener:done',
      'requests:done',
      'sockets:done',
      'bus:done',
      'context:done',
      'mongodb:done',
    ]);
    expect(await shutdown.done()).toBe(0);
    expect(jest.getTimerCount()).toBe(0); // nothing left running
  });

  it('uses the defaults of config/shutdown.js when no timings are given (5 s drain delay)', async () => {
    const { server, signals } = setup();
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(4990);
    expect(server.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(20);
    expect(server.close).toHaveBeenCalled();
  });

  it('SIGINT skips the drain delay (user decision 3); everything else is the same', async () => {
    const { server, context, signals, lines, exit, shutdown } = setup();
    signals.emit('SIGINT');
    await flush();
    expect(server.close).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(50);
    expect(exit).toHaveBeenCalledWith(0);
    expect(lines[0]).toEqual(['info', 'Shutting down (SIGINT)']);
    expect(stepNames(shutdown)[1]).toBe('drain delay:skipped');
    expect(context.calls).toContain('context.close');
  });

  it('a drain delay of 0 is skipped for SIGTERM too', async () => {
    const { server, signals, shutdown } = setup({ timings: { drainDelayMs: 0 } });
    signals.emit('SIGTERM');
    await flush();
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(stepNames(shutdown)[1]).toBe('drain delay:skipped');
  });

  it('waits for API requests in flight (not Socket.io\'s), and makes their connections close after the answer', async () => {
    const { server, context, signals, exit, shutdown } = setup({ timings: { drainDelayMs: 100 } });
    const before = sendRequest(server, '/devs/me');
    const polling = sendRequest(server, '/socket.io/?EIO=4&transport=polling');
    expect(shutdown.status().requestsInFlight).toBe(1);
    signals.emit('SIGTERM');
    const during = sendRequest(server, '/devs'); // served during the drain delay
    await jest.advanceTimersByTimeAsync(100);
    expect(server.close).toHaveBeenCalled();
    expect(before.res.headers.connection).toBe('close');
    expect(during.res.headers.connection).toBe('close');
    expect(polling.res.setHeader).not.toHaveBeenCalled();
    const late = sendRequest(server, '/devs/me'); // already on an open connection
    expect(late.res.headers.connection).toBe('close');

    await jest.advanceTimersByTimeAsync(1000);
    expect(context.realtime.close).not.toHaveBeenCalled();
    before.finish();
    during.finish();
    await jest.advanceTimersByTimeAsync(1000);
    expect(context.realtime.close).not.toHaveBeenCalled();
    late.finish();
    await jest.advanceTimersByTimeAsync(20);
    expect(context.realtime.close).toHaveBeenCalled();
    expect(server.closeIdleConnections).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('a response already started keeps its headers', async () => {
    const { server, signals } = setup({ timings: { drainDelayMs: 0 } });
    const started = sendRequest(server);
    started.res.headersSent = true;
    signals.emit('SIGTERM');
    await flush();
    expect(started.res.setHeader).not.toHaveBeenCalled();
    started.finish();
  });

  it('waits for profile writes queued or running (writesByAccount)', async () => {
    const { context, signals, exit } = setup({ timings: { drainDelayMs: 0 } });
    context.queued = 1;
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(3000);
    expect(context.realtime.close).not.toHaveBeenCalled();
    context.queued = 0;
    await jest.advanceTimersByTimeAsync(20);
    expect(context.realtime.close).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(20);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('the request wait is bounded: one warn line, the next steps run, exit 1 (AC-5)', async () => {
    const { server, context, signals, lines, exit, shutdown } = setup({ timings: { drainDelayMs: 0, requestWaitMs: 300 } });
    sendRequest(server); // never finishes
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(299);
    expect(context.realtime.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(10);
    expect(warnings(lines)).toEqual([
      'Shutdown: requests or profile writes still running after 300 ms (their account leases are released next); continuing',
    ]);
    await jest.advanceTimersByTimeAsync(20);
    expect(context.calls.slice(1)).toEqual(['realtime.close', 'bus.idle', 'leases.idle', 'context.close', 'mongoose.close']);
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines[lines.length - 1]).toEqual(['info', 'Shutdown complete; exiting with code 1']);
    expect(stepNames(shutdown)[3]).toBe('requests:cut_short');
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['sockets', 'sockets still open after 2000 ms', (s) => { upgrade(s.server); }],
    ['bus', 'live events or account lease hand-backs still pending after 2000 ms', (s) => { s.context.busIdle = new Promise(() => {}); }],
    ['bus', 'live events or account lease hand-backs still pending after 2000 ms', (s) => { s.context.leasesIdle = new Promise(() => {}); }],
    ['context', 'closing the bus and account leases took 2000 ms or more', (s) => { s.context.closed = new Promise(() => {}); }],
    ['mongodb', 'the MongoDB connection did not close within 2000 ms', (s) => { s.mongoose.closed = new Promise(() => {}); }],
  ])('the %s step is bounded at 2 s: one warn line, then the next step, exit 1', async (name, text, stick) => {
    const s = setup({ timings: { drainDelayMs: 0 } });
    stick(s);
    s.signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(1990);
    expect(s.exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(100);
    expect(warnings(s.lines)).toEqual([`Shutdown: ${text}; continuing`]);
    expect(s.exit).toHaveBeenCalledWith(1);
    expect(stepNames(s.shutdown)).toContain(`${name}:cut_short`);
    expect(s.shutdown.status().steps.map(({ name: step }) => step)).toEqual([
      'readiness', 'drain delay', 'listener', 'requests', 'sockets', 'bus', 'context', 'mongodb',
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('waits for WebSocket connections to end after closing the hub', async () => {
    const { server, context, signals, exit, shutdown } = setup({ timings: { drainDelayMs: 0 } });
    const ws = upgrade(server);
    expect(shutdown.status().upgradedSockets).toBe(1);
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(500);
    expect(context.realtime.close).toHaveBeenCalled();
    expect(context.bus.idle).not.toHaveBeenCalled();
    ws.end();
    await jest.advanceTimersByTimeAsync(20);
    expect(context.bus.idle).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('a context close that needs its whole 2 s bound counts as cut short (its own timers are armed later)', async () => {
    const { context, signals, exit, lines } = setup({ timings: { drainDelayMs: 0 } });
    context.close = jest.fn(() => new Promise((resolve) => { setTimeout(resolve, 2000); }));
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(2100);
    expect(warnings(lines)).toEqual(['Shutdown: closing the bus and account leases took 2000 ms or more; continuing']);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('a failing step logs its error class only (never the message), and the exit code is 1', async () => {
    const { mongoose, signals, lines, exit } = setup({ timings: { drainDelayMs: 0 } });
    const err = new Error('connection to mongodb://user:secret@db.internal:27017 failed');
    err.name = 'MongoNetworkError';
    mongoose.closed = Promise.reject(err);
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(50);
    expect(warnings(lines)).toEqual(['Shutdown: the mongodb step failed (MongoNetworkError); continuing']);
    expect(lines.join(' ')).not.toMatch(/secret|mongodb:\/\/|db\.internal/);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('the ceiling exits with code 1 when the steps take longer, and no later step runs (AC-6)', async () => {
    const { server, context, signals, lines, exit, shutdown } = setup({
      timings: { drainDelayMs: 0, requestWaitMs: 5000, timeoutMs: 800 },
    });
    sendRequest(server); // stuck
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(799);
    expect(exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(warnings(lines)).toEqual(['Shutdown: not done after 800 ms (SHUTDOWN_TIMEOUT_MS); exiting with code 1']);
    await jest.advanceTimersByTimeAsync(30000);
    expect(context.realtime.close).not.toHaveBeenCalled();
    expect(context.close).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(shutdown.status().state).toBe('exited');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('the ceiling also ends a stuck MongoDB close', async () => {
    const { mongoose, signals, lines, exit } = setup({ timings: { drainDelayMs: 0, timeoutMs: 500 } });
    mongoose.closed = new Promise(() => {});
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(500);
    expect(exit).toHaveBeenCalledWith(1);
    expect(warnings(lines)).toEqual(['Shutdown: not done after 500 ms (SHUTDOWN_TIMEOUT_MS); exiting with code 1']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([['SIGTERM', 'SIGTERM'], ['SIGTERM', 'SIGINT'], ['SIGINT', 'SIGINT'], ['SIGINT', 'SIGTERM']])(
    'a second signal (%s, then %s) exits at once with code 1, one line, no further step (AC-8)',
    async (first, second) => {
      const { server, context, signals, lines, exit, shutdown } = setup({ timings: { requestWaitMs: 10000 } });
      sendRequest(server); // keeps the SIGINT case in the request step
      signals.emit(first);
      await jest.advanceTimersByTimeAsync(200);
      signals.emit(second);
      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(lines).toEqual([
        ['info', `Shutting down (${first})`],
        ['warn', `Shutdown: second signal (${second}); exiting now with code 1`],
      ]);
      signals.emit(second); // a third one changes nothing
      await jest.advanceTimersByTimeAsync(30000);
      expect(exit).toHaveBeenCalledTimes(1);
      expect(context.realtime.close).not.toHaveBeenCalled();
      expect(context.close).not.toHaveBeenCalled();
      if (first === 'SIGTERM') expect(server.close).not.toHaveBeenCalled();
      expect(context.beginShutdown).toHaveBeenCalledTimes(1);
      expect(shutdown.status().exitCode).toBe(1);
      expect(jest.getTimerCount()).toBe(0);
    }
  );

  it('before listening (startup retry): aborts the retry, never closes the server, closes context and MongoDB, exit 0', async () => {
    const startup = new AbortController();
    const { server, context, signals, exit, shutdown } = setup({ listening: false, startup });
    signals.emit('SIGTERM');
    expect(startup.signal.aborted).toBe(true);
    await jest.advanceTimersByTimeAsync(20);
    expect(server.close).not.toHaveBeenCalled();
    expect(context.realtime.close).not.toHaveBeenCalled();
    expect(context.calls).toEqual(['beginShutdown', 'context.close', 'mongoose.close']);
    expect(exit).toHaveBeenCalledWith(0);
    expect(stepNames(shutdown)).toEqual(['readiness:done', 'context:done', 'mongodb:done']);
  });

  it('before listening, a connect attempt in flight is waited for at most 2 s (step 8), then exit 1', async () => {
    const startup = new AbortController();
    const { mongoose, signals, exit, lines } = setup({ listening: false, startup });
    mongoose.closed = new Promise(() => {});
    signals.emit('SIGINT');
    await jest.advanceTimersByTimeAsync(2010);
    expect(warnings(lines)).toEqual(['Shutdown: the MongoDB connection did not close within 2000 ms; continuing']);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('a context closed earlier (the test hooks) is closed again harmlessly: each step runs once (AC-11)', async () => {
    const { context, signals, exit } = setup({ timings: { drainDelayMs: 0 } });
    await context.close();
    signals.emit('SIGTERM');
    signals.emit('SIGTERM'); // forces: exit 1 at once
    await jest.advanceTimersByTimeAsync(100);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(context.beginShutdown).toHaveBeenCalledTimes(1);
  });

  it('installs handlers for SIGTERM and SIGINT on the given emitter only, and dispose() removes them', () => {
    expect(SIGNALS).toEqual(['SIGTERM', 'SIGINT']);
    const { server, signals, shutdown } = setup();
    expect(signals.listenerCount('SIGTERM')).toBe(1);
    expect(signals.listenerCount('SIGINT')).toBe(1);
    expect(server.listenerCount('request')).toBe(1);
    expect(server.listenerCount('upgrade')).toBe(1);
    shutdown.dispose();
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(server.listenerCount('request')).toBe(0);
    expect(server.listenerCount('upgrade')).toBe(0);
  });

  it('without `signals` it installs no handler (the harnesses), and begin() drives it directly', async () => {
    const before = [process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')];
    const server = fakeServer();
    const context = fakeContext();
    const exit = jest.fn();
    const shutdown = createShutdown({
      server,
      context,
      mongoose: fakeMongoose(context),
      exit,
      log: { info: () => {}, warn: () => {} },
      timings: { drainDelayMs: 0 },
    });
    expect([process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')]).toEqual(before);
    shutdown.begin('SIGTERM');
    await jest.advanceTimersByTimeAsync(50);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('does not exit before the steps are done, and no signal after the exit does anything', async () => {
    const { context, signals, exit } = setup({ timings: { drainDelayMs: 0 } });
    const leases = deferred();
    context.leasesIdle = leases.promise;
    signals.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(1500);
    expect(exit).not.toHaveBeenCalled();
    expect(context.close).not.toHaveBeenCalled(); // leases are handed back first (rule 6)
    leases.resolve();
    await jest.advanceTimersByTimeAsync(20);
    expect(exit).toHaveBeenCalledWith(0);
    signals.emit('SIGINT');
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
