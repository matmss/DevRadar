// Multi-instance PR5 (dev/docs/08-health-endpoint-spec.md): the readiness checks of
// dev/backend/src/services/health.js and the handlers of controllers/HealthController.js, with a
// fake bus, a fake connection and an injected ping (the seams serverContext.js passes through as
// its `health` option). The HTTP side, the real bus and a real mongod are in
// features/health.feature.
const { createHealth, CHECKS, DEFAULTS } = require('../../../dev/backend/src/services/health');
const { createHealthController } = require('../../../dev/backend/src/controllers/HealthController');

const NOT_READY = { error: 'service is not ready', code: 'not_ready', details: [] };

/** A bus whose state the test sets; ready() resolves when the test says so. */
function fakeBus(initial = 'idle') {
  let markReady;
  const readyPromise = new Promise((resolve) => { markReady = resolve; });
  const bus = {
    state: initial,
    status: () => ({ state: bus.state }),
    ready: () => readyPromise,
    reach(state) {
      bus.state = state;
      markReady();
    },
  };
  return bus;
}

/** A ping the test controls: counts calls; each call gets the current behaviour. */
function controlledPing() {
  const ping = {
    calls: 0,
    mode: 'ok',
    pending: [],
    fn: () => {
      ping.calls += 1;
      if (ping.mode === 'ok') return Promise.resolve({ ok: 1 });
      if (ping.mode === 'fail') {
        return Promise.reject(new Error('connect ECONNREFUSED mongodb://admin:s3cret@db.internal:27017/devradar'));
      }
      return new Promise((resolve, reject) => { ping.pending.push({ resolve, reject }); }); // 'hang'
    },
  };
  return ping;
}

