# DevRadar: graceful shutdown on SIGTERM/SIGINT (multi-instance PR6, follow-up F-2)

Status: decided (user decisions of 2026-12-16 in section 8), implemented on branch `feat/graceful-shutdown` (`dev/backend/src/shutdown.js`, `config/shutdown.js`). Owner: PO. Implements: DEV. Depends on: PR5 (`08-health-endpoint-spec.md`: `/readyz` and `context.beginDraining()`, merged) and the startup retry (`10-startup-mongo-retry-spec.md`, merged).

## 1. Problem

`index.js` registers no signal handler. A `SIGTERM` from a deploy, a scale-down or `docker stop` kills the process immediately: `server.on('close', ...)` (the only caller of `context.close()` in `app.js`) never runs.

- **Sockets:** open sockets are cut without warning.
- **Leases:** held leases are not released. Each one stays until it expires, up to 15 s, and during that time writes of those accounts wait for the 5 s acquire budget and then answer 503 `profile_busy` on the other instances.
- **Events:** bus events still queued are lost, so watchers on other instances miss the last push of a write whose answer already went out.
- **In-flight writes:** a request in flight may have done its database part with no answer.
- **Mongoose:** the connection is not closed.

The architecture doc already flags this ("A future graceful shutdown should stop taking requests first and wait (bounded) for running tasks, and only then release their leases"), as do `utils/accountLeases.js` ("A future graceful shutdown should first stop taking requests and wait (bounded) for running tasks, and only then release their leases") and `CLAUDE.md` ("a future graceful shutdown should wait for running tasks first"). That is a rolling-deploy cost on every release.

Current facts the design depends on:
- `context.close()` runs `Promise.all([bus.stop(), accountLeases.close()])`: the lease release can run before the bus publishes of the write have settled, so order matters.
- `createRealtime()` has no `close`. Its `attach()` returns Socket.io's `io` (`websocket.js`), but `app.js` (line 68) discards it, so nothing can close it today, and a plain `server.close()` never finishes while WebSocket connections stay open.
- `keyedQueue.size()` is the count of keys with a task queued or running. `bus.idle()` resolves when every queued publish has settled. `accountLeases.close()` is bounded by `closeTimeoutMs` (2 s) and `bus.stop()` by 2 s, even with MongoDB unreachable.
- The mobile client uses default socket.io-client reconnection with `transports: ['websocket']`. It only stops retrying on a `connect_error` raised by the server's handshake middleware (the auth codes and `subscription_invalid` alike): socket.io-client does not retry those (`dev/mobile/src/services/socket.js`). It also does not reconnect after a server-initiated `io server disconnect`.

## 2. Decided behaviour

**Where:** a new module (suggested `src/shutdown.js`) takes `{ server, context, mongoose, log, exit, signals, timings }` so tests can drive it in-process and replace `process.exit`. `index.js` wires it to `process.on('SIGTERM')` and `process.on('SIGINT')`. The test harnesses (`createServer`) do not install signal handlers.

**Sequence, on the first signal.** Each step has its own bound, and the whole has a hard ceiling.

| # | Step | Bound (env, default) |
|---|---|---|
| 0 | Log one line "Shutting down (SIGTERM)"; start the hard-ceiling timer | `SHUTDOWN_TIMEOUT_MS`, 25000 |
| 1 | `context.beginDraining()`: `/readyz` becomes 503. Listener still open, still serving every route | n/a |
| 2 | Wait so the load balancer sees step 1 | `SHUTDOWN_DRAIN_DELAY_MS`, 5000 (SIGINT skips it, rule 3) |
| 3 | `server.close()`: stop accepting connections; close idle keep-alive connections | n/a |
| 4 | Wait until no request is in flight and `writesByAccount.size() === 0` | `SHUTDOWN_REQUEST_WAIT_MS`, 10000 |
| 5 | Close the Socket.io hub: every socket is disconnected, `connections` emptied | 2 s (fixed) |
| 6 | `await bus.idle()` so every event of the finished writes is on the bus before any lease is released | 2 s (fixed, same as the lease `publishWaitMs`) |
| 7 | `await context.close()` (bus tailer stopped, bus writes drained, leases released, new ones refused) | existing 2 s + 2 s bounds, run in parallel as today |
| 8 | `mongoose.connection.close()` | 2 s (fixed) |
| 9 | Exit | code in rule 5 |

