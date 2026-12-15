# DevRadar: retry the first MongoDB connection at startup (follow-up F-5, before multi-instance PR5 and PR6)

Status: decided (user decisions of 2026-12-15 in section 8), implemented on branch `fix/startup-mongo-retry`. Owner: PO. Implements: DEV. Depends on: nothing. Precedes: PR5 (`08-health-endpoint-spec.md`) and PR6 (`09-graceful-shutdown-spec.md`), which need no change beyond the cross-references in section 6.

## 1. Problem

`dev/backend/src/index.js:26` calls `mongoose.connect(process.env.MONGO_URI)` with no `await` and no `catch`. If the first connection fails, the rejection is unhandled and Node exits with code 1. Measured on 2026-12-15 against the real backend and a local mongod 7.0:

| Situation | Today |
|---|---|
| MongoDB unreachable at start | `Server listening on port N` is printed, then exit 1 after about 31 s (`MongooseServerSelectionError`, the driver's 30 s `serverSelectionTimeoutMS`) |
| MongoDB comes up 10 s after the backend | Connects fine (inside the 30 s window) |
| MongoDB stopped for 45 s after a successful first connection | The backend stays up and recovers (driver reconnect; the bus logs one "tailing failed, re-opening" warning) |
| Bad credentials (`MongoServerError: Authentication failed.`) | Exit 1 within about 1 s |
| Unresolvable `mongodb+srv://` SRV record (`querySrv ENOTFOUND`) | Exit 1 within about 1 s |
| Unresolvable plain `mongodb://` host | Exit 1 after about 30 s |

So the process survives a MongoDB outage once it is up, but dies if MongoDB is down for more than about 30 s at start. That is exactly the situation of a rolling deploy, a host reboot, or a whole stack coming up together: every instance exits, the supervisor restarts it, and the full error dump goes to the log (it contains the MongoDB `host:port`, deploy guide section 12, "Log contents"). The deploy guide documents the crash (section 2 `MONGO_URI` row, section 9, rolling-deploy check 6, section 12 fatal row, section 14 note).

Facts the design relies on (read in the code, mongoose 9.12.0, driver 7.8.0; rechecked against the lockfile's mongoose 9.13.2 and driver 7.9.1 when implementing):
- After a failed `openUri`, mongoose sets `readyState` back to disconnected, so a second `mongoose.connect(uri)` is accepted (`connection.js` `openUri`: the early return is only for connecting/connected).
- `Model.init()` (used by `Dev.init()`, `AuthOneTime.init()`, `RateLimit.init()`, `AccountLease.init()`) waits on `conn._waitForConnect(true)`: no timeout, released when a connection opens, not rejected by a failed attempt. So the index builds in `index.js` stay pending across failed attempts and run once connected.
- `bufferCommands` is on (default) and `bufferTimeoutMS` is 10000 (default, no override in `src/`). While not connected, an operation waits up to 10 s, then fails with `MongooseError: Operation '<coll>.<op>()' buffering timed out after 10000ms`. That is not a typed error, so the global handler answers 500 `internal_error`. With the decided order (rule 7) no request can arrive before the first connection; this only matters for later outages, as today.
- `devEventBus.start()` already waits for the connection's `connected` event (`connected()` loop), and `app.js` calls it on `listening`. With the decided order, `listening` comes after the connection, so the bus finds it open at once. The bus needs no change.

## 2. Decided behaviour

**Where.** A small helper, `src/utils/connectWithRetry.js`, takes `{ uri, connect, sleep, random, log, backoff }`, all injectable so tests run it with fake timers and a fake `connect`. `index.js` calls it in place of the bare `mongoose.connect(...)` and calls `server.listen(...)` only once it resolves. `createApp`, `createServer` and the server context are not touched, so the test harnesses behave as before (they connect and listen themselves). The helper only wraps the first connection. After the first success the driver's own reconnection takes over, as today.

**Rules**

1. **Which errors are retried (transient).** An error is retried if its `name` is `MongooseServerSelectionError`, `MongoServerSelectionError`, `MongoNetworkError` or `MongoNetworkTimeoutError`, or if its `code` is a network or DNS code (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ESERVFAIL`, `ECANCELLED`). That covers unreachable, DNS (a plain `mongodb://` host, and a `mongodb+srv://` SRV lookup, which fails in about 1 s) and server selection. Only `Error` instances qualify.
2. **Which errors exit at once (fatal).** Everything else: `MongoServerError` of any code (including 18 `AuthenticationFailed` and 13 `Unauthorized`: bad credentials), `MongoParseError`, `MongoAPIError` and its subclasses (invalid or missing URI options or credentials, auth mechanism errors), a plain `MongooseError` (wrong argument type), and any unknown error. One error line (rule 6), then `process.exit(1)`, **before the server ever listens**: the same outcome as today, but fast, with no stack dump. Unknown means fatal on purpose: a bug is never hidden behind an endless retry loop.
3. **Attempts.** Unlimited for transient errors. No limit variable. The supervisor or orchestrator decides when to give up. An attempt itself can last up to the driver's 30 s server selection window, and MongoDB coming up inside that window connects on that same attempt (no retry, no log), exactly as today.
4. **Backoff** between failed attempts: exponential from 1 s, doubling, capped at 30 s, with equal jitter (`delay = d/2 + random * d/2`, where `d = min(30 s, 1 s * 2^(n-1))`). A fast failure (DNS, about 1 s) therefore retries after about 1, 2, 4, 8, 16, 30, 30 s. A slow one (30 s window) waits its backoff on top of the window. The first attempt is immediate. The timer must not run when connected and must not leak across attempts. The timer is not `unref`'d: while retrying, nothing else keeps the process alive (nothing listens yet); `process.exit()` ends the process regardless of it.
5. **No new environment variable.** The constants live in the helper, tests inject them. A test that needs short attempts uses the driver's own URI option (`?serverSelectionTimeoutMS=2000`), which works with no code.
6. **Logging.** Never the URI, credentials, host or error message, and never a stack: the driver's messages carry `host:port` or the SRV name, and some parse errors can echo URI parts. Only `error.name` and `error.code` (when present), each printed only if it is a plain identifier (else `unknown error`, or no code).
   - Per failed attempt, one `console.warn`: `MongoDB connection attempt <n> failed (<name>[, code <code>]); retrying in <s> s`.
   - On success after at least one failure, one `console.log`: `MongoDB connected after <n> attempts`. A first-try success logs nothing, as today.
   - On a fatal error, one `console.error`: `MongoDB connection failed, not retrying (<name>[, code <code>]). Check MONGO_URI and the credentials.`, then exit 1.
7. **Nothing listens until the first connection succeeds** (decided, question 3). `index.js` calls `server.listen(PORT)` only after `connectWithRetry` resolves, exactly once. What clients and operators see:
   - While not connected, the port is closed: a connection is refused, so a load balancer sees the instance as down, the same as an instance that is not running. No request reaches Express, so there is no 404/500 behaviour to describe.
   - `Server listening on port N` is printed after the connection, so it now means MongoDB is connected. It is preceded by `MongoDB connected after <n> attempts` when there was at least one failed attempt, and by nothing when the first attempt succeeded.
   - Once listening, requests work normally. A later MongoDB outage is handled as today (driver reconnect, 500 `internal_error` on MongoDB routes after the buffer or selection timeout, deploy guide section 11).
   - A rolling deploy waits for `Server listening` before checking the instance and adding it back (deploy guide section 10). With PR5, `/healthz` and `/readyz` answer only once listening, so only after the first connection (section 6, `08` cross-reference).
8. **Index builds and the bus start.** Unchanged code, new order around them. `Dev.init()` and the TTL inits are started before the first attempt, as before; they wait for the connection (see section 1) and run once, after the first success, however many attempts it took. The bus starts on `listening` (`app.js`), which now comes after the connection: it finds the connection open, creates `dev_events` capped if needed, inserts its start marker and tails. Only events after that marker are delivered, as today. `listen` is called exactly once (one `.then` of the helper's promise), so the bus starts once. The "Could not build the Dev indexes" lines can still appear (duplicate logins), unrelated to this change.
9. **Signals while retrying.** There is no handler today, and this spec adds none: SIGTERM/SIGINT kill the process at once, which is acceptable here (nothing is held yet: no lease, no socket, no listener). Graceful shutdown stays in PR6. PR6 must also cope with a signal before the first connection, which is now also before listening: nothing to drain (section 6).
10. **No change to** `legacy-devs.js` (its own connection, `serverSelectionTimeoutMS: 10000`, exits on failure by design), any API response, the lock order, the bus or the lease algorithms, or the mid-life reconnection behaviour.

## 3. User stories

- **US-1** As a deployer, I want a backend that is started before or together with MongoDB to wait for it instead of exiting, so a whole-stack start or a MongoDB restart during a deploy does not turn into a crash loop.
- **US-2** As an operator, I want a wrong password or malformed URI to stop the process at once with a clear line, so a misconfiguration is never mistaken for an outage.
- **US-3** As a security reviewer, I want the retry and failure logs to contain no connection string, credential or host, so logs can be shared.
- **US-4** As the author of PR5 and PR6, I want a defined startup order (connect, then listen), so readiness and shutdown can rely on it.

## 4. Acceptance criteria

**AC-1 Late MongoDB, whole startup**
Given `node dev/backend/src/index.js` started with a `MONGO_URI` pointing at a port with no mongod (`?serverSelectionTimeoutMS=2000`), when a mongod starts on that port more than one attempt later, then the process is still running, it logs one warn line per failed attempt, one `MongoDB connected after <n> attempts` line and only then one `Server listening on port N` line, the `devs` indexes (the partial unique `github_id` index and the case-insensitive login index) and the TTL indexes of `auth_one_time`, `rate_limits` and `account_leases` exist, the bus has inserted its start marker in `dev_events`, and a signed-in `GET /devs/me` answers normally.

**AC-2 First-try success is silent**
Given a reachable MongoDB, when the helper runs, then `connect` is called once, nothing is logged by the helper, and no timer is left pending.

**AC-3 Backoff schedule**
Given `connect` failing with a transient error n times, when the helper runs with fake timers and a fixed `random`, then the waits are `d/2 + random*d/2` with `d` = 1, 2, 4, 8, 16, 30, 30 s (cap), the first attempt is immediate, and the attempt number in each log line is right.

**AC-4 Classification**
Given each error, then these are retried: `MongooseServerSelectionError`, `MongoServerSelectionError`, `MongoNetworkError`, `MongoNetworkTimeoutError`, and an error with code `ENOTFOUND` (including the `querySrv` form), `EAI_AGAIN`, `ECONNREFUSED`, `ETIMEDOUT`. These are not (one call, rejects): `MongoServerError` code 18 and 13, `MongoParseError`, `MongoAPIError`, `MongoMissingCredentialsError`, a plain `MongooseError`, a plain `Error`, a non-error value.

**AC-5 Fatal exits fast, once, before listening**
Given a malformed `MONGO_URI` (e.g. `mongodb://`), when `index.js` runs as a child process, then it exits with code 1 within about 3 s, prints exactly one `MongoDB connection failed, not retrying (MongoParseError)` line, makes no second attempt, prints no stack, and never listens (no `Server listening` line). Given a fake `connect` that fails with `MongoServerError` code 18 (and, if practical, a real mongod started with auth and a wrong password), then the same holds with `(MongoServerError, code 18)`.

**AC-6 No leaks in logs**
Given a `MONGO_URI` containing a distinctive password, user and host (`mongodb://usr-9f3:pw-7q2x@host-4k1.invalid:27017/db`), when the process retries, fails fatally, or recovers, then neither stdout nor stderr contains the password, the user, the host name, the URI, `mongodb://`, an error message, or a stack trace. The only error text is the class name and code.

**AC-7 The port is closed until connected**
Given the process is retrying the first connection, when a client connects to `PORT`, then the connection is refused (nothing listens) and no `Server listening` line has been printed, and the process keeps retrying. Once MongoDB is up, the process listens with no restart and requests work normally (an unknown route answers the JSON 404, `GET /auth/me` without a token answers 401 `token_missing`).

**AC-8 Signals while retrying**
Given the process is retrying, when SIGTERM (and separately SIGINT) is sent, then it terminates within 1 s (default Node behaviour: no handler is installed by this change), leaving no child or temp artifact.

**AC-9 Reconnect after outage unchanged**
Given the first connection succeeded, when MongoDB stops and restarts, then the process neither exits nor re-runs the helper: the driver reconnects as today (no `connected after <n> attempts` line, no second `Server listening` line, the bus logs its own re-open warning).

**AC-10 Nothing else changes**
Given the existing backend Cucumber suites, web and mobile unit suites and the QA suites, then they pass unchanged. `createApp`, `createServer`, `serverContext.js`, `hooks.js` and the legacy CLI are not modified. A scenario run does not emit `MaxListenersExceededWarning` or an unhandled rejection after a helper run with several failed attempts.

## 5. How the tests prove it

- **Unit (`qa/backend-tests/unit/connectWithRetry.test.js`, plain Jest, fake timers and injected `connect`, `random`, `log`):** AC-2, AC-3, AC-4, the AC-5 fake-error case, and the log text of AC-6 (a fake error whose message contains the URI must not appear in the output).
- **Backend Cucumber, `qa/backend-tests/features/startup-retry.feature`** (`@startup-retry @regression`, AC-1 also `@smoke`; all real, no mock of the driver):
  - Child-process scenarios (`support/backend-process.js`): `spawn('node', ['dev/backend/src/index.js'])` with `PORT` and `MONGO_URI` on `127.0.0.1` (the harness rule: never `localhost`, BUG-013; a `-r` preload, `features/fixtures/startup/loopback-preload.js`, makes the host-less `listen` bind 127.0.0.1, as `support/loopback.js` does in-process). Pick a free port, build `MONGO_URI=mongodb://127.0.0.1:<p>/devradar_retry?serverSelectionTimeoutMS=2000`, wait for failed attempts, then `MongoMemoryServer.create({ instance: { port: <p> } })` and assert AC-1 (log lines and their order, indexes via a second client, marker in `dev_events`, a signed-in request through a minted token).
  - AC-5 (malformed URI, and a real wrong password against a MongoMemoryServer with access control), AC-6 (retry, fatal and recover paths), AC-7 (a TCP connect to `PORT` is refused while retrying, then the server answers), AC-8 and AC-9 use the same spawn helper and the scenario's MongoMemoryServer. AC-7 needs no 10 s wait any more (nothing listens, so nothing buffers).
  - AC-10's listener and rejection clause: a probe process (`features/fixtures/startup/retry-probe.js`) runs the helper with the real mongoose and driver for 15 failed attempts (a short injected backoff), then connects; it must exit by itself with code 0, print no process warning, and the `Dev.init()` it started before the first attempt must have built the indexes.
  - Each scenario kills its processes and stops its MongoDB in an After hook, whatever happened (no orphan process holding `PORT`).
- **No web or mobile scenarios.** Neither client sees this change.
- Slow path: the unreachable-for-30-s-then-retry case is not run end to end (30 s per attempt). The 2 s URI option makes the real retry path testable in seconds.

## 6. Docs to update (part of done)

- `dev/docs/07-deploy-guide.md`:
  - section 2, `MONGO_URI` row: replace "Any failure of the first connection makes it exit with code 1 ..." by the new rules (transient errors retried without limit with backoff, nothing listens meanwhile; bad credentials/malformed URI/unknown errors exit 1 within about a second);
  - section 9, startup order: connect (retrying), then listen; `Server listening on port N` now means MongoDB is connected; the port is closed until then; the supervisor note becomes "only needed for fatal errors";
  - section 10, rolling-deploy check 6: wait for `Server listening on port N` (retry warnings mean not connected yet, and the port is closed), then the existing `GET /auth/me` check;
  - section 12: the `Server listening` row (MongoDB connected), and the fatal row split into "retrying" (warn lines `MongoDB connection attempt <n> failed (...)`, plus `MongoDB connected after <n> attempts`) and "fatal" (`MongoDB connection failed, not retrying (...)`); remove the "full error dump ... host:port" item from the log-contents list;
  - section 11 (recovery): drop the exception "a failed first connection at startup";
  - section 14: replace the paragraph "Also noted while writing this guide ... crashes the process instead of retrying" by a row **F-5** (this spec, done), and in section 15 note what was and was not checked (no run against real Atlas or a real orchestrator).
- `CLAUDE.md`, backend section: one sentence that `index.js` connects with `connectWithRetry` (first connection retried, fatal errors exit 1) and listens only once connected.
- `dev/docs/00-architecture.md`: the startup order (connect with retry, then listen; index builds and bus wait for the connection), next to the existing startup notes.
- `dev/backend/.env.example`: no new variable. A comment on `MONGO_URI`: how the first connection is retried, and that the driver option `serverSelectionTimeoutMS` can go in the query string.
- `qa/docs/`: `01-requirements.md`, `02`/`03` scenarios and cases for AC-1 to AC-10, `04` tags, `05` if a bug is logged, `07` live report.
- `dev/docs/08-health-endpoint-spec.md` (cross-reference only): in rule 2d add "Since spec `10-startup-mongo-retry-spec.md`, `index.js` listens only after the first MongoDB connection succeeds, retrying until then: before that the port is closed, so neither `/healthz` nor `/readyz` answers. An orchestrator liveness probe therefore needs enough startup allowance (for example a Kubernetes `startupProbe`, or an initial delay) or it may restart an instance that is only waiting for MongoDB. Rule 2d still matters for later outages."
- `dev/docs/09-graceful-shutdown-spec.md` (cross-reference only): in section 2 rule 8 add "A signal while the first MongoDB connection is still being retried (`10-startup-mongo-retry-spec.md`) arrives before the server listens: there is nothing to drain, and the process just exits. The retry timer must not keep the process alive past exit (it is not `unref`'d, because it is what keeps the process alive while retrying; the exit path ends it by calling `process.exit`)."

## 7. Out of scope

- A new environment variable or a configurable attempt limit or backoff.
- Retrying fatal errors, or an authentication retry.
- A fast 503 `profile_busy`-style answer while not connected (moot: nothing listens then), changing `bufferTimeoutMS` or `bufferCommands`.
- The health endpoint (PR5), graceful shutdown (PR6), signal handlers, metrics.
- The legacy CLI's connection, `uncaughtException`/`unhandledRejection` handlers.
- Transient `MongoServerError` codes at connect (for example 91 `ShutdownInProgress`, 11600 `InterruptedAtShutdown`): those count as fatal here (rule 2). Adding them is a one-line follow-up if they show up in practice.

## 8. Questions for the user (decided 2026-12-15)

1. **Unlimited attempts or a cap.** Decided: unlimited, no variable (the default), so a MongoDB outage at deploy time never crashes the fleet. The accepted cost: a typo in a `mongodb://` hostname or in an SRV host retries forever instead of failing (visible in the warn lines, and the port stays closed).
2. **DNS errors (`ENOTFOUND`, `EAI_AGAIN`, SRV `querySrv`) retried.** Decided: yes (the default), since a DNS blip at deploy time is as transient as a closed port, and the warn line shows it.
3. **Listener up while not connected, or wait.** Decided: **wait** (changed from the proposed default of listening at once). `index.js` calls `server.listen(...)` only after the first MongoDB connection succeeds; until then the port refuses connections, so a load balancer sees the instance as down, and `Server listening on port N` is printed after connecting. Rules 7 and 8, AC-1, AC-5, AC-7 and the section 6 cross-references follow from it.
4. **Bad credentials fatal.** Decided: yes (the default): exit 1 within about a second, one clear line, before listening.