/** A started instance whose bus is tailing and whose ping answers, plus its controls. */
function readyInstance(options = {}) {
  const bus = fakeBus('starting');
  const ping = controlledPing();
  const clock = { t: 1000 };
  const connection = { readyState: 1 };
  const health = createHealth({ bus, connection, ping: ping.fn, now: () => clock.t, ...options });
  health.started();
  bus.state = 'tailing';
  return { health, bus, ping, clock, connection };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

let logs;
beforeEach(() => {
  logs = { log: [], warn: [], error: [] };
  jest.spyOn(console, 'log').mockImplementation((...args) => { logs.log.push(args.join(' ')); });
  jest.spyOn(console, 'warn').mockImplementation((...args) => { logs.warn.push(args.join(' ')); });
  jest.spyOn(console, 'error').mockImplementation((...args) => { logs.error.push(args.join(' ')); });
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('readiness defaults (rule 4)', () => {
  it('pings with a 1 s timeout and caches the result for 2 s', () => {
    expect(DEFAULTS).toEqual({ pingTimeoutMs: 1000, cacheMs: 2000 });
  });

  it('names exactly the five checks of rule 6', () => {
    expect(Object.values(CHECKS).sort()).toEqual(
      ['bus_disabled', 'bus_not_tailing', 'draining', 'mongodb_unreachable', 'not_started']
    );
  });
});

describe('readiness checks (rule 2, AC-2 to AC-5, AC-10)', () => {
  it('is ready when started, the bus is tailing and the ping answers (AC-2)', async () => {
    const { health, ping } = readyInstance();
    await expect(health.readiness()).resolves.toEqual({ ready: true });
    expect(ping.calls).toBe(1);
  });

  it('is not_started before start() whatever the bus and MongoDB say (AC-3)', async () => {
    const bus = fakeBus('tailing');
    const ping = controlledPing();
    const health = createHealth({ bus, connection: { readyState: 1 }, ping: ping.fn });
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'not_started' });
    expect(ping.calls).toBe(0);
    health.started();
    await expect(health.readiness()).resolves.toEqual({ ready: true });
  });

  it('is bus_not_tailing while the bus is starting, then ready once it tails (AC-3)', async () => {
    const bus = fakeBus('idle');
    const ping = controlledPing();
    const health = createHealth({ bus, connection: { readyState: 1 }, ping: ping.fn });
    health.started();
    bus.state = 'starting';
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'bus_not_tailing' });
    bus.reach('tailing');
    await expect(health.readiness()).resolves.toEqual({ ready: true });
  });

  it('is bus_disabled when the bus is disabled (user decision 2, AC-4)', async () => {
    const bus = fakeBus('idle');
    const health = createHealth({ bus, connection: { readyState: 1 }, ping: controlledPing().fn });
    health.started();
    bus.reach('disabled');
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'bus_disabled' });
  });

  it('is bus_not_tailing once the bus is stopped, latch or not (AC-4)', async () => {
    const { health, bus } = readyInstance();
    await expect(health.readiness()).resolves.toEqual({ ready: true });
    bus.state = 'stopped';
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'bus_not_tailing' });
  });

  it('keeps the start-up latch: a bus that tailed once stays ready through a re-open (AC-4)', async () => {
    const { health, bus } = readyInstance();
    await expect(health.readiness()).resolves.toEqual({ ready: true });
    expect(health.status().busLatched).toBe(true);
    // A re-open that reported itself as not tailing would not flip readiness back.
    bus.state = 'starting';
    await expect(health.readiness()).resolves.toEqual({ ready: true });
  });

  it('latches when the bus reaches tailing even if nobody probed then', async () => {
    const bus = fakeBus('idle');
    const health = createHealth({ bus, connection: { readyState: 1 }, ping: controlledPing().fn });
    health.started();
    bus.reach('tailing');
    await flush();
    expect(health.status().busLatched).toBe(true);
    bus.state = 'starting';
    await expect(health.readiness()).resolves.toEqual({ ready: true });
  });

  it('does not latch when the bus ends disabled or stopped', async () => {
    const bus = fakeBus('idle');
    const health = createHealth({ bus, connection: { readyState: 1 }, ping: controlledPing().fn });
    health.started();
    bus.reach('stopped');
    await flush();
    expect(health.status().busLatched).toBe(false);
  });

  it.each([0, 2, 3, 99])('is mongodb_unreachable with readyState %i, without pinging (AC-5)', async (readyState) => {
    const { health, ping, connection } = readyInstance();
    connection.readyState = readyState;
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'mongodb_unreachable' });
    expect(ping.calls).toBe(0);
  });

  it('is mongodb_unreachable when the ping fails, and ready again once it answers, no restart (AC-5)', async () => {
    const { health, ping, clock } = readyInstance();
    ping.mode = 'fail';
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'mongodb_unreachable' });
    ping.mode = 'ok';
    clock.t += DEFAULTS.cacheMs;
    await expect(health.readiness()).resolves.toEqual({ ready: true });
  });

  it('treats a ping that throws synchronously as a failure', async () => {
    const { health } = readyInstance({ ping: () => { throw new Error('no db'); } });
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'mongodb_unreachable' });
  });

  it('pings the injected connection with the admin ping by default', async () => {
    const bus = fakeBus('tailing');
    const calls = [];
    const connection = { readyState: 1, db: { admin: () => ({ ping: (...args) => { calls.push(args); return Promise.resolve({ ok: 1 }); } }) } };
    const health = createHealth({ bus, connection });
    health.started();
    await expect(health.readiness()).resolves.toEqual({ ready: true });
    expect(calls).toEqual([[]]);
  });

  it('checks draining first, one-way and idempotent (AC-10)', async () => {
    const { health, ping } = readyInstance();
    await expect(health.readiness()).resolves.toEqual({ ready: true });
    health.beginDraining();
    health.beginDraining();
    const callsBefore = ping.calls;
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'draining' });
    expect(health.isDraining()).toBe(true);
    expect(ping.calls).toBe(callsBefore);
    // No way back: the only draining control is beginDraining().
    expect(Object.keys(health).filter((key) => /drain/i.test(key)).sort()).toEqual(['beginDraining', 'isDraining']);
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'draining' });
  });

  it('keeps two instances apart: draining or failing one leaves the other ready (AC-12)', async () => {
    const a = readyInstance();
    const b = readyInstance();
    a.health.beginDraining();
    await expect(a.health.readiness()).resolves.toEqual({ ready: false, check: 'draining' });
    await expect(b.health.readiness()).resolves.toEqual({ ready: true });
    const c = readyInstance();
    c.ping.mode = 'fail';
    await expect(c.health.readiness()).resolves.toEqual({ ready: false, check: 'mongodb_unreachable' });
    await expect(b.health.readiness()).resolves.toEqual({ ready: true });
  });
});