**Rules**

1. **Readiness first.** Step 1 happens before the listener closes, so a load balancer that polls `/readyz` stops routing before the first refused connection. New HTTP requests during step 2 are served normally, including writes.
2. **No wait is unbounded.** Every step has a bound. When a step's bound is hit, it logs one warn line (step name, no ids) (except step 5, section 8) and the sequence continues to the next step. The hard ceiling `SHUTDOWN_TIMEOUT_MS` ends the process regardless of step.
3. **Signals.** The first `SIGTERM` or `SIGINT` starts the sequence. `SIGINT` (interactive Ctrl-C, nodemon) skips the step-2 delay so development stays quick; its other steps are the same. Any later signal, of either type, while shutting down: log one line and exit at once with code 1, with no further waiting (the "second signal forces exit" rule). Receiving the same signal twice is therefore the force path.
4. **Open sockets.** Step 5 disconnects every socket after the listener is closed and after in-flight HTTP work has finished. To the client this is a transport close, so socket.io-client reconnects by itself (default behaviour, the mobile app sets no override), and the reconnect lands on another instance (this one no longer listens). This must be proven with a real `socket.io-client` (AC-7). An instance that kept a socket open after exit is a failure. The disconnect uses Socket.io's own close so the `disconnect` handlers in `websocket.js` empty `connections`. This requires a `close()` on the realtime hub (`createRealtime`), added by PR6.
5. **Exit code.** 0 if every step finished inside its bound. 1 if any bound was hit (except step 5, section 8), the hard ceiling fired, or a second signal arrived.
6. **Event order and leases.** Step 6 before step 7 is what fixes the parallel-close ordering: the last events of the writes that finished are published before their leases are released, so the next holder on another instance sees them in database order. Leases still held by tasks that outlived step 4 are released by step 7 and those tasks lose their lease early, the existing accepted behaviour; the warn line from step 4 says it happened.
7. **After close.** The lease module refuses new acquisitions with `ProfileBusyError` once closed (`accountLeases.close()`), which is why requests are waited for first. A write that somehow arrives after step 7 never gets a 5xx other than the existing `profile_busy` 503.
8. **MongoDB unreachable.** Steps 6 to 8 are individually bounded and the hard ceiling covers the rest, so a down MongoDB cannot make shutdown hang. The process exits 1. A signal while the first MongoDB connection is still being retried (`10-startup-mongo-retry-spec.md`) arrives before the server listens: there is nothing to drain, and the process just exits. PR6's handler aborts the retry (`index.js`'s `startup` AbortController, passed to `connectWithRetry` as `signal`, spec 10 rule 12): a pending wait ends at once, no further attempt starts, and `index.js` never calls `listen()` afterwards. The handler must not call `server.close()` on a server that never listened (`server.listening` is false; there is no connection or socket to close). The retry timer must not keep the process alive past exit (it is not `unref`'d, because it is what keeps the process alive while retrying; the abort clears it, and the exit path ends the process with `process.exit` anyway). An attempt in flight is not cancelled by the abort; the `mongoose.connection.close()` step (2 s bound) covers it.
9. **Configuration.** The three variables go in `.env.example`, with the rule that the orchestrator's grace period (Kubernetes `terminationGracePeriodSeconds`, Docker's stop timeout) must be at least `SHUTDOWN_TIMEOUT_MS` plus a margin (the sum of the defaults is about 23 s: 5 + 10 + 2 + 2 + 2 + 2; 25 s ceiling; recommend 30 s). An invalid or negative value falls back to the default with one startup warning, in the style of `config/auth.js`'s `Auth configuration warning:` lines. This differs from existing settings:
   - `config/auth.js` disables an invalid `MOBILE_APP_SCHEME` (with that warning) rather than falling back, and falls back silently for others (the default `GITHUB_CALLBACK_URL`; outside production, a random `JWT_SECRET`, warned at first use);
   - the rate-limit maxima fall back to their defaults silently.

   `SHUTDOWN_TIMEOUT_MS` is never lower than the sum of the other bounds, or it is raised to it with a warning.
