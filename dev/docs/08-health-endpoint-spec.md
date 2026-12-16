# DevRadar: liveness and readiness endpoints for load balancers (multi-instance PR5, follow-up F-1)

Status: decided (user decisions of 2026-12-16 in section 8). Owner: PO. Implements: DEV. Depends on: nothing. Required by: PR6 (`09-graceful-shutdown-spec.md`).

## 1. Problem

A load balancer in front of several instances cannot tell a healthy instance from a broken one. Today there is no health route at all: `routes.js` has only the dev routes and `/auth/*`, and everything else is the JSON 404. The workarounds in the deploy guide (`07-deploy-guide.md`, "Startup and health") are not real readiness checks. A route like `GET /devs` that answers 401 proves the process is up, not that MongoDB is reachable. `GET /auth/me`'s 401 does show that MongoDB answered (its rate limiter runs first), but every probe writes a rate-limit counter. Neither shows that the live push bus is tailing. An instance that has lost MongoDB fails closed with 500 on auth and rate-limit paths (`GET /auth/me` does one MongoDB round trip for its limiter) and would keep receiving traffic.

## 2. Decided behaviour

**Two endpoints, both `GET` (and `HEAD`, which Express gives for free), both public:**

| Route | Question it answers | Touches MongoDB? |
|---|---|---|
| `GET /healthz` (liveness) | Is this process alive and answering HTTP? | No |
| `GET /readyz` (readiness) | Should the load balancer send this instance traffic now? | Only the cached bounded check in rule 4 |

**Rules**

1. **Liveness** is 200 whenever the event loop answers. It never depends on MongoDB, the bus or the draining flag. A MongoDB outage must not make an orchestrator restart every instance, so liveness ignores it.
2. **Readiness is 200 only if all of these hold:**
   - a. The instance is not draining (rule 7).
   - b. The HTTP server is listening and `context.start()` has run. Before the bus starts, `bus.status().state` is `idle`.
   - c. The bus has reached `tailing` at least once since start. This is a start-up latch. The later brief re-opens of the cursor (backoff 100 ms to 5 s, `devEventBus.js`) must not flip readiness back and forth. The bus states `disabled` (a non-capped `dev_events`: local-only pushes) and `stopped` are not ready.
   - d. MongoDB is reachable: `mongoose.connection.readyState === 1` and the cached ping of rule 4 succeeded. Since spec `10-startup-mongo-retry-spec.md`, `index.js` listens only after the first MongoDB connection succeeds, retrying until then: before that the port is closed, so neither `/healthz` nor `/readyz` answers. An orchestrator liveness probe therefore needs enough startup allowance (for example a Kubernetes `startupProbe`, or an initial delay) or it may restart an instance that is only waiting for MongoDB. This rule still matters for later outages.
3. **Not ready** is 503 with the project's error body: `{ "error": "service is not ready", "code": "not_ready", "details": [] }`. The body is identical for every cause. The cause goes to the log only (rule 6). `Retry-After` is not sent.
4. **MongoDB check:** one `admin ping` on the existing mongoose connection (no new connection, no new driver call type). It has a 1 s timeout, a single-flight guard and a 2 s result cache. A public caller therefore cannot turn the endpoint into a MongoDB load generator. A timeout counts as failure.
5. **Auth, rate limit, leakage:**
   - **No token** and no CORS dependency: load balancers cannot sign in. These are the only public routes besides `/auth/*`, so the "only `/auth/*` is public" statements in `CLAUDE.md` change. `03-auth-spec.md` Q1 already allows "a health check, if added". Its access table gains the two rows.
   - **Not behind the MongoDB rate limiters:** those fail closed with 500 when MongoDB is down (`utils/sharedStateError.js`), which would turn "MongoDB down" into 500 instead of the 503 the load balancer needs. They would also add a MongoDB round trip to every probe.
   - **No in-process limiter either.** The only cost of a probe is the cached check.
   - **Success body is exactly** `{ "status": "ok" }` for both endpoints.
   - **Both bodies carry no** version, build, uptime, hostname, instance origin id, collection names, counts, error text or stack.
   - **Header:** `Cache-Control: no-store` on every health response.
6. **Logging:**
   - The probe itself logs nothing (load balancers poll every few seconds).
   - On a ready-to-not-ready transition, one `console.warn` line names the failing check (`draining`, `bus_not_tailing`, `bus_disabled`, `mongodb_unreachable`). `not_started` also answers 503 but is never logged: an instance is not started only before it was ever ready, and started is one-way. On the return to ready, one `console.log` line. The log is where the cause lives.
   - No ids, URIs or error messages beyond the check name.
