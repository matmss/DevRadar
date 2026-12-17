// Graceful shutdown on SIGTERM/SIGINT (multi-instance PR6, spec dev/docs/09-graceful-shutdown-spec.md,
// user decisions of 2026-12-16). index.js installs it on `process`; the test harnesses (createServer)
// install nothing, and tests drive it with an emitter of their own and an injected `exit`.
//
// On the first SIGTERM or SIGINT, one line ("Shutting down (SIGTERM)"), the hard ceiling starts
// (`timeoutMs`, SHUTDOWN_TIMEOUT_MS), and then, each step bounded:
//   1  context.beginShutdown(): GET /readyz answers 503 from now on (draining, PR5); the listener
//      stays open and every route is served as before, writes included. The HTTP server's `close`
//      event no longer closes the context (app.js): step 7 does, in order.
//   2  wait `drainDelayMs` (SHUTDOWN_DRAIN_DELAY_MS, 5 s) so a load balancer polling /readyz stops
//      routing here before the first refused connection. SIGINT (Ctrl-C, nodemon) skips it.
//   3  server.close(): the listener closes (new connections are refused) and idle keep-alive
//      connections are closed. The last response still to be written on each connection gets
//      `Connection: close`, so the connection ends with it and the client sends no further request
//      on it; a request pipelined behind it takes the header over, so both are answered (QA-S-1).
//   4  wait until no API request is in flight (Socket.io's own requests aside; a request counts
//      until its handler ended the response, even if the client hung up first, QA-S-3) and no
//      account has a write queued or running (`writesByAccount.size() === 0`), at most
//      `requestWaitMs` (SHUTDOWN_REQUEST_WAIT_MS, 10 s); then close the connections that became idle.
//   5  realtime.close(): every socket is disconnected (`connections` emptied) with a transport
//      close, so socket.io-client reconnects by itself, to another instance; then wait for their
//      TCP connections to end, at most 2 s. Connections still open then (a client that never
//      answers the WebSocket close) are destroyed, with one info line: nothing is lost by dropping
//      them, so this does not count as cut short.
//   6  wait for the bus to be idle (every queued publish settled) and for the account leases to be
//      idle (every finished write's lease handed back with its watermark, after its publishes), so
//      the next holder on another instance sees the events in database order. At most 2 s.
//   7  context.close(): bus tailer stopped, bus writes drained, leases still held released (a task
//      that outlived step 4 loses its lease early), new ones refused. Bounded by its own 2 s; at
//      most 2 s here too.
//   8  mongoose.connection.close(), at most 2 s.
//   9  exit: 0 if every step finished inside its bound, 1 otherwise ("Shutdown complete; exiting
//      with code N").
// A step whose bound is hit, or which fails, logs one warn line (the step only, no id, token,
// request data or error message) and the sequence goes on. The ceiling, or a second signal of
// either kind, exits with code 1 at once (one line). The sum of the bounds is drainDelayMs +
// requestWaitMs + 8 s; config/shutdown.js keeps the ceiling at least that (at most setTimeout's
// maximum).
//
// Before the first MongoDB connection (index.js retries it, dev/docs/10-startup-mongo-retry-spec.md)
// the server has never listened: the signal aborts the retry (`startup`, so index.js never calls
// listen()), steps 1 to 6 have nothing to do, and steps 7 and 8 run. An attempt in flight is ended
// by force-closing the driver's client (QA-S-4), so the exit is 0 at once.
//
// Nothing here changes the lease, bus, queue or ownership algorithms, or any API response.
const { FIXED_STEP_MS, DEFAULTS } = require('./config/shutdown');

const POLL_MS = 10;
const SIGNALS = ['SIGTERM', 'SIGINT'];

/**
 * @typedef {{ drainDelayMs: number, requestWaitMs: number, timeoutMs: number, socketsMs: number,
 *   busIdleMs: number, contextCloseMs: number, mongoCloseMs: number }} ShutdownTimings
 * @typedef {{ name: string, outcome: 'done' | 'cut_short' | 'failed' | 'skipped' | 'running',
 *   startedAt: number, endedAt: number | null }} StepRecord
 * @typedef {{
 *   begin: (signal: string) => void,
 *   done: () => Promise<number>,
 *   status: () => { signal: string | null, state: 'idle' | 'running' | 'exited', step: string | null,
 *     steps: StepRecord[], exitCode: number | null, requestsInFlight: number, upgradedSockets: number },
 *   dispose: () => void,
 * }} Shutdown
 */