10. **Logging.** One line per step start for the first and last (start, done) plus one warn per hit bound. No ids, tokens or request data.
11. **No change to** the lease, bus, queue or ownership algorithms, the lock order, the legacy CLI, or any API response.

## 3. User stories

- **US-1** As a deployer doing a rolling update, I want an instance to leave the pool and finish its work before it exits, so a release does not cut requests or sockets.
- **US-2** As a user with an open map, I want my live connection to move to another instance on its own, so I do not notice a deploy.
- **US-3** As an operator, I want shutdown to be bounded and forceable, so a stuck instance never blocks a deploy.
- **US-4** As a user writing my profile during a deploy, I want my write to be completed, announced and not left holding a lock, so other devs and instances stay consistent.

## 4. Acceptance criteria

**AC-1 Readiness fails before anything else**
Given a ready instance, when the first signal arrives, then within one drain step `GET /readyz` is 503, and while the drain delay lasts `GET /healthz` is 200, a `GET /devs/me` with a valid token still gets its normal answer, and the listener still accepts new connections.

**AC-2 In-flight write completes**
Given a `PUT /devs/me` held inside its account task (a test route in `beforeRoutes` that waits on a latch), when the signal arrives and then the latch is released within `SHUTDOWN_REQUEST_WAIT_MS`, then the client gets the normal 200 body, the `dev-updated` event reaches a matching socket on a second instance, the account's lease is stored free (`owner` null, watermark `lastEvent` set), and the process exits 0 only after all of that.

**AC-3 New connections refused after step 3**
Given the sequence is past step 3, when a new TCP connection to the port is attempted, then it is refused. No request is started after step 3. Idle keep-alive connections are closed.

**AC-4 Event published before the lease is released**
Given a write in flight at the signal, when it finishes, then its bus event (`dev_events`) is inserted before its lease's release (the lease release stores `lastEvent` that names it). A watcher on a third instance receives it in database order relative to the next write by the same account on another instance.

**AC-5 Request wait is bounded**
Given a request stuck beyond `SHUTDOWN_REQUEST_WAIT_MS`, when the bound elapses, then one warn line logs, shutdown continues to the next steps, the stuck task's lease is released by `context.close()`, and the exit code is 1.

**AC-6 Total bound**
Given any combination of stuck steps (including MongoDB unreachable), when `SHUTDOWN_TIMEOUT_MS` elapses, then the process exits with code 1 no later than that plus a small margin, without a hung handle.

**AC-7 Sockets move to another instance**
Given a real `socket.io-client` connected (websocket transport, valid token) to instance A with a second instance B up, when A shuts down, then the client sees `disconnect` with reason `transport close` (not `io server disconnect`), reconnects by itself, lands on B (A no longer listens), and then receives a `new-dev` push made through B. A's `connectionCount()` is 0 before A exits.

**AC-8 Second signal forces**
Given a shutdown stuck in any step, when a second signal (either type) arrives, then the process exits at once with code 1, one line logged, no further waiting.

**AC-9 SIGINT skips the drain delay, SIGTERM does not**
Given the delay is 5 s, when `SIGINT` is sent the sequence reaches step 3 without waiting for it, and when `SIGTERM` is sent the listener closes no sooner than the delay.

**AC-10 Clean exit code and state**
Given nothing in flight, when `SIGTERM` is sent to a real `node dev/backend/src/index.js` child process against a MongoMemoryServer, then it exits with code 0 within `SHUTDOWN_DRAIN_DELAY_MS` plus 5 s, no account lease is stored held, `dev_events` and the data are untouched, and the mongoose connection is closed (the mongod sees no lingering connection from it).

**AC-11 Idempotent and harness-safe**
Given `context.close()` already ran (as `hooks.js` does after every scenario) or the signal arrives twice before step 3 (and the second one forces, AC-8), then no step throws or runs twice. Calling the shutdown function directly in a test does not call the real `process.exit` (it is injected).

