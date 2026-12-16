// QA review of multi-instance PR5 (dev/docs/08-health-endpoint-spec.md, branch
// feat/health-endpoints): readiness probes that are still waiting for their MongoDB ping when the
// instance stops being ready (beginDraining(), or the bus stopping on context.close()).
//
// QA-H-1: services/health.js readiness() checks draining and the bus BEFORE it awaits the ping,
// and logs/answers from that snapshot AFTER it. A probe already waiting for its ping when
// beginDraining() is called (or the bus stops) answers ready and logs
// "Readiness: ready, GET /readyz answers 200" after the "not ready (draining)" warn line, and the
// next probe warns a second time. Rule 7: "After it [beginDraining] is called, GET /readyz is 503";
// AC-11: exactly one warn line per transition.
const { createHealth, DEFAULTS } = require('../../../dev/backend/src/services/health');

/** A bus whose state the test sets. */
function fakeBus(state) {
  const bus = { state, status: () => ({ state: bus.state }), ready: () => Promise.resolve() };
  return bus;
}

/** A started, ready instance whose next ping waits until the test answers it. */
async function readyInstanceWithSlowNextPing() {
  const bus = fakeBus('tailing');
  const clock = { t: 1000 };
  const held = [];
  let calls = 0;
  const ping = () => {
    calls += 1;
    if (calls === 1) return Promise.resolve({ ok: 1 });
    // a slow but healthy MongoDB: answers within the 1 s timeout, when the test says so
    return new Promise((resolve) => { held.push(resolve); });
  };
  const health = createHealth({ bus, connection: { readyState: 1 }, ping, now: () => clock.t });
  health.started();
  expect(await health.readiness()).toEqual({ ready: true });
  clock.t += DEFAULTS.cacheMs; // the cached ping expired: the next probe pings
  return { health, bus, held };
}

let logs;
beforeEach(() => {
  logs = [];
  jest.spyOn(console, 'log').mockImplementation((...args) => { logs.push(['log', args.join(' ')]); });
  jest.spyOn(console, 'warn').mockImplementation((...args) => { logs.push(['warn', args.join(' ')]); });
  jest.spyOn(console, 'error').mockImplementation((...args) => { logs.push(['error', args.join(' ')]); });
});
afterEach(() => {
  jest.restoreAllMocks();
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('QA-H-1: a probe waiting for its ping when the instance stops being ready', () => {
  const causes = [
    ['draining', ({ health }) => health.beginDraining()],
    ['bus_not_tailing', ({ bus }) => { bus.state = 'stopped'; }], // context.close() -> bus.stop()
  ];

  it.each(causes)(
    'logs exactly one "not ready (%s)" warn line and no "ready" line after it',
    async (check, stopBeingReady) => {
      const instance = await readyInstanceWithSlowNextPing();
      const inFlight = instance.health.readiness(); // waits for the slow ping
      await flush();
      stopBeingReady(instance);
      expect(await instance.health.readiness()).toEqual({ ready: false, check });
      instance.held.forEach((resolve) => resolve({ ok: 1 })); // MongoDB answers, in time
      await inFlight;
      await instance.health.readiness(); // the next load-balancer probe
      await instance.health.readiness();

      expect(logs).toEqual([
        ['log', 'Readiness: ready, GET /readyz answers 200'],
        ['warn', `Readiness: not ready (${check}), GET /readyz answers 503`],
      ]);
    }
  );

  it.each(causes)(
    'answers not ready once it settles after the instance stopped being ready (%s)',
    async (check, stopBeingReady) => {
      const instance = await readyInstanceWithSlowNextPing();
      const inFlight = instance.health.readiness();
      await flush();
      stopBeingReady(instance);
      instance.held.forEach((resolve) => resolve({ ok: 1 }));
      // Rule 7: after beginDraining() GET /readyz is 503; rule 2c: a stopped bus is not ready.
      expect(await inFlight).toEqual({ ready: false, check });
    }
  );
});
