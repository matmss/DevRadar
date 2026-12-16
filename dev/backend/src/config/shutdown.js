// Graceful shutdown timings (multi-instance PR6, dev/docs/09-graceful-shutdown-spec.md rule 9),
// read once at startup by index.js. Three variables, in milliseconds:
//   SHUTDOWN_DRAIN_DELAY_MS   5000   how long GET /readyz answers 503 before the listener closes, so a
//                                    load balancer that polls it stops routing first (SIGINT skips it)
//   SHUTDOWN_REQUEST_WAIT_MS  10000  how long requests in flight and running profile writes get to finish
//   SHUTDOWN_TIMEOUT_MS       25000  the hard ceiling of the whole sequence
// Unset or empty: the default. Anything else but a whole number of milliseconds from 0 to
// MAX_TIMER_MS (a negative number, a fraction, "abc", "5s") falls back to the default with one
// warning. SHUTDOWN_TIMEOUT_MS is never lower than the sum of every bound (the two above plus the
// fixed ones, FIXED_STEP_MS in shutdown.js): a lower value is raised to that sum, with a warning,
// but never past MAX_TIMER_MS (setTimeout's maximum; then the ceiling can cut the last steps short).
// The orchestrator's grace period (Kubernetes terminationGracePeriodSeconds, Docker's stop timeout)
// must be at least SHUTDOWN_TIMEOUT_MS plus a margin: 30 s with the defaults.

// The fixed per-step bounds of the sequence (spec section 2, steps 5 to 8): sockets, bus writes and
// lease hand-back, context close, MongoDB close.
const FIXED_STEP_MS = Object.freeze({
  socketsMs: 2000,
  busIdleMs: 2000,
  contextCloseMs: 2000,
  mongoCloseMs: 2000,
});

const DEFAULTS = Object.freeze({
  drainDelayMs: 5000,
  requestWaitMs: 10000,
  timeoutMs: 25000,
});

const VARIABLES = Object.freeze({
  drainDelayMs: 'SHUTDOWN_DRAIN_DELAY_MS',
  requestWaitMs: 'SHUTDOWN_REQUEST_WAIT_MS',
  timeoutMs: 'SHUTDOWN_TIMEOUT_MS',
});

// setTimeout's largest delay (2^31 - 1 ms, about 24.8 days): Node runs a longer one after 1 ms.
const MAX_TIMER_MS = 2147483647;

/**
 * @param {{ drainDelayMs: number, requestWaitMs: number }} timings
 * @param {typeof FIXED_STEP_MS} [fixed]
 * @returns {number} the sum of every step's bound
 */
function sumOfBounds({ drainDelayMs, requestWaitMs }, fixed = FIXED_STEP_MS) {
  return drainDelayMs + requestWaitMs + fixed.socketsMs + fixed.busIdleMs + fixed.contextCloseMs + fixed.mongoCloseMs;
}

/**
 * @param {Record<string, string | undefined>} [env] - process.env
 * @returns {{ timings: typeof DEFAULTS, warnings: string[] }} the timings to use, and one warning
 *   per variable that was not used as given (no value is echoed beyond 20 characters)
 */
function shutdownTimings(env = process.env) {
  const timings = { ...DEFAULTS };
  const warnings = [];
  for (const [name, variable] of Object.entries(VARIABLES)) {
    const value = env[variable];
    if (value === undefined || value === '') continue;
    const ms = /^\d{1,10}$/.test(value) ? Number(value) : NaN;
    if (!(ms >= 0 && ms <= MAX_TIMER_MS)) {
      const shown = JSON.stringify(String(value).slice(0, 20));
      warnings.push(
        `${variable}=${shown} is not a whole number of milliseconds from 0 to ${MAX_TIMER_MS}; `
        + `using the default, ${DEFAULTS[name]}`
      );
      continue;
    }
    timings[name] = ms;
  }
  // The ceiling is raised to the sum of the bounds, but never past setTimeout's maximum: Node runs
  // a longer delay after 1 ms, which would end every shutdown at once (QA-S-2). With such large
  // values the ceiling can then end the shutdown before every bound ran out.
  const minimum = sumOfBounds(timings);
  const raised = Math.min(minimum, MAX_TIMER_MS);
  if (timings.timeoutMs < raised) {
    const given = timings.timeoutMs === DEFAULTS.timeoutMs && !env[VARIABLES.timeoutMs] ? ' (the default)' : '';
    const capped = raised < minimum ? ', the largest timer delay' : '';
    warnings.push(
      `${VARIABLES.timeoutMs}=${timings.timeoutMs}${given} is lower than the sum of the shutdown steps' bounds `
      + `(${minimum}); using ${raised}${capped}`
    );
    timings.timeoutMs = raised;
  }
  return { timings, warnings };
}

module.exports = { shutdownTimings, sumOfBounds, DEFAULTS, FIXED_STEP_MS, VARIABLES, MAX_TIMER_MS };