**AC-12 Config**
Given `SHUTDOWN_DRAIN_DELAY_MS=0`, then the delay is skipped. Given an invalid value (`abc`, `-1`), then the default is used and one startup warning is logged. Given `SHUTDOWN_TIMEOUT_MS` lower than the sum of the other bounds, then it is raised with a warning.

**AC-13 Nothing else changes**
Given the full existing backend, web and mobile unit suites and the QA suites, then they pass unchanged. No API response, event name, lock order, or lease timing changes. The legacy CLI is untouched.

## 5. How the tests prove it

- **Backend Cucumber, new `qa/backend-tests/features/graceful-shutdown.feature`** (`@multi-instance @regression`; AC-10 also `@smoke`).
  - **In-process steps (AC-1 to AC-9, AC-11, AC-12):** the shutdown module takes injected `exit`, `log`, `signals` and `timings` (short bounds, tens of ms), so the scenario drives it without killing the Cucumber process. The slow request uses `beforeRoutes` and a latch, in the style of the existing lease scenarios; "stuck beyond the bound" uses a latch that is never released.
  - **Two instances via `startTestInstance`:** AC-2 and AC-7 use B as the watcher and the reconnect target. The reconnect assertion uses a real `socket.io-client` with `transports: ['websocket']`, the same shape as the mobile client. AC-4 uses a third instance and the existing watermark steps.
  - **Child-process scenario (AC-6, AC-10):** `spawn('node', ['dev/backend/src/index.js'])` with `MONGO_URI` set to the scenario's MongoMemoryServer, `PORT` on 127.0.0.1, and a real `SIGTERM`/`SIGINT` via `child.kill`. For the MongoDB-unreachable case it uses a throwaway MongoMemoryServer that the test stops. It asserts exit code, elapsed time and log lines. This is the only way to prove `index.js` wires the handlers.
  - **After hook:** `hooks.js` already awaits every instance's `context.close()`, so the shutdown module's own close must be idempotent (AC-11) and the hook must not double-close.
- **Unit (`qa/backend-tests/unit/`):** the config parsing (AC-12) and the step sequencer (order, per-step bounds, second signal), with fake timers.
- **Web and mobile:** no change and no new tests. AC-7 is the proof for the mobile reconnect path at protocol level. A real-phone check of reconnect is "not verified" in the deploy guide, as the Origin/WebSocket check already is.

## 6. Docs to update (part of done)

- `dev/docs/07-deploy-guide.md`: replace the "no SIGTERM handler" statement and the 15 s lease cost in "Shutdown and rolling deploys". Add the three variables, the orchestrator grace-period rule, and the rolling-deploy checklist (readiness 503, wait, SIGTERM, wait for exit 0, start new, wait for `/readyz` 200).
- `CLAUDE.md`: a "Shutdown" sentence in the server-context paragraph and in the account-lease lifecycle description ("a future graceful shutdown" becomes the sequence), plus the three variables.
- `dev/docs/00-architecture.md`: Account leases "Lifecycle" (lines ~297-304) and Live push bus "Closing", the new `realtime.close()`.
- `dev/backend/src/utils/accountLeases.js` header comment ("a future graceful shutdown ...") and `index.js` header.
- `dev/backend/.env.example`: `SHUTDOWN_DRAIN_DELAY_MS`, `SHUTDOWN_REQUEST_WAIT_MS`, `SHUTDOWN_TIMEOUT_MS` with the defaults and the grace-period rule.
- `qa/docs/`: `01`, `02`/`03` (AC-1 to AC-13), `04` tags, `07` live report.

## 7. Out of scope

- Zero-downtime guarantees beyond the above: no connection draining protocol to clients, no server-pushed "reconnect elsewhere" event, no client changes (web has no socket, mobile reconnects by default).
- Handlers for `uncaughtException`, `unhandledRejection` or `SIGHUP`; nodemon's `SIGUSR2`.
- Changing the lease, bus, queue or ownership algorithms; fencing tokens; fixing the "a task still running at `close()` loses its lease early" case beyond the bounded wait above.
- Restart supervision, container or orchestrator configuration, and a `SIGTERM` for the legacy CLI.
- Persisting or replaying events that missed the bus (clients reconcile on their next search, as for every missed push).
- Exposing shutdown state on any route other than `/readyz` (PR5).