/**
 * @param {{
 *   server: import('http').Server,
 *   context: import('./serverContext').ServerContext,
 *   mongoose?: { connection: { close: () => Promise<unknown> } },
 *   startup?: AbortController | null,
 *   signals?: import('events').EventEmitter | null,
 *   exit?: (code: number) => void,
 *   log?: { info: (line: string) => void, warn: (line: string) => void },
 *   timings?: Partial<ShutdownTimings>,
 *   now?: () => number,
 * }} options
 *   `server`, `context`: createServer()'s. `mongoose`: whose connection step 8 closes (default: the
 *   backend's mongoose). `startup`: index.js's first-connection retry controller, aborted on the
 *   first signal. `signals`: where the SIGTERM and SIGINT handlers go (index.js: `process`; none by
 *   default). `exit`: default process.exit. `log`: default console.log / console.warn. `timings`:
 *   the three of config/shutdown.js, plus the fixed step bounds (tests shorten them).
 * @returns {Shutdown}
 */
function createShutdown({
  server,
  context,
  mongoose = require('mongoose'),
  startup = null,
  signals = null,
  exit = (code) => process.exit(code),
  log = { info: (line) => console.log(line), warn: (line) => console.warn(line) },
  timings = {},
  now = () => Date.now(),
}) {
  const t = { ...DEFAULTS, ...FIXED_STEP_MS, ...timings };
  let signal = null;
  let state = 'idle';
  let currentStep = null;
  let exitCode = null;
  let clean = true;
  let listenerClosed = false;
  let ceiling = null;
  /** @type {StepRecord[]} */
  const steps = [];
  /** @type {Set<() => void>} wake every pending wait when the process exits */
  const wakers = new Set();
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });

  // --- What is in flight --------------------------------------------------------------------------

  /**
   * API requests in flight, by their response, with their connection and whether the response
   * closed. A request counts until its handler ended the response (`writableEnded`) AND the
   * response closed: a client that hangs up closes the response at once, while the handler (a
   * rate-limit round trip, a login lookup before the write is queued) still runs and will write
   * (QA-S-3).
   * @type {Map<import('http').ServerResponse, { socket: object | undefined, closed: boolean }>}
   */
  const responses = new Map();
  /** @type {WeakMap<object, import('http').ServerResponse>} the latest response of each connection */
  const lastOnSocket = new WeakMap();
  /** @type {Set<import('net').Socket>} WebSocket (upgraded) connections still open */
  const upgraded = new Set();

  /** Drops the requests that are answered (ended) and closed; returns how many are left. */
  function requestsInFlight() {
    responses.forEach((entry, res) => {
      if (entry.closed && res.writableEnded) responses.delete(res);
    });
    return responses.size;
  }

  /** Tracks an API request until its handler ended its response and the response closed. */
  function onRequest(req, res) {
    if (context.realtime.ownsRequest(req)) return;
    const socket = req.socket;
    const entry = { socket, closed: false };
    responses.set(res, entry);
    const previous = socket ? lastOnSocket.get(socket) : undefined;
    if (socket) lastOnSocket.set(socket, res);
    if (listenerClosed) {
      // Pipelined behind a response that would have closed the connection: that one keeps it
      // open, this one (now the last) closes it, so both answers are written (QA-S-1).
      if (previous && previous !== res && !previous.headersSent) previous.removeHeader('Connection');
      closeAfter(res);
    }
    res.once('close', () => {
      entry.closed = true;
      if (res.writableEnded) {
        responses.delete(res);
        return;
      }
      // The client hung up first: the request still counts (step 4) until its handler ends the
      // response, and is dropped then. Nothing else would remove it outside a shutdown, and this
      // tracker runs from startup: it would keep every such request (headers, token, body) until
      // the process exits (QA-S-5).
      const end = res.end;
      res.end = function endAfterHangUp(...args) {
        res.end = end;
        try {
          return end.apply(this, args);
        } finally {
          responses.delete(res);
        }
      };
    });
  }

  function onUpgrade(req, socket) {
    upgraded.add(socket);
    socket.once('close', () => { upgraded.delete(socket); });
  }

  /** @param {import('http').ServerResponse} res */
  function closeAfter(res) {
    if (!res.headersSent) res.setHeader('Connection', 'close');
  }

  /**
   * `Connection: close` on the last response of each connection only: with HTTP/1.1 pipelining a
   * later request on the same connection is already being handled, and an earlier answer with
   * `Connection: close` would make Node destroy the connection before the later one is written.
   */
  function closeConnectionsAfterTheirLastAnswer() {
    responses.forEach((entry, res) => {
      if (!entry.socket || lastOnSocket.get(entry.socket) === res) closeAfter(res);
    });
  }

  // First, so they see every request and upgrade before Socket.io's and Express's listeners.
  server.prependListener('request', onRequest);
  server.prependListener('upgrade', onUpgrade);

  // --- Waiting --------------------------------------------------------------------------------------

  /**
   * @param {number} ms
   * @returns {Promise<boolean>} true after `ms`; false if the process exited first
   */
  function sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(true), ms);
      function finish(slept) {
        clearTimeout(timer);
        wakers.delete(wake);
        resolve(slept);
      }
      function wake() { finish(false); }
      wakers.add(wake);
    });
  }

  /**
   * @param {() => boolean} condition
   * @returns {Promise<void>} once `condition()` holds (polled every POLL_MS); never settles otherwise
   */
  function until(condition) {
    return (async () => {
      while (!condition()) {
        if (!(await sleep(POLL_MS))) return;
      }
    })();
  }

  /**
   * Runs one step, at most `ms`. Its bound's timer is armed before the step starts, so a step
   * that is itself bounded by the same time (context.close()) counts as cut short when it needed
   * all of it.
   * @param {string} name
   * @param {number} ms
   * @param {string | null} warning - the warn line's text when the bound is hit
   * @param {() => unknown} run
   * @param {() => void} [onBound] - when given, called once the bound is hit instead of the warn
   *   line: it ends what is left (step 5 drops dead sockets), and the step counts as done
   * @returns {Promise<void>}
   */
  async function step(name, ms, warning, run, onBound) {
    const record = { name, outcome: 'running', startedAt: now(), endedAt: null };
    steps.push(record);
    currentStep = name;
    const bound = sleep(ms).then((slept) => (slept ? 'cut_short' : 'exited'));
    let outcome;
    try {
      outcome = await Promise.race([Promise.resolve().then(run).then(() => 'done'), bound]);
    } catch (err) {
      outcome = 'failed';
      clean = false;
      if (exitCode === null) log.warn(`Shutdown: the ${name} step failed (${errorClass(err)}); continuing`);
    }
    // Ends the bound's timer, or the step's own polling (until()) when the bound ended it first:
    // nothing of a settled step keeps a timer. Only this step's waits are pending here.
    [...wakers].forEach((wake) => wake());
    if (outcome === 'cut_short' && onBound) {
      try {
        onBound();
        outcome = 'done';
      } catch (err) {
        outcome = 'failed';
        clean = false;
        if (exitCode === null) log.warn(`Shutdown: the ${name} step failed (${errorClass(err)}); continuing`);
      }
    }
    if (outcome === 'cut_short') {
      clean = false;
      if (exitCode === null) log.warn(`Shutdown: ${warning}; continuing`);
    }
    record.outcome = outcome === 'exited' ? 'cut_short' : outcome;
    record.endedAt = now();
  }

  /**
   * Records a step that runs at once (no wait, so no bound).
   * @param {string} name
   * @param {'done' | 'skipped'} outcome
   * @param {() => void} [run]
   */
  function instant(name, outcome, run) {
    const startedAt = now();
    currentStep = name;
    if (run) run();
    steps.push({ name, outcome, startedAt, endedAt: now() });
  }

  /** @param {unknown} err @returns {string} the error's class only (never its message: URIs, ids) */
  function errorClass(err) {
    const name = err && typeof err === 'object' && typeof err.name === 'string' ? err.name : typeof err;
    return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error';
  }

  // --- The sequence ----------------------------------------------------------------------------------

  /**
   * Exits once (the first of: the sequence's end, the ceiling, a second signal).
   * @param {number} code
   * @param {string} line
   * @param {'info' | 'warn'} level
   */
  function exitWith(code, line, level) {
    if (exitCode !== null) return;
    exitCode = code;
    state = 'exited';
    clearTimeout(ceiling);
    [...wakers].forEach((wake) => wake());
    log[level](line);
    resolveDone(code);
    exit(code);
  }

  /**
   * Step 8. `connection.close()` waits for a connection attempt in flight to end (up to
   * serverSelectionTimeoutMS, 30 s by default). Before the server ever listened nothing is
   * connected or held, so an attempt in flight (readyState 2, "connecting") is ended at once by
   * force-closing the driver's client: the attempt rejects (MongoTopologyClosedError), which
   * connectWithRetry reports as its abort, since the startup controller was aborted (QA-S-4).
   * @param {boolean} listened
   */
  async function closeMongo(listened) {
    const { connection } = mongoose;
    if (!listened && connection.readyState === 2 && typeof connection.getClient === 'function') {
      const client = connection.getClient();
      if (client && typeof client.close === 'function') await client.close(true);
    }
    await connection.close();
  }

  async function run() {
    const listened = server.listening;
    if (startup) startup.abort();

    instant('readiness', 'done', () => context.beginShutdown());
    if (listened) {
      if (signal === 'SIGINT' || t.drainDelayMs === 0) {
        instant('drain delay', 'skipped');
      } else {
        const record = { name: 'drain delay', outcome: 'running', startedAt: now(), endedAt: null };
        steps.push(record);
        currentStep = record.name;
        const slept = await sleep(t.drainDelayMs);
        record.outcome = slept ? 'done' : 'cut_short'; // woken: the process exited meanwhile
        record.endedAt = now();
      }
      if (exitCode !== null) return;

      instant('listener', 'done', () => {
        listenerClosed = true;
        server.close();
        closeConnectionsAfterTheirLastAnswer();
      });

      await step(
        'requests',
        t.requestWaitMs,
        `requests or profile writes still running after ${t.requestWaitMs} ms (their account leases are released next)`,
        () => until(() => requestsInFlight() === 0 && context.writesByAccount.size() === 0)
      );
      if (exitCode !== null) return;
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();

      // A client that never answers the WebSocket close (a phone gone silent: ws would wait 30 s)
      // is dropped after the bound; nothing is lost by that, so it does not make the exit code 1.
      await step('sockets', t.socketsMs, null, async () => {
        await context.realtime.close();
        await until(() => upgraded.size === 0);
      }, () => {
        const count = upgraded.size;
        upgraded.forEach((socket) => socket.destroy());
        upgraded.clear();
        if (count > 0) {
          log.info(`Shutdown: dropped ${count} socket connection(s) still open after ${t.socketsMs} ms; continuing`);
        }
      });
      if (exitCode !== null) return;

      await step(
        'bus',
        t.busIdleMs,
        `live events or account lease hand-backs still pending after ${t.busIdleMs} ms`,
        () => Promise.all([context.bus.idle(), context.accountLeases.idle()])
      );
      if (exitCode !== null) return;
    }

    await step('context', t.contextCloseMs, `closing the bus and account leases took ${t.contextCloseMs} ms or more`, () => context.close());
    if (exitCode !== null) return;

    await step('mongodb', t.mongoCloseMs, `the MongoDB connection did not close within ${t.mongoCloseMs} ms`, () => closeMongo(listened));
    if (exitCode !== null) return;

    const code = clean ? 0 : 1;
    exitWith(code, `Shutdown complete; exiting with code ${code}`, 'info');
  }

  /**
   * Starts the sequence on the first signal; any later one exits at once with code 1.
   * @param {string} name - 'SIGTERM' or 'SIGINT'
   */
  function begin(name) {
    if (exitCode !== null) return;
    if (state === 'running') {
      exitWith(1, `Shutdown: second signal (${name}); exiting now with code 1`, 'warn');
      return;
    }
    signal = name;
    state = 'running';
    log.info(`Shutting down (${name})`);
    ceiling = setTimeout(() => {
      exitWith(1, `Shutdown: not done after ${t.timeoutMs} ms (SHUTDOWN_TIMEOUT_MS); exiting with code 1`, 'warn');
    }, t.timeoutMs);
    run().catch((err) => {
      // Every step catches its own errors; this is a last resort, so the process still exits.
      exitWith(1, `Shutdown: failed (${errorClass(err)}); exiting with code 1`, 'warn');
    });
  }

  const handlers = SIGNALS.map((name) => [name, () => begin(name)]);
  if (signals) handlers.forEach(([name, handler]) => signals.on(name, handler));

  return {
    begin,
    /** @returns {Promise<number>} the exit code, once exit was called */
    done: () => donePromise,
    status: () => ({
      signal,
      state,
      step: currentStep,
      steps: steps.map((record) => ({ ...record })),
      exitCode,
      requestsInFlight: requestsInFlight(),
      upgradedSockets: upgraded.size,
    }),
    /** Removes the signal handlers and the request/upgrade listeners (tests). */
    dispose() {
      if (signals) handlers.forEach(([name, handler]) => signals.removeListener(name, handler));
      server.removeListener('request', onRequest);
      server.removeListener('upgrade', onUpgrade);
    },
  };
}

module.exports = { createShutdown, SIGNALS };