7. **Draining input for PR6:** the context exposes `beginDraining()`. After it is called, `GET /readyz` is 503 and stays so (one-way). `GET /healthz` stays 200. PR5 ships this and its test. PR5 itself calls it from nowhere.
8. **Placement:**
   - The routes live in `routes.js` (`createRoutes(context)`) so every harness gets them through `createApp`. They sit before the auth-protected routes and use `createApp`'s order (CORS, JSON body, routes, 404, error handler).
   - The health state belongs to the server context (per instance, no module singleton, as in `serverContext.js`).
   - The checks are injectable through `createServerContext` options (like `eventBus` and `accountLeases`), so tests can fail a single check without stopping the shared MongoMemoryServer.

## 3. User stories

- **US-1** As a deployer, I want a readiness route that goes 503 when an instance cannot serve, so the load balancer stops sending it traffic.
- **US-2** As an operator, I want a liveness route that ignores MongoDB, so a database outage does not make the orchestrator restart healthy processes.
- **US-3** As a security reviewer, I want the public probes to reveal nothing about the deployment and to be cheap to call, so they add no attack surface.
- **US-4** As the author of graceful shutdown (PR6), I want a draining switch on readiness, so an instance can leave the pool before it stops.

## 4. Acceptance criteria

**AC-1 Liveness**
Given an instance whose MongoDB check is failing, when `GET /healthz` is called with no credentials, then the answer is 200 `{ "status": "ok" }` with `Cache-Control: no-store`.

**AC-2 Ready**
Given a started instance whose bus state is `tailing` and whose MongoDB ping succeeds, when `GET /readyz` is called with no credentials, then the answer is 200 `{ "status": "ok" }`.

**AC-3 Not started**
Given `createApp` or `createServer` before `listening`/`context.start()` (bus `idle` or `starting`), when `GET /readyz` is called, then 503 `not_ready`. After `start()` and the bus reaching `tailing`, the same call answers 200.

**AC-4 Bus disabled or stopped**
Given a bus whose state is `disabled` (non-capped `dev_events`) or `stopped`, when `GET /readyz` is called, then 503 `not_ready`. A cursor re-open after a dead cursor does not change the answer (the start-up latch).

**AC-5 MongoDB unreachable**
Given a failing MongoDB check (connection not ready, or ping error, or ping over 1 s), when `GET /readyz` is called, then 503 `not_ready` within about 1 s plus the cache window. The route never answers 500, never hangs, and when MongoDB comes back (check passes again) the answer returns to 200 without a restart.

**AC-6 Cache and single flight**
Given 50 concurrent `GET /readyz` calls, when the probe runs, then at most one ping is issued, and a call within 2 s of the last result issues none.

**AC-7 No leakage, same body for every cause**
Given each failure cause (draining, not started, bus disabled, MongoDB failing), when `GET /readyz` is called, then the 503 body is byte-identical across causes and equals `{ "error": "service is not ready", "code": "not_ready", "details": [] }`. For both endpoints and both outcomes, the response (body and headers) contains none of: a version string, `uptime`, a hostname, a 24-hex id, `mongo`, `dev_events`, `account_leases`.

**AC-8 Public, and independent of the rate limiters**
Given the three rate limiters are exhausted for the caller's IP (sign-in, session and profile counters), when `/healthz` and `/readyz` are called, then both still answer normally. Given MongoDB is failing, when they are called, then neither answers 500 (liveness 200, readiness 503).

**AC-9 Other methods and paths**
Given `POST /healthz`, `POST /readyz` or `GET /health`, then the answer is the existing JSON 404 (`middleware/errorHandler.js`), not a health response. `HEAD` on both routes mirrors `GET`'s status with no body.

**AC-10 Draining**
Given `context.beginDraining()` was called, when `GET /readyz` is called, then 503 `not_ready`, and when `GET /healthz` is called, then 200. A second `beginDraining()` call is harmless. There is no way to un-drain.

**AC-11 Log lines**
Given an instance flips from ready to not ready, then exactly one warn line is logged naming the check, and none on repeated probes. When it recovers, exactly one log line. No line contains a connection string, id or error message.