## 8. Questions for the user (defaults chosen, reversible)

**Decided 2026-12-16: the user took all three defaults.**

1. Drain delay **5 s**, request wait **10 s**, total ceiling **25 s** (`SHUTDOWN_DRAIN_DELAY_MS`, `SHUTDOWN_REQUEST_WAIT_MS`, `SHUTDOWN_TIMEOUT_MS`; orchestrator grace period 30 s).
2. Exit code **1** when a wait was cut short (a step's bound, the ceiling or a second signal), **0** when everything finished in time.
3. **SIGINT skips the drain delay**; SIGTERM waits it.

**Reconciled with the merged code (DEV, PR6).** The spec was written before PR5 and the startup retry merged. Where it and the code differ, the implementation follows the code, and these deviations and implementation notes apply:

- **Step 1 is `context.beginShutdown()`**, a new one-way context method: `beginDraining()` (PR5) plus a flag that stops `app.js`'s server `close` listener from calling `context.close()`. Without it, the server's `close` event (emitted once the last connection ends, typically right after step 5) would run `context.close()` before step 6 and release the leases ahead of their bus events, the very race rule 6 fixes. Outside a shutdown nothing changes: the harnesses still get `context.close()` on `close`.
- **Step 6 also waits for the lease hand-back** (`accountLeases.idle()`, new): every finished write's parked lease released with its watermark, after its bus publishes. `context.close()` releases parked leases without a watermark (`release(lease)` with no `lastEvent`), so `await bus.idle()` alone would fail AC-2 ("watermark `lastEvent` set") whenever the close came before the parked release. Leases of writes still running are not waited for (`context.close()` releases them, rule 6). The step's bound stays 2 s for both together.
- **Step 3 also sets `Connection: close`** on the last response not yet written of each connection, and on any request that still arrives on an open connection: Node keeps serving a busy keep-alive connection after `server.close()` (measured on Node 26), so without it a client could start new requests on it after step 3 (AC-3). After step 4 the connections that became idle are closed (`server.closeIdleConnections()`). Only the **last** response of a connection gets the header (QA-S-1): with HTTP/1.1 pipelining a later request on the connection is already being handled, and an earlier answer with `Connection: close` would make Node destroy the connection before the later one is written. A request pipelined after the listener closed takes the header over from the previous response, unless that one was already written (then the later request is handled but its answer is lost; not reachable with Node's HTTP client, which does not pipeline).
- **Step 4 counts API requests only**: Socket.io's own requests (its path, `/socket.io/`, e.g. HTTP long-polling, which can hang 25 s by design) are not waited for; step 5 ends them. A request counts until its handler **ended** the response (`writableEnded`) **and** the response closed (QA-S-3): a client that hangs up closes the response at once, while the handler (a rate-limit round trip, the login lookup before the write is queued) still runs and will write, take a lease and publish. When the client hung up first, the entry is dropped as soon as the handler ends the response (its `res.end` is wrapped then): the tracker runs from startup, so otherwise every such request would stay in memory until the process exits (QA-S-5).
- **Step 5** is `realtime.close()` (new: Socket.io's own `io.close()`, without waiting for its HTTP server part) and then waits until every WebSocket (upgraded) TCP connection has ended, so the closing handshake reaches the client before the exit and it sees `transport close`. Both within the 2 s bound. **Connections still open after the bound are destroyed and that does not count as cut short** (coordinator's decision for the user, 2026-12-16, reversible): a client that never answers the WebSocket close (a phone gone silent) would make ws wait 30 s, so exit 1 would be common in production although nothing is lost by dropping a dead client. One info line, `Shutdown: dropped N socket connection(s) still open after 2000 ms; continuing`. Steps 4, 6, 7 and 8 still count.
- **Step 7's bound is 2 s, armed before `context.close()` starts.** `context.close()` bounds its own parts at 2 s and reports nothing, so a close that needed its whole internal bound counts as cut short (exit 1).
- **Steps without a wait (1 and 3) have no bound**; the drain delay is a plain wait (never "cut short", except by the ceiling or a second signal).
- **Before the first MongoDB connection** (rule 8): the handler aborts `index.js`'s `startup` controller, skips steps 2 to 6 (the server never listened), and runs 7 and 8. `mongoose.connection.close()` alone waits for a connection attempt in flight to end (up to `serverSelectionTimeoutMS`, 30 s by default), which during an outage is the usual case. So step 8, **only before the server ever listened** and only with an attempt in flight (`readyState` 2), first force-closes the driver's client (`getClient().close(true)`): the attempt rejects at once (`MongoTopologyClosedError`, reported by `connectWithRetry` as its abort, since the startup controller is aborted), and the exit code is 0 (QA-S-4). A signal in the backoff wait exits 0 within milliseconds, as before.
- **Index builds** (`Dev.init()` and the TTL inits in `index.js`) cut short by step 8 closing the connection are not logged as errors while a shutdown is under way (the next start builds them again).
- **Logging** (rule 10), exact lines: `Shutting down (SIGTERM)`; per hit bound `Shutdown: <what> after N ms; continuing` (or `... took N ms or more`, `... did not close within N ms`); for step 5 the info line `Shutdown: dropped N socket connection(s) still open after 2000 ms; continuing` instead; a failing step `Shutdown: the <step> step failed (<ErrorClass>); continuing` (class only, never the message); `Shutdown: not done after N ms (SHUTDOWN_TIMEOUT_MS); exiting with code 1`; `Shutdown: second signal (SIGINT); exiting now with code 1`; `Shutdown complete; exiting with code N`. PR5's `Readiness: not ready (draining), GET /readyz answers 503` warn line also appears, once, on the first probe after step 1.
- **Configuration** (rule 9): a value is valid if it is a whole number of milliseconds from 0 to 2147483647 (`setTimeout`'s maximum; Node would run a longer delay after 1 ms); empty is the same as unset. Warnings read `Shutdown configuration warning: <VARIABLE>="<value>" is not a whole number of milliseconds from 0 to 2147483647; using the default, N` and `Shutdown configuration warning: SHUTDOWN_TIMEOUT_MS=N is lower than the sum of the shutdown steps' bounds (M); using M`. The sum is `SHUTDOWN_DRAIN_DELAY_MS + SHUTDOWN_REQUEST_WAIT_MS + 8000` (steps 5 to 8, 2 s each), also for SIGINT. **The raised ceiling never passes 2147483647** (QA-S-2): with such large values the sum can exceed it, and a longer timer would end every shutdown 1 ms after the signal; the warning then ends `using 2147483647, the largest timer delay`, and the ceiling can cut the last steps short.
- **AC-2** holds the write with the existing test seam (the next `Dev.findOneAndUpdate` waits on a latch, inside the account task), not a `beforeRoutes` route: same effect on a real `PUT /devs/me`.
- **AC-13**: one existing scenario changed by design: `startup-retry.feature`'s "SIGTERM/SIGINT while the first connection is retried" expected the process to be killed by the signal (no handler, spec 10 rule 9); it now expects exit code 0 within 1 s (rule 8 above).
- **Tags**: the in-process scenarios are `@multi-instance`; the child-process ones are `@backend-process` (they reuse `startup-retry.feature`'s process steps and hooks), not `@multi-instance`.

The questions as asked:

1. **Timings.** Defaults: drain delay 5 s, request wait 10 s, total 25 s. They assume a load balancer that polls `/readyz` at least every 2 to 3 s and an orchestrator grace period of 30 s. Default: use them. Say if your platform's probe interval or grace period differs.
2. **Exit code when a wait was cut short.** Default: 1, so a deploy log shows it was not clean. The alternative is always 0 after the sequence finishes. Default: 1.
3. **SIGINT skips the drain delay.** Default: yes, so Ctrl-C in development (also under nodemon) stays quick. nodemon's own restarts send `SIGUSR2` (nodemon 3's default; `dev/backend` has no nodemon config), which this spec does not handle (section 7), so they are unaffected either way. The alternative is the same sequence for both signals. Default: skip.