describe('the MongoDB check: timeout, single flight, cache (rule 4, AC-5, AC-6)', () => {
  it('issues one ping for 50 concurrent probes (AC-6)', async () => {
    const { health, ping } = readyInstance();
    ping.mode = 'hang';
    const probes = Array.from({ length: 50 }, () => health.readiness());
    await flush();
    expect(ping.calls).toBe(1);
    ping.pending[0].resolve({ ok: 1 });
    const results = await Promise.all(probes);
    expect(results.every((result) => result.ready)).toBe(true);
    expect(ping.calls).toBe(1);
  });

  it('issues none within 2 s of the last result, and one after (AC-6)', async () => {
    const { health, ping, clock } = readyInstance();
    await health.readiness();
    clock.t += DEFAULTS.cacheMs - 1;
    await health.readiness();
    await health.readiness();
    expect(ping.calls).toBe(1);
    clock.t += 1;
    await health.readiness();
    expect(ping.calls).toBe(2);
  });

  it('caches a failure for 2 s too', async () => {
    const { health, ping, clock } = readyInstance();
    ping.mode = 'fail';
    await health.readiness();
    ping.mode = 'ok';
    clock.t += DEFAULTS.cacheMs - 1;
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'mongodb_unreachable' });
    expect(ping.calls).toBe(1);
  });

  it('answers not ready after the 1 s timeout when the ping hangs (AC-5)', async () => {
    const { health, ping } = readyInstance({ now: () => performance.now() });
    ping.mode = 'hang';
    const started = performance.now();
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'mongodb_unreachable' });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(DEFAULTS.pingTimeoutMs - 20);
    expect(elapsed).toBeLessThan(DEFAULTS.pingTimeoutMs + 500);
  });

  it('reuses a ping still in flight past its timeout instead of sending another', async () => {
    const { health, ping, clock } = readyInstance({ pingTimeoutMs: 20 });
    ping.mode = 'hang';
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'mongodb_unreachable' });
    clock.t += DEFAULTS.cacheMs;
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'mongodb_unreachable' });
    expect(ping.calls).toBe(1);
    expect(health.status().pingInFlight).toBe(true);
    // It finally answers: the next probe past the cache window pings afresh and is ready.
    ping.pending[0].resolve({ ok: 1 });
    await flush();
    expect(health.status().pingInFlight).toBe(false);
    ping.mode = 'ok';
    clock.t += DEFAULTS.cacheMs;
    await expect(health.readiness()).resolves.toEqual({ ready: true });
    expect(ping.calls).toBe(2);
  });

  it('leaves no timer behind once a check settled', async () => {
    jest.useFakeTimers();
    try {
      const { health } = readyInstance();
      const result = health.readiness();
      await jest.advanceTimersByTimeAsync(0);
      await expect(result).resolves.toEqual({ ready: true });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('log lines (rule 6, AC-11)', () => {
  it('logs nothing per probe, one warn naming the check on the way down, one line on the way back', async () => {
    const { health, ping, clock } = readyInstance();
    await health.readiness();
    expect(logs.log).toEqual(['Readiness: ready, GET /readyz answers 200']);
    await health.readiness();
    await health.readiness();
    expect(logs.log).toHaveLength(1);
    expect(logs.warn).toEqual([]);

    ping.mode = 'fail';
    clock.t += DEFAULTS.cacheMs;
    await health.readiness();
    clock.t += DEFAULTS.cacheMs;
    await health.readiness();
    await health.readiness();
    expect(logs.warn).toEqual(['Readiness: not ready (mongodb_unreachable), GET /readyz answers 503']);

    ping.mode = 'ok';
    clock.t += DEFAULTS.cacheMs;
    await health.readiness();
    await health.readiness();
    expect(logs.log).toHaveLength(2);
    expect(logs.log[1]).toBe('Readiness: ready, GET /readyz answers 200');
    expect(logs.warn).toHaveLength(1);
    expect(logs.error).toEqual([]);
  });

  it.each([
    ['draining', (i) => i.health.beginDraining()],
    ['bus_disabled', (i) => { i.bus.state = 'disabled'; }],
    ['bus_not_tailing', (i) => { i.bus.state = 'stopped'; }],
    ['mongodb_unreachable', (i) => { i.connection.readyState = 0; }],
  ])('names %s in its warn line', async (check, fail) => {
    const instance = readyInstance();
    await instance.health.readiness();
    fail(instance);
    await instance.health.readiness();
    expect(logs.warn).toEqual([`Readiness: not ready (${check}), GET /readyz answers 503`]);
  });

  it('does not warn about an instance that was never ready', async () => {
    const bus = fakeBus('idle');
    const health = createHealth({ bus, connection: { readyState: 1 }, ping: controlledPing().fn });
    await health.readiness();
    health.started();
    await health.readiness();
    expect(logs.warn).toEqual([]);
    expect(logs.log).toEqual([]);
  });

  it('never logs the ping error, a URI or a credential', async () => {
    const { health, ping, clock } = readyInstance();
    await health.readiness();
    ping.mode = 'fail';
    clock.t += DEFAULTS.cacheMs;
    await health.readiness();
    const all = [...logs.log, ...logs.warn, ...logs.error].join('\n');
    expect(all).not.toMatch(/mongodb:|s3cret|db\.internal|ECONNREFUSED|27017/);
  });
});

describe('HealthController (rule 3, rule 5, AC-1, AC-7)', () => {
  function fakeRes() {
    const res = { statusCode: 200, body: undefined, headers: {} };
    res.status = (code) => { res.statusCode = code; return res; };
    // res.json/res.send would add Express's ETag (and a 304 on If-None-Match): never used.
    res.json = () => { throw new Error('the health handlers must not use res.json'); };
    res.send = () => { throw new Error('the health handlers must not use res.send'); };
    res.end = (body) => { res.body = body; return res; };
    res.set = (fields, value) => {
      const entries = typeof fields === 'string' ? [[fields, value]] : Object.entries(fields);
      entries.forEach(([name, v]) => { res.headers[name.toLowerCase()] = v; });
      return res;
    };
    return res;
  }

  it('answers liveness 200 { status: "ok" } with no-store, without asking readiness', () => {
    const health = { readiness: jest.fn() };
    const res = fakeRes();
    createHealthController(health).live({}, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"status":"ok"}');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.headers['content-length']).toBe('15');
    expect(res.headers.etag).toBeUndefined();
    expect(health.readiness).not.toHaveBeenCalled();
  });

  it('answers ready 200 { status: "ok" } with no-store', async () => {
    const res = fakeRes();
    await createHealthController({ readiness: async () => ({ ready: true }) }).ready({}, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"status":"ok"}');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers the same 503 body for every cause', async () => {
    const bodies = new Set();
    for (const check of Object.values(CHECKS)) {
      const res = fakeRes();
      await createHealthController({ readiness: async () => ({ ready: false, check }) }).ready({}, res);
      expect(res.statusCode).toBe(503);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['retry-after']).toBeUndefined();
      expect(JSON.parse(res.body)).toEqual(NOT_READY);
      bodies.add(res.body);
    }
    expect([...bodies]).toEqual([JSON.stringify(NOT_READY)]);
  });

  it('answers 503, never 500, if readiness itself throws', async () => {
    const res = fakeRes();
    await createHealthController({ readiness: async () => { throw new Error('boom mongodb://x'); } }).ready({}, res);
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual(NOT_READY);
  });
});

describe('a bus whose tailer died (last resort, "Live event bus: tailing stopped")', () => {
  const { createDevEventBus } = require('../../../dev/backend/src/services/devEventBus');

  it('reports itself stopped, so readiness is bus_not_tailing (rule 2c)', async () => {
    // A connection that never connects: tail() must not get that far.
    const connection = { readyState: 0, once() {}, removeListener() {} };
    const bus = createDevEventBus({ onEvent: () => {}, connection });
    const health = createHealth({ bus, connection: { readyState: 1 }, ping: () => Promise.resolve() });
    // tail()'s first statement outside its try reads the monotonic clock: make that one call throw,
    // the only way to reach start()'s last-resort catch without a database.
    const now = jest.spyOn(performance, 'now').mockImplementationOnce(() => { throw new Error('simulated'); });
    bus.start();
    now.mockRestore();
    health.started();
    await flush();
    expect(logs.error).toEqual(['Live event bus: tailing stopped (Error)']);
    expect(bus.status().state).toBe('stopped');
    await expect(health.readiness()).resolves.toEqual({ ready: false, check: 'bus_not_tailing' });
    await expect(bus.whenPushed('5f0000000000000000000001', 1000)).resolves.toBe('off');
    await bus.stop();
  });
});

describe('server context wiring (rule 7, rule 8)', () => {
  const { createServerContext } = require('../../../dev/backend/src/serverContext');
  const { createRoutes } = require('../../../dev/backend/src/routes');
  const { requireAuth } = require('../../../dev/backend/src/middleware/auth');

  it('adds exactly two public routes, GET /healthz and GET /readyz, each with its handler alone (AC-13, rule 5)', async () => {
    const context = createServerContext();
    try {
      const routes = createRoutes(context).stack.filter((layer) => layer.route).map((layer) => ({
        route: `${Object.keys(layer.route.methods).filter((m) => m !== '_all').join(',').toUpperCase()} ${layer.route.path}`,
        handlers: layer.route.stack.map((entry) => entry.handle),
      }));
      const tokenless = routes.filter(({ handlers }) => !handlers.includes(requireAuth)).map(({ route }) => route);
      expect(tokenless.sort()).toEqual([
        'GET /auth/github',
        'GET /auth/github/callback',
        'GET /healthz',
        'GET /readyz',
        'POST /auth/token',
      ]);
      const health = routes.filter(({ route }) => /healthz|readyz/.test(route));
      expect(health.map(({ handlers }) => handlers)).toEqual([
        [context.controllers.health.live],
        [context.controllers.health.ready],
      ]);
      // Before every token-protected route (spec rule 8).
      const firstProtected = routes.findIndex(({ handlers }) => handlers.includes(requireAuth));
      expect(routes.findIndex(({ route }) => route === 'GET /readyz')).toBeLessThan(firstProtected);
    } finally {
      await context.close();
    }
  });

  it('gives each context its own health, a beginDraining() and the health controller', async () => {
    const a = createServerContext({ health: { connection: { readyState: 1 }, ping: () => Promise.resolve() } });
    const b = createServerContext({ health: { connection: { readyState: 1 }, ping: () => Promise.resolve() } });
    try {
      expect(a.health).not.toBe(b.health);
      expect(typeof a.beginDraining).toBe('function');
      expect(typeof a.controllers.health.live).toBe('function');
      expect(typeof a.controllers.health.ready).toBe('function');
      a.beginDraining();
      expect(a.health.isDraining()).toBe(true);
      expect(b.health.isDraining()).toBe(false);
      // Neither listened, so neither started: not ready for that reason first (b).
      await expect(b.health.readiness()).resolves.toEqual({ ready: false, check: 'not_started' });
      await expect(a.health.readiness()).resolves.toEqual({ ready: false, check: 'draining' });
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});