**AC-12 Two instances**
Given two instances A and B on the same MongoDB, when A is drained, then A's `/readyz` is 503 and B's stays 200. Failing A's MongoDB check leaves B ready. Each instance's answer comes from its own context, with no shared module state.

**AC-13 Existing behaviour unchanged**
Given the existing backend Cucumber suite, then it passes unchanged. `/devs`, `/search`, `/devs/me`, `/auth/*` and the Socket.io handshake still require their tokens. The access matrix has exactly two new public rows.

## 5. How the tests prove it

- **Backend Cucumber, new `qa/backend-tests/features/health.feature`**, tagged `@smoke` (AC-1, AC-2) and `@regression`, with `@edge` for AC-5, AC-6 and AC-7:
  - AC-1 to AC-11 drive `this.app` with supertest. The failing checks use the injected check seam, so the shared MongoMemoryServer is not stopped.
  - AC-3 and AC-4 use `createApp` without listening, and a bus `disabled` fixture (the existing uncapped-collection scenario in `push-bus.feature` shows the setup).
  - AC-12 uses `startTestInstance(world)`. A and B are the harness's two instances.
  - AC-8's exhaustion step reuses the existing rate-limit steps.
- **One real-MongoDB check** (not a stub) for AC-5: start a scratch `MongoMemoryServer`, a separate `createServer` pointed at its own mongoose connection if the seam allows it, stop the mongod, and observe 503 within the bound. If the seam makes that impractical, say so in the PR and keep the injected-failure test.
- **No web or mobile scenarios.** Neither client calls these routes.

## 6. Docs to update (part of done)

- `dev/docs/07-deploy-guide.md`: replace the "no health endpoint" statement (AC-8 of the guide spec) with the two routes, the proxy and orchestrator configuration (nginx `proxy_next_upstream`/active check, Kubernetes `livenessProbe`/`readinessProbe` as illustrations, labelled untested), and the cause-in-logs note. Update the rolling-deploy checklist to "wait for `/readyz` 200 before re-adding".
- `CLAUDE.md`: the Routes list and "Every dev-facing surface requires a token ... (only `/auth/*` is public)" now say `/auth/*`, `/healthz` and `/readyz` are public. Add the draining switch in the server-context paragraph.
- `dev/docs/00-architecture.md`: a "Health" item under Backend, plus the Lifecycle note.
- `dev/docs/03-auth-spec.md`: the access matrix gets two public rows.
- `qa/docs/`: `01-requirements.md`, `02`/`03` scenarios and cases for AC-1 to AC-13, the tags convention in `04-qa-process.md`, `07` live report.
- `dev/backend/.env.example`: no new variable.

## 7. Out of scope

Metrics endpoint, structured logging, a version or build-info endpoint, per-check detail in the body (public route, rule 5), authenticated "deep health", GitHub reachability checks, a MongoDB write probe, a bus-lag measurement, load-balancer, orchestrator or nginx configuration beyond the guide's illustrative samples, and graceful shutdown itself (PR6). Gating readiness on the startup index builds is also out of scope (question 3, decided: not gated).

## 8. Questions for the user (defaults chosen, reversible)

**Decided 2026-12-16: the user took all three defaults.**

1. Paths: `/healthz` and `/readyz`.
2. A bus in the `disabled` state makes the instance **not ready** (503; the log names `bus_disabled`).
3. The startup index builds are **not** part of readiness.

Implementation notes (DEV, PR5): the `console.log` line of rule 6 is also written the first time
an instance becomes ready, not only on a return; and the bus's last-resort catch
(`Live event bus: tailing stopped`) now sets its state to `stopped`, so rule 2c holds there too.

The questions as asked:

1. **Paths.** `/healthz` and `/readyz` (Kubernetes-style, unlikely to collide with a future API route) versus `/health` and `/ready`. Default: `/healthz` and `/readyz`.
2. **A bus in `disabled` state** (non-capped `dev_events`, local pushes only): fail readiness or stay ready? Default: fail it. An instance that does not deliver cross-instance events is misconfigured. The risk is that if every instance is misconfigured, the whole pool goes unready, but the error log from `devEventBus.js` already flags that case.
3. **Startup index builds** (`Dev.init()` and the TTL inits in `index.js`). Default: not part of readiness. They log errors and the server keeps running by design, and `index.js` is bypassed by the test harnesses, so a gate there would be untestable with Cucumber. The cost: a request that arrives before the unique indexes finish building on a brand-new database could in theory race. Say if you want the gate, in which case it needs a small `index.js` hook.
