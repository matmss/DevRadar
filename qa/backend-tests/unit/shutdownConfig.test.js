// dev/backend/src/config/shutdown.js (multi-instance PR6, spec dev/docs/09-graceful-shutdown-spec.md
// rule 9, AC-12): the three SHUTDOWN_* variables, their defaults (user decision 1: 5 s, 10 s, 25 s),
// the fallback with one warning per invalid value, and the ceiling raised to the sum of the bounds.
// index.js prints each warning as "Shutdown configuration warning: <text>" at startup
// (graceful-shutdown.feature checks that line on the real process).
const {
  shutdownTimings,
  sumOfBounds,
  DEFAULTS,
  FIXED_STEP_MS,
  MAX_TIMER_MS,
} = require('../../../dev/backend/src/config/shutdown');

describe('shutdown timings (AC-12)', () => {
  it('defaults to 5 s drain delay, 10 s request wait and a 25 s ceiling, with no warning', () => {
    expect(DEFAULTS).toEqual({ drainDelayMs: 5000, requestWaitMs: 10000, timeoutMs: 25000 });
    expect(shutdownTimings({})).toEqual({ timings: DEFAULTS, warnings: [] });
  });

  it('the fixed bounds are 2 s each, and the defaults leave the ceiling above their sum (23 s)', () => {
    expect(FIXED_STEP_MS).toEqual({ socketsMs: 2000, busIdleMs: 2000, contextCloseMs: 2000, mongoCloseMs: 2000 });
    expect(sumOfBounds(DEFAULTS)).toBe(23000);
    expect(DEFAULTS.timeoutMs).toBeGreaterThanOrEqual(sumOfBounds(DEFAULTS));
  });

  it('an empty value is the same as unset', () => {
    const env = { SHUTDOWN_DRAIN_DELAY_MS: '', SHUTDOWN_REQUEST_WAIT_MS: '', SHUTDOWN_TIMEOUT_MS: '' };
    expect(shutdownTimings(env)).toEqual({ timings: DEFAULTS, warnings: [] });
  });

  it('takes valid whole numbers of milliseconds, 0 included (no drain delay)', () => {
    const { timings, warnings } = shutdownTimings({
      SHUTDOWN_DRAIN_DELAY_MS: '0',
      SHUTDOWN_REQUEST_WAIT_MS: '2500',
      SHUTDOWN_TIMEOUT_MS: '30000',
    });
    expect(timings).toEqual({ drainDelayMs: 0, requestWaitMs: 2500, timeoutMs: 30000 });
    expect(warnings).toEqual([]);
  });

  it.each(['abc', '-1', '1.5', '5s', ' 100', '1e4', '0x10', String(MAX_TIMER_MS + 1), '99999999999'])(
    'falls back to the default for %j, with one warning naming the variable',
    (value) => {
      const { timings, warnings } = shutdownTimings({ SHUTDOWN_DRAIN_DELAY_MS: value });
      expect(timings).toEqual(DEFAULTS);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/^SHUTDOWN_DRAIN_DELAY_MS=".*" is not a whole number of milliseconds from 0 to 2147483647; using the default, 5000$/);
    }
  );

  it('one warning per invalid variable, each with its own default', () => {
    const { timings, warnings } = shutdownTimings({
      SHUTDOWN_DRAIN_DELAY_MS: 'abc',
      SHUTDOWN_REQUEST_WAIT_MS: '-1',
      SHUTDOWN_TIMEOUT_MS: 'soon',
    });
    expect(timings).toEqual(DEFAULTS);
    expect(warnings).toEqual([
      'SHUTDOWN_DRAIN_DELAY_MS="abc" is not a whole number of milliseconds from 0 to 2147483647; using the default, 5000',
      'SHUTDOWN_REQUEST_WAIT_MS="-1" is not a whole number of milliseconds from 0 to 2147483647; using the default, 10000',
      'SHUTDOWN_TIMEOUT_MS="soon" is not a whole number of milliseconds from 0 to 2147483647; using the default, 25000',
    ]);
  });

  it('echoes at most 20 characters of an invalid value', () => {
    const { warnings } = shutdownTimings({ SHUTDOWN_REQUEST_WAIT_MS: `x${'y'.repeat(100)}` });
    expect(warnings[0]).toContain(`"x${'y'.repeat(19)}"`);
    expect(warnings[0]).not.toContain('y'.repeat(20));
  });

  it('raises a ceiling lower than the sum of the bounds to that sum, with one warning', () => {
    const { timings, warnings } = shutdownTimings({
      SHUTDOWN_DRAIN_DELAY_MS: '0',
      SHUTDOWN_REQUEST_WAIT_MS: '1000',
      SHUTDOWN_TIMEOUT_MS: '1000',
    });
    expect(timings).toEqual({ drainDelayMs: 0, requestWaitMs: 1000, timeoutMs: 9000 });
    expect(warnings).toEqual([
      'SHUTDOWN_TIMEOUT_MS=1000 is lower than the sum of the shutdown steps\' bounds (9000); using 9000',
    ]);
  });

  it('a ceiling equal to the sum is kept', () => {
    const { timings, warnings } = shutdownTimings({
      SHUTDOWN_DRAIN_DELAY_MS: '0',
      SHUTDOWN_REQUEST_WAIT_MS: '1000',
      SHUTDOWN_TIMEOUT_MS: '9000',
    });
    expect(timings.timeoutMs).toBe(9000);
    expect(warnings).toEqual([]);
  });

  it('longer delays can raise the default ceiling too (said so in the warning)', () => {
    const { timings, warnings } = shutdownTimings({ SHUTDOWN_DRAIN_DELAY_MS: '20000' });
    expect(timings).toEqual({ drainDelayMs: 20000, requestWaitMs: 10000, timeoutMs: 38000 });
    expect(warnings).toEqual([
      'SHUTDOWN_TIMEOUT_MS=25000 (the default) is lower than the sum of the shutdown steps\' bounds (38000); using 38000',
    ]);
  });

  it('the raised ceiling never passes setTimeout\'s maximum (said so in the warning, QA-S-2)', () => {
    const { timings, warnings } = shutdownTimings({ SHUTDOWN_REQUEST_WAIT_MS: String(MAX_TIMER_MS) });
    expect(timings.timeoutMs).toBe(MAX_TIMER_MS);
    expect(warnings).toEqual([
      `SHUTDOWN_TIMEOUT_MS=25000 (the default) is lower than the sum of the shutdown steps' bounds (${MAX_TIMER_MS + 13000}); `
      + `using ${MAX_TIMER_MS}, the largest timer delay`,
    ]);
    // Already at the maximum: nothing to raise, no warning.
    const atMax = shutdownTimings({ SHUTDOWN_REQUEST_WAIT_MS: String(MAX_TIMER_MS), SHUTDOWN_TIMEOUT_MS: String(MAX_TIMER_MS) });
    expect(atMax.timings.timeoutMs).toBe(MAX_TIMER_MS);
    expect(atMax.warnings).toEqual([]);
  });

  it('an invalid value and a raised ceiling: two warnings', () => {
    const { timings, warnings } = shutdownTimings({
      SHUTDOWN_DRAIN_DELAY_MS: '0',
      SHUTDOWN_REQUEST_WAIT_MS: '-1',
      SHUTDOWN_TIMEOUT_MS: '1000',
    });
    expect(timings).toEqual({ drainDelayMs: 0, requestWaitMs: 10000, timeoutMs: 18000 });
    expect(warnings).toHaveLength(2);
  });

  it('reads process.env when called without an argument', () => {
    const saved = process.env.SHUTDOWN_REQUEST_WAIT_MS;
    process.env.SHUTDOWN_REQUEST_WAIT_MS = '1234';
    try {
      expect(shutdownTimings().timings.requestWaitMs).toBe(1234);
    } finally {
      if (saved === undefined) delete process.env.SHUTDOWN_REQUEST_WAIT_MS;
      else process.env.SHUTDOWN_REQUEST_WAIT_MS = saved;
    }
  });
});
