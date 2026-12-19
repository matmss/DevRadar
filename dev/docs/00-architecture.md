# DevRadar — Architecture

This document describes the system as it exists in code today. For QA-side
docs (requirements, test scenarios/cases, process, framework selection) see
`qa/docs/`. This is the dev-facing counterpart: what the system *is*, not
how it's tested.

## System overview

Three layers, one shared backend:

```
┌─────────────┐      HTTP (REST)       ┌──────────────────┐
│   web/      │ ─────────────────────▶ │                  │
│  React      │ ◀───────────────────── │    backend/      │      ┌────────────┐
└─────────────┘      WebSocket         │  Express +       │ ───▶ │  MongoDB   │
                                        │  Mongoose +      │      │ (2dsphere  │
┌─────────────┐      HTTP (REST)       │  Socket.io       │      │  geo index)│
│  mobile/    │ ─────────────────────▶ │                  │      └────────────┘
│  Expo/RN    │ ◀───────────────────── │                  │
└─────────────┘      WebSocket         └────────┬─────────┘
                                                  │
                                                  ▼
                                        GitHub OAuth + GET /user
                                        (sign-in only: account id,
                                         login, name, avatar, bio)
```

## Backend (`backend/`)

- **Framework:** Express 5, no ORM abstraction beyond Mongoose itself.
- **Data model:** single `Dev` collection (`backend/src/models/Dev.js`) —
  `name`, `github_id` (GitHub's numeric account id: who the profile belongs to),
  `github_username` (the login, display data), `bio`, `avatar_url`,
  `techs: [String]`, and a GeoJSON `location` field with a `2dsphere` index for
  radius queries. Two unique indexes: `github_id` (partial: only positive numeric
  ids, so legacy devs without one are left out) and `github_username`,
  case-insensitive, across all devs. `github_username_stale: true` marks a dev
  displaced from a login GitHub gave to someone else (its login is then a
  `_stale_<_id>` placeholder). Plus an internal `github_username_seen_at` that the
  API never returns. See Authentication, "Profile ownership".
- **Shared state collections** (multi-instance PR1), read and written by every backend instance:
  `auth_one_time` (`backend/src/models/AuthOneTime.js`: `_id` = sha256 of an OAuth `state` or
  one-time sign-in code, `kind` `state`/`code`, `payload`, `expiresAt`) and `rate_limits`
  (`backend/src/models/RateLimit.js`: `_id` = `<limiter prefix><key>`, e.g.
  `sign_in:203.0.113.7` or `profile:github_id:810438`, `hits`, `resetTime`). Each has a TTL index
  (`expiresAt` / `resetTime`, `expireAfterSeconds: 0`) for cleanup only; `index.js` builds them at
  startup next to the Dev indexes (idempotent, so instances can start together; a failure is
  logged and the server keeps running). Both use only single-document atomic operations with
  `$$NOW` (update pipelines, an expression projection): a standalone mongod 4.4+ is enough, no
  replica set or transactions. See Authentication, "Shared sign-in state and rate limits".
- **Routes** (`backend/src/routes.js`). Everything that shows or changes devs needs a session
  token (see Authentication); only `/auth/*`, `/healthz` and `/readyz` are public.
  - `GET /healthz`, `GET /readyz` — liveness and readiness for load balancers (public, no rate
    limiter; see "Health" below)
  - `GET /devs` — list all devs (`DevController.index`, session token required)
  - `POST /devs` — register the signed-in dev (session token required, see
    Authentication); on first registration creates the dev from the profile
    captured at sign-in, then broadcasts it over the socket to any connected
    client whose search radius/techs match (`DevController.store`)
  - `GET /devs/me`, `PUT /devs/me`, `DELETE /devs/me` — read, update and
    delete the signed-in user's own dev (`DevController.show`/`update`/`destroy`,
    session token required, see Authentication, "Own profile")
  - `GET /search` — geo + tech-filtered search using `$near` +
    `$maxDistance` (`SearchController.index`, session token required)
- **Realtime:** `backend/src/websocket.js` tracks connected sockets by
  their handshake query params (lat/long/techs) and pushes events to
  matching clients — this is what makes the map update live without a
  page refresh. Only signed-in clients can subscribe (see Authentication,
  "Socket.io handshake"). Events, each sent only to the sockets whose
  position (10 km, `utils/nearby.js`) and techs match the dev
  (`findConnections`):

  | Event | When | Matched against | Payload |
  |---|---|---|---|
  | `new-dev` | `POST /devs` created a dev | its position and techs | the dev |
  | `dev-updated` | `PUT /devs/me` succeeded | the **new** position and techs (Q4) | the updated dev |
  | `dev-updated` | a dev's login was refreshed (its owner renamed on GitHub, then signed in or saved), or the dev was displaced from a login GitHub gave to someone else (placeholder login, `github_username_stale: true`) | its position and techs | the dev |
  | `dev-deleted` | `DELETE /devs/me` succeeded | the last position and techs | `{ _id, github_id, github_username }` only |

  Events are sent from `services/devEvents.js`, to the matching sockets of **every** backend
  instance (multi-instance PR2): see "Live push bus" below.
- **Live push bus** (multi-instance PR2, `backend/src/services/devEventBus.js`). Each instance
  keeps its own sockets and matches them itself; the instances exchange the events through
  MongoDB, nothing else (standalone mongod 4.4+: no replica set, no change streams, no Redis).
  - **Collection** `dev_events`, **capped** (16 MB, at most 50000 documents), created capped by
    the first instance that needs it (concurrent creation is fine). An insert cannot stop MongoDB
    from creating a missing collection, so a drop just before a publish leaves an uncapped one
    (QA-MI2-4): an uncapped `dev_events` that holds nothing but bus documents (or nothing) is the
    bus's own and is dropped and created capped again by the next tailer that checks (on every
    re-open; its few events are stale). Any other uncapped `dev_events` is never touched: the
    instance logs an error and runs local-only (its pushes reach only its own sockets). Fix: drop
    it (it only ever holds live events) or `convertToCapped`, and restart. The publisher checks the
    collection once, then writes; a failed check fails only that batch. A document: `{ _id, ts, kind: 'event' | 'marker', origin, event, position:
    { latitude, longitude }, techs, payload }`; `origin` is a random id per server context,
    `payload` the JSON text Socket.io sends for the local push. No tokens, no request data.
  - **Publishing** (`announce()`): first the local sockets, exactly as before (same payload, same
    moment, so one instance behaves and performs as it always did); then the event joins this
    instance's bus FIFO, written with an ordered `insertMany`, one batch at a time. `announce()` runs
    inside the per-account write queue in database order, so one account's events reach the bus,
    and every instance, in the order of its writes. The insert is not awaited by the request: the
    account's queue key is not held for the bus round trip and the response time does not change. A
    failed insert logs one warning (count and error code; no payload, ids or keys), drops that
    batch and never fails the request: the database write happened and the local sockets got the
    push; remote clients catch up on their next search. More than 1000 queued events (MongoDB down)
    drops the oldest, logged.
  - **Tailing**: started when the HTTP server listens (`createServer`), once mongoose is connected;
    a tailable awaitData cursor over `{ ts > from, kind: 'event', origin != mine }`, read in
    `$natural` (insertion) order; each document is checked (event name, numeric position, string
    techs, parseable payload), then matched and pushed like a local event. The **resume point is
    `ts`**, a BSON Timestamp that mongod fills in on insert (an empty Timestamp in a document's
    first two fields; `ts` is second): one server's clock and counter, increasing within a mongod
    process. ObjectIds and instance clocks are never compared.
    - **Markers**: every (re-)open first inserts a `marker` and reads its `ts` back, the server's
      "now". The first one is the start point: only later events are delivered, so nothing
      published before the instance started is replayed. Markers also keep the collection non-empty
      (a tailable cursor on an empty capped collection dies at once, e.g. after a drop). A marker
      older than the resume point means mongod's clock went back (a restart with an earlier clock):
      the resume point restarts at that marker, logged.
    - **Untrusted `ts`** (QA-MI2-3): mongod only fills in an empty Timestamp; a client can store
      any other value. A delivered document moves the resume point to its `ts`, but never past the
      server's "now" as estimated from the last marker plus the monotonic time since (rounded
      down). So a document dated in the future cannot make later re-opens skip real events.
      A document dated more than **2 s** past that "now" is skipped, never delivered (QA-MI2-7):
      mongod can't have dated it so. That covers hand-written `ts` values and every document
      written before mongod restarted with its clock stepped back; those sit before the start
      marker but match `ts > marker`, so without this a new instance would replay them (up to the
      whole collection) and a re-open would re-deliver them after they left the dedupe memory.
      Before skipping, the estimate is refreshed with a new marker (at most once a second),
      inserted after the document was read, so a drifted estimate never hides a real event.
      Residual: when the new clock catches up with such a document, it can be delivered once
      (within 2 s of "now", or within a re-open's 5 s overlap).
    - **Re-open** after a dead cursor or an error (network, killed): from the resume point minus
      **5 s**, skipping documents already delivered (remembered by `_id` for 10 s and at most 20000
      entries; when the size cap evicts entries, a re-open never starts at or before the newest
      evicted mark, so a burst of more than 20000 events in 5 s is not delivered again,
      QA-MI2-8). mongod assigns `ts` before the insert takes its place in the collection, so
      concurrent inserts sit out of `ts` order: QA measured about 85% of the documents out of
      order, by up to 1 s, under 8 concurrent writers. **Residual risk:** an event whose insert
      commits more than 5 s after it got its `ts`, while this instance re-opens in between, is
      missed (its clients catch up on their next search). "Capped position lost" (the reader fell
      more than the collection's size behind) means events are gone: it logs and continues from a
      new marker (the latest point).
    - **Bad documents** (QA-MI2-2, QA-MI2-6): each document is handled on its own; one that cannot
      be read, keyed, matched or pushed is skipped and still advances the resume point, never
      blocking the ones after it. Skipped documents are logged rate limited: the first at once,
      then one line with the count at most once a minute.
    - Every re-open waits a backoff (100 ms doubling to 5 s, reset only after a cursor that stayed
      open at least 5 s, or an attempt that took at least 5 s without opening one) and logs one
      warning: never a crash, never a spin.
  - **Closing**: `context.close()` (called when the server closes, except during a graceful
    shutdown, which calls it itself, "Shutdown" below; idempotent) closes the cursor,
    ends the loop and waits for queued publishes, all within **2 s** even with MongoDB unreachable
    (QA-MI2-5: what is still waiting on the driver then finishes on its own). The graceful
    shutdown waits for `bus.idle()` (queued publishes written) before that.
  - **Deployment**: several instances behind a load balancer need **WebSocket-only clients**: the
    mobile app uses `transports: ['websocket']`, one connection to one instance, so no sticky
    sessions. HTTP long-polling spreads one Socket.io session over many requests that must all reach
    the same instance; the server still accepts polling, so older app builds keep working against a
    single instance. The web client has no socket. `scripts/legacy-devs.js` publishes no events.
    Operator view (configuration, proxy, rolling deploys, logs, what is not verified):
    [`07-deploy-guide.md`](07-deploy-guide.md).
  - **Limits**: an instance that misses events (socket down, fell behind, bus write failed) is not
    repaired; clients reconcile on their next search, as before for any missed push. Two writes of
    one account on two different instances are ordered by the account lease (PR3, next item),
    which is released only after the bus inserts of the write's events settled.
- **Account leases** (multi-instance PR3, `backend/src/utils/accountLeases.js`, collection
  `account_leases`, `models/AccountLease.js`). The per-account write lock (`writesByAccount`,
  behind `devOwnership.js` `inAccountOrder`/`inLoginOrder`: `POST /devs`, `PUT`/`DELETE
  /devs/me`, the sign-in login refresh, displacements) has two halves: each instance's local FIFO
  queue (`utils/keyedQueue.js`) and, under it (the queue's `hold`), a lease per account key in
  MongoDB. Only the write at the head of a key's local queue asks for the lease. Standalone mongod
  4.4+, single-document atomic updates only (no transactions, no replica set, no Redis).
  - **Guarantee:** one account's writes never overlap across instances while every holder keeps
    its lease. Within an instance they run in arrival order, as before; **across instances they are
    serialized but not FIFO**. One fairness rule (QA-MI3-5): an acquirer that finds the lease held
    registers as its `waiter` (its owner token and `waiterAt`, refreshed by each poll); while that
    registration is younger than **500 ms** (`handoffMs`; a waiter polls at least every ~200 ms)
    and not dated ahead of `$$NOW` (a leftover from before a mongod clock step back, or
    hand-edited, would otherwise reserve the lease until that date, QA-MI3-9) a free lease can be
    taken only by that waiter, and the holding instance does not carry the lease over to its next
    write (below), so it cannot keep the lease while another instance waits. One waiter at a time (the first; a stale registration is
    taken over); an acquirer that gives up, or that `close()` stops, removes its registration. No FIFO among several
    waiting instances, and a free lease can sit idle up to one poll interval while its waiter is
    on its way.
  - **Document:** `{ _id: "github_id:<id>", owner: <16 random bytes, hex, per acquisition> | null,
    expiresAt, waiter?, waiterAt?, lastEvent?: { origin, id, at } }`, nothing else (no login, no
    request data, no session). Every time is MongoDB's clock (`$$NOW`), never an instance's. A
    released lease stays stored, free (`owner: null`, `expiresAt` = release time), as the
    account's watermark; the TTL index on `expiresAt` (built by `index.js`) removes it about a
    minute later, and removes leases nobody released.
  - **Acquire:** one `findOneAndUpdate` upsert on `{ _id }` whose update pipeline takes the lease
    (`owner`, `expiresAt = $$NOW + 15 s`) only if it is free (no document, `expiresAt <= $$NOW`, or
    an `expiresAt` that is no date, e.g. a hand-edited Timestamp, which would sort after every date
    and never expire) and not reserved for another live waiter, and otherwise leaves the holder as
    it is; the returned `owner` says whether it is ours. A held lease whose `expiresAt` is further
    ahead than `$$NOW + 15 s` (a hand-edited date, or one written before mongod's clock stepped
    back) is cut back to `$$NOW + 15 s` by the attempt (QA-MI3-3): it blocks the account for one
    lease length at most, and no live holder ever stores more. (The design asked for a filter
    `{ _id, expiresAt <= $$NOW }`, but MongoDB refuses `$expr` in an upsert's query, error 224; the
    conditional pipeline is the same single-document atomic operation. Two acquirers inserting a
    missing lease: one wins, the other reads the winner's owner, or gets E11000, also contention.)
    Contention is retried with a jittered exponential backoff (5 ms doubling to 200 ms, each sleep
    between half and all of the step) until **5 s after the request arrived** (the local queue
    passes the arrival time to `hold`, so a write queued behind others does not get a fresh 5 s at
    the head of the queue, QA-MI3-2; it always makes at least one attempt), measured with the
    monotonic clock. The sign-in login refresh, which is best effort, waits **1 s** at most
    (`signInAcquireTimeoutMs`, QA-MI3-6). Then `ProfileBusyError`: **503 `profile_busy`,
    `Retry-After: 1`**. A MongoDB error is a `SharedStateError` (**500 `internal_error`**, fail
    closed, logged without key, like PR1's stores), after a best-effort release of our owner in
    case the update was applied before its reply was lost.
  - **Renew:** every **5 s** (lease/3) while the write runs, `expiresAt = $$NOW + 15 s` where
    `{ _id, owner }` still match, so a lease never expires under a working holder and expires
    within 15 s of a holder crashing. Renewal stops after **60 s** held (one warn line): a write
    stuck on a dead connection must not block the account on every instance for ever. A renew
    error logs one warn line (account id, error class and code) and the next tick retries.
  - **Release:** a conditional update on `{ _id, owner }` (never frees a lease someone else took
    over) that frees it and stores the watermark (below). A release error logs one warn line and
    never fails a request (the lease then expires on its own).
  - **Answer first, carry over** (QA-MI3-4, QA-MI3-7): the write's HTTP answer goes out as soon as
    its task settles, and the local queue goes on at once. The lease is **parked**: released only
    once the bus publishes made under it settled. The next write of the same account on the same
    instance needs no such wait (the instance's bus publishes are one FIFO, so its events stay in
    order anyway), so it **carries the parked lease over**: one conditional renewal on
    `{ _id, owner }` that also reads whether another instance's waiter is live. No live waiter, and
    the lease held for less than 60 s in all (`maxHoldMs`): the write runs under the same lease at
    once, and the release then waits for the publishes of every write that ran under it. Otherwise
    (a live waiter, a lost lease, an error, 60 s reached): the parked lease is released after its
    publishes and the next write acquires like anyone else, so the waiter goes first. A slow bus
    delays the live events and the handoff to another instance, never an answer, and a burst of
    one account's writes on one instance is not spaced by the bus.
  - **Clock steps:** a mongod clock step back is covered by the clamp above (at most one extra
    lease length). A step **forward** of more than 10 s (lease minus renew interval) between two
    renewals expires live leases early: they can then be taken over (the lost-lease case below).
  - **Lost lease** (a renewal matched nothing: MongoDB was unreachable for longer than the lease,
    the clock stepped forward, the TTL monitor removed it, or another instance took it over after
    it expired): one warn line with the account id only, renewal stops. The write in flight is **not
    aborted**: a MongoDB write cannot be stopped halfway and its database part may already be done,
    so it finishes and its request answers as usual; its release then matches nothing. **Residual
    risk (accepted):** a standalone mongod offers no fencing tokens, so a holder that lost its lease
    can overlap the next holder's write of the same account. Every ownership write is still a
    conditional single-document update on the state it read (claims, displacements,
    `writeStored`), so an overlap makes one of them miss and retry, or answer from a stale read, as
    two racing writes did before any lock; only the order of their live events is not guaranteed
    then.
  - **Event order** (what is guaranteed, within the bounded waits):
    - **On the bus, so on every other instance:** the release waits for the bus publishes the write
      made (`utils/publishTracker.js`, AsyncLocalStorage; `devEvents.announce` hands every
      `bus.publish()` promise to it; they settle once their batch was written or dropped), at most
      **2 s** (`publishWaitMs`, logged when cut short), so the next holder, on any instance,
      publishes after. A watcher on a third instance gets one account's events in database order.
    - **On the next holder's own instance** (QA-MI3-1): the previous holder's event reaches its
      sockets through its bus tailer, which may lag, while its own event would be pushed to them at
      once. So the release stores a **watermark**, `lastEvent: { origin, id, at }` (the instance id
      and bus `_id` of the holder's last written event; a holder that wrote none keeps the previous
      one). If the next holder finds a watermark of another instance, younger than 5 s, whose event
      its tailer has not handled yet (`devEventBus.js` `whenPushed`: handled = pushed to its sockets
      or skipped), it runs its task at once but holds its **local** pushes behind a fence until the
      tailer has handled it, at most **2 s** (`watermarkWaitMs`, one warn line at most a minute).
      Its bus publishes are not held. The next writes of the account on that instance stay behind
      the same fence. So watchers on the instance making the next write get the events in database
      order too, and the request is not slowed. (Chosen over routing an instance's own events
      through its tailer, which would add the tail latency to every push on a single instance and
      drop local pushes when the bus fails.)
    - **A tailer lagging past the wait** (QA-MI3-8, e.g. a cursor re-open backing off up to 5 s):
      when the fence gives up, the account is marked **superseded** up to the watermark event: its
      bus position (`ts`, `bus.positionOf`, read once, bounded 1 s) is recorded, and until the
      tailer reaches that event (at most 10 s; 10000 accounts at most, oldest dropped) every event
      of that account arriving from the bus at or before that position is **dropped for this
      instance's sockets** (`devEvents.receive` asks `accountLeases.isSuperseded`, by the payload's
      `github_id`), instead of being pushed after the newer local one (which would bring a deleted
      dev back). A genuinely newer remote event is never dropped: it can only be written after this
      holder released the lease, the release waits for the position to be recorded, and mongod's
      `ts` only grows. If the read is slow (over 1 s) or fails, the mark is the event itself: the
      account's bus events are dropped until the tailer reaches it (one account's events are
      strictly ordered on the bus, so newer ones come after it), at most 10 s; if the event is no
      longer on the bus, nothing is dropped.
    - **Not covered:** a bus that does not tail on the next holder (disabled or stopped: no wait),
      a tailer lagging more than 5 s at acquire time (the watermark is then assumed handled) or
      more than 10 s after the wait gave up, a lost lease, a bus write that took more than 2 s (no
      watermark is stored for it), and legacy devs without a `github_id` (no account to compare).
    - The watermark relies on the bus's dedupe keys being the documents' `_id` (PR2, 223ebd6: EJSON
      from `mongoose.mongo.BSON`).
  - **Cost per write:** an acquire round trip before the task (or the carry-over renewal for a
    back-to-back write of the same account on the same instance); the bus wait and the release
    round trip come after the answer. Single instance, one client writing sequentially, in-memory mongod
    (2026-11-30, QA's bench, mean of the warm round vs PR2): `PUT /devs/me` +1.3 ms, `DELETE` +1.0
    ms, `POST /devs` +1.1 ms; `GET /devs/me` unchanged.
  - **Several keys** (`keyedQueue.runAll` via `inLoginOrder`): the local keys in sorted order, then
    the leases in the same sorted order, all released at the end; one acquire budget (from the
    call's arrival, shared by every round of `inLoginOrder`) for all of them, and a timeout on any
    releases the ones already taken. Every task acquires in that one global order (local keys by
    key, then leases by key), so no two tasks, on one instance or on several, can wait for each
    other in a cycle. `MAX_ATTEMPTS`/`MAX_ROUNDS` are unchanged; a busy lease ends the call (503),
    it is not a round.
  - **Sign-in:** `refreshLoginAtSignIn` catches a busy lease (`ProfileBusyError`) and a MongoDB
    error taking it (`SharedStateError`) like any other refresh failure: logged, the sign-in
    succeeds, after 1 s at most for a busy lease.
  - **Legacy CLI** (`scripts/legacy-devs.js`): takes no lease and sends no event. Each of its writes
    is one conditional single-document update on the state it read, so a write it makes while the
    API holds the account's lease makes one of the two miss: the CLI reports "changed since read",
    or the API's conditional write misses and retries / starts over. Neither side corrupts the
    other; connected clients see the CLI's change on their next search, as before.
  - **Lifecycle:** `context.close()` stops every renewal, frees the leases this instance holds or
    has parked (best effort, at most 2 s even with MongoDB unreachable), wakes acquirers that are
    waiting (they remove their waiter registration) and
    refuses new acquisitions with `ProfileBusyError` (a client retries, e.g. on another instance).
    No timer of the lease module outlives `close()` (`qa/backend-tests/unit/accountLeasesClose.test.js`).
    A task still running at `close()` loses its lease early and finishes without it (accepted, QA).
    A parked lease is freed by `close()` **without** its watermark, so the **graceful shutdown**
    (PR6, "Shutdown" below) calls `close()` only after the running tasks finished (bounded by the
    request wait: `writesByAccount.size()` is 0 once every key's lease is parked) and after
    `accountLeases.idle()`: every parked lease released the normal way, after its bus publishes,
    with its watermark (`releasing` counts releases in flight; `idle()` resolves when nothing is
    parked or releasing, at once after `close()`). Only a task still running after the request
    wait loses its lease early. What a stop costs, and the rolling-deploy procedure:
    [`07-deploy-guide.md`](07-deploy-guide.md) section 10.
  - **Tests:** lease times are options (`createServer({ accountLeases: { leaseMs, renewMs,
    acquireTimeoutMs, signInAcquireTimeoutMs, maxHoldMs, publishWaitMs, watermarkWaitMs, handoffMs,
    closeTimeoutMs } })`, tests only): `qa/backend-tests/features/account-lease.feature`, QA's
    `mi-pr3-review.feature`, the queue scenario of `multi-instance.feature`,
    `qa/backend-tests/unit/accountLeases.test.js`. `status()` lists the leases held (running or
    parked) and the parked ones.
- **Health** (multi-instance PR5, `backend/src/services/health.js`,
  `controllers/HealthController.js`, spec [`08-health-endpoint-spec.md`](08-health-endpoint-spec.md),
  user decisions of 2026-12-16). Two public `GET` routes (Express answers `HEAD` with them: same
  status, no body), registered in `routes.js` before the token-protected ones, behind **no rate
  limiter** (the MongoDB-backed limiters fail closed with 500 when MongoDB is down, which must be
  readiness's 503), with `Cache-Control: no-store` and no `ETag` (the answer is written with
  `res.end`, so Express never answers 304 to an `If-None-Match`). `POST`/`PUT`/`DELETE`/`PATCH`
  get the JSON 404; `OPTIONS` is the CORS preflight, as on every route; Express's routing is not
  strict, not case-sensitive and ignores the query string, so `/healthz/`, `/READYZ` and
  `/readyz?x=1` reach the same routes:
  - `GET /healthz` (liveness): 200 `{ "status": "ok" }` whenever the event loop answers. It never
    looks at MongoDB, the bus or draining, so a MongoDB outage does not get every instance restarted.
  - `GET /readyz` (readiness): 200 `{ "status": "ok" }` only if every check passes, checked in this
    order; else 503 `{ "error": "service is not ready", "code": "not_ready", "details": [] }`, the
    same bytes for every cause, no `Retry-After`:
    1. `draining`: `context.beginDraining()` was called (one-way, idempotent; the graceful
       shutdown calls it, through `context.beginShutdown()`, at the first signal, "Shutdown" below);
    2. `not_started`: `context.start()` has not run, i.e. the server is not listening yet
       (`createServer` starts it on `listening`), or the app was built with `createApp()` alone
       (never logged: `started` is one-way, so an instance is not started only before it was
       ever ready);
    3. `bus_disabled`: the push bus is `disabled` (`dev_events` exists uncapped: local pushes only,
       a misconfiguration; user decision 2);
    4. `bus_not_tailing`: the bus has not reached `tailing` since start, or is `stopped`. A
       start-up latch: once it has tailed (set when `bus.ready()` resolves in `tailing`, or when a
       probe sees `tailing`), its cursor re-opens (backoff 100 ms to 5 s) never flip readiness;
    5. `mongodb_unreachable`: the connection's `readyState` is not 1, or the MongoDB ping failed:
       one `admin().ping()` on the existing mongoose connection, bounded at **1 s** by a timer (a
       timeout is a failure), **single flight** (concurrent probes share one ping; a ping still
       unanswered after its 1 s is reused by later checks, never doubled, so at most one is in
       flight), its result **cached 2 s**. The driver's own timeouts are left as configured (a
       ping sent to a paused mongod failed only after about 90 s, even with the driver's
       `timeoutMS: 1000`, measured once; the timer answers after 1 s). The answer comes back
       to 200 by itself once a ping succeeds (no restart).
  - The startup index builds are not part of readiness (user decision 3). Since `index.js` listens
    only after the first MongoDB connection, neither route answers before it (the port is closed).
  - **Logging:** readiness is evaluated when probed; probes log nothing, a change logs one line:
    `Readiness: not ready (<check>), GET /readyz answers 503` (warn, the first failing check) when a
    ready instance stops being ready, `Readiness: ready, GET /readyz answers 200` (log) when it
    becomes ready, the first time included. No id, URI or error message. The checks that need no
    MongoDB run again after the ping is awaited and win over it (QA-H-1), so a probe that was
    waiting for its ping when the instance began draining, or its bus stopped, answers 503 and
    logs nothing more.
  - **Per instance:** the state lives in the server context (`context.health`), so two instances
    in one process answer each from their own. The checks are injectable through the `health`
    option of `createServerContext`/`createServer` (`connection`, `ping`, `pingTimeoutMs`,
    `cacheMs`, `now`; tests only): `qa/backend-tests/features/health.feature`,
    `qa/backend-tests/unit/health.test.js`. How a load balancer or orchestrator uses them:
    [`07-deploy-guide.md`](07-deploy-guide.md) section 9.
- **External dependency:** GitHub is only called during sign-in (OAuth token
  exchange, then `GET https://api.github.com/user` with the user's access
  token). Registration makes no GitHub call, so the unauthenticated 60 req/hr
  limit no longer applies to it. `qa/backend-tests` and the web harness mock
  GitHub with `nock` rather than hitting the real API.

## App assembly and errors

- `backend/src/app.js` builds the Express app (`createApp`) and the HTTP server Socket.io
  shares (`createServer`): `trust proxy` (from `TRUST_PROXY`), CORS, JSON body, routes, then
  the global error handler. `index.js` and both test harnesses
  (`qa/backend-tests/features/support/testApp.js`, `qa/web-tests/features/support/backend-server.js`)
  use it, so the wiring cannot drift. The web harness mounts its `/__test__` seed routes
  through the `beforeRoutes` option.
- **Startup order** (`backend/src/index.js`, spec [`10-startup-mongo-retry-spec.md`](10-startup-mongo-retry-spec.md),
  follow-up F-5): build the server (not listening), start the index builds (`Dev.init()` and the
  TTL inits; mongoose queues them, with no timeout, until a connection opens), connect with
  `utils/connectWithRetry.js`, and only then `server.listen(PORT)` (once) and log
  `Server listening on port N` (`PORT` is checked first, `config/port.js`; a listen error is one
  line and exit 1). The first connection retries transient errors (server selection, network:
  by class with `instanceof`, so driver subclasses such as `MongoPoolClearedError` count; a DNS
  lookup with no usable answer, by an explicit code list) without limit, backoff 1 s doubling to 30 s with equal jitter, one
  warn line per attempt naming the error class, code and, for server selection, the driver's
  topology type and server error classes; any other error (bad credentials, malformed URI,
  unknown) logs one line and exits 1. The lines never carry a URI, host or message. Until
  connected the port is closed; connected does not mean authorized (no credentials against a
  server with access control: it listens, then MongoDB operations fail). An `AbortSignal`
  (`index.js`'s `startup` controller) stops the retrying, and then nothing listens: the graceful
  shutdown aborts it at a signal ("Shutdown" below), so a signal while retrying exits 0. The
  index builds' error lines are not logged once a shutdown began (closing the connection cuts
  them). The bus starts on `listening` (`app.js`), so it finds the connection open.
  After the first connection the driver reconnects by itself; the helper is not run again. The
  test harnesses connect and listen themselves and never run `index.js`;
  `qa/backend-tests/features/startup-retry.feature` runs it as a child process.
- **Shutdown** (multi-instance PR6, `backend/src/shutdown.js` `createShutdown`, settings
  `config/shutdown.js`, spec [`09-graceful-shutdown-spec.md`](09-graceful-shutdown-spec.md), user
  decisions of 2026-12-16; operators: [`07-deploy-guide.md`](07-deploy-guide.md) section 10).
  `index.js` installs it on `process` for `SIGTERM` and `SIGINT`; `createServer()` installs
  nothing, so the harnesses keep their own lifecycle. The first signal logs `Shutting down (<SIGNAL>)`,
  starts the ceiling (`SHUTDOWN_TIMEOUT_MS`, 25 s) and runs, in order, each step bounded:
  1. `context.beginShutdown()`: `/readyz` 503 (draining), and `app.js` stops closing the context
     on the server's `close` event (that would release leases before step 6);
  2. wait `SHUTDOWN_DRAIN_DELAY_MS` (5 s; `SIGINT` skips it), everything still served;
  3. `server.close()`; the last response still to come on each connection (and any request still
     arriving on an open connection) gets `Connection: close`, since Node keeps serving a busy
     keep-alive connection after `close()`. Only the last one: with HTTP/1.1 pipelining an earlier
     answer with it would make Node destroy the connection before the later answer (QA-S-1);
  4. wait until no API request is in flight (tracked on the server's `request` event until its
     handler ended the response and the response closed, so a client that hung up does not end
     the wait early, QA-S-3; Socket.io's own requests, `realtime.ownsRequest`, aside) and
     `writesByAccount.size()` is 0, at most `SHUTDOWN_REQUEST_WAIT_MS` (10 s); then
     `closeIdleConnections()`;
  5. `realtime.close()` (Socket.io's `io.close()`: each socket ends with `transport close`, so
     clients reconnect by themselves, to another instance; never `io server disconnect`, after
     which socket.io-client does not reconnect), then wait for the upgraded TCP connections to
     end, at most 2 s; those still open then (a client that never answers the WebSocket close; ws
     would wait 30 s) are destroyed with one info line, and that does not count as cut short;
  6. `bus.idle()` and `accountLeases.idle()` ("Account leases", "Lifecycle"), at most 2 s;
  7. `context.close()`, at most 2 s (armed before it starts);
  8. `mongoose.connection.close()`, at most 2 s; before the server ever listened, with an attempt
     in flight, the driver's client is force-closed first, so the attempt ends at once (QA-S-4);
  9. exit 0, or 1 if any bound (but step 5's) was hit or a step failed (one warn line each, the
     step only).
  The ceiling or a second signal exits 1 at once. Before the first MongoDB connection it aborts
  `index.js`'s `startup` controller and runs steps 1, 7 and 8 only (exit 0). Settings: whole
  milliseconds from 0 to 2147483647, else the default with one warning; the ceiling is raised to
  the sum of the bounds (drain + request + 8 s), at most 2147483647 (QA-S-2). Tests:
  `qa/backend-tests/features/graceful-shutdown.feature` (in process with injected signals, exit
  and short bounds; and `index.js` as a child process with real signals and the default timings),
  QA's `graceful-shutdown-review.feature`, `unit/shutdown.test.js`, `unit/shutdownConfig.test.js`,
  `unit/shutdownReview.test.js`.
- **Server context** (`backend/src/serverContext.js`): every call builds its own runtime state,
  so two servers in one process share only MongoDB: the realtime hub (Socket.io and its
  `connections`, `websocket.js` `createRealtime`), the announcer (`services/devEvents.js`), the
  OAuth `state` and one-time code stores, the three rate limiters, the per-account write queue
  `writesByAccount` and the `devOwnership` operations bound to it (`createDevOwnership`:
  `inAccountOrder`, `inLoginOrder`, displacements, the sign-in login refresh), and the readiness
  state (`health`, PR5: started, draining, the bus latch and the cached MongoDB ping; "Health"
  above), with `context.beginDraining()`, the one-way switch that makes `/readyz` 503, and
  `context.beginShutdown()` / `isShuttingDown()` (PR6: draining plus a one-way flag; while it is
  set, `app.js`'s server `close` listener does not call `context.close()`, the shutdown does,
  "Shutdown" below). Routes and controllers are built over it. `createServer()` returns
  `{ app, server, context }`.
  Multi-instance phases: PR0 (this split, no behaviour change); PR1 (done) keeps the one-time
  stores' and the rate limiters' data in MongoDB (the context's objects are per instance, their
  data is shared); PR2 adds a cross-instance push bus (each instance still matches its own
  sockets with `isNearby`); PR3 adds a MongoDB lease lock per account under the local queue.
  `qa/backend-tests/features/multi-instance.feature` pins what is shared and what is not; each
  phase inverts its scenarios.
  PR2 (done) shares live pushes through the `dev_events` capped collection ("Live push bus"
  above); the context's `bus` tails it while the server listens, `context.close()` stops it.
  PR3 (done) puts a MongoDB lease per account under the local write queue ("Account leases"
  above): one account's writes are serialized across instances (FIFO within an instance only, one
  live waiter gets the next turn); `context.close()` also frees the leases. Sign-in, live pushes and profile writes need no
  sticky sessions; mobile clients connect with WebSocket only.
- **Error handler** (`middleware/errorHandler.js`, BUG-012): every route answers errors as
  `{ error, code, details }`, never Express's HTML page with a stack trace.
  `body_invalid` (400, malformed JSON), `body_too_large` (413, over 100 kb),
  `request_invalid` (any other 4xx), `profile_busy` (503, see below), `internal_error` (500, no
  message or stack).
  Body-parser errors log only `err.type`, never the raw body or the parse message (which
  quotes the input); other 500s log the stack server-side.
- **`profile_busy`** (`utils/profileBusyError.js`): a profile write in
  `services/devOwnership.js` that runs out of retries after concurrent changes (the legacy claim
  loop in `resolveOwnDev`, `MAX_ATTEMPTS`; taking the login in `inLoginOrder`, `MAX_ATTEMPTS` lost
  races / `MAX_ROUNDS` rounds), or whose account lease stays held by another instance's write for
  the bounded wait (5 s from the request's arrival, 1 s at sign-in, "Account leases"), throws a
  `ProfileBusyError`. The handler answers it **503**
  `{ error: "Profile is busy", code: "profile_busy", details: ["Too many concurrent changes to
  this profile; try again"] }` with **`Retry-After: 1`** and logs one warn line
  (`Gave up on <method> <path>: profile_busy (503)`, no stack, no message). The caller's own
  profile is unchanged (each write is one conditional update); displacements of older holders
  done in earlier rounds stay, and were pushed as `dev-updated`. A retry can succeed, so a 500
  would wrongly say the server is broken. Only this error type is mapped: an error that merely carries
  a 5xx `status` (or `code: 'profile_busy'`) stays 500 `internal_error`. Reachable from
  `POST /devs`, `PUT /devs/me` and `DELETE /devs/me`; `GET /devs/me` never claims, so it answers
  in the first round. Sign-in catches it like any other login-refresh failure (logged, the sign-in
  succeeds). Web and mobile show "Perfil ocupado, tente novamente." and keep the session.
- **Stored values in ownership writes** (QA-PB-1): every conditional write in
  `services/devOwnership.js` (claim, displacement, login refresh, update, delete) matches the dev
  by its **stored** `_id`, `github_id` and login, read with the driver, not by what Mongoose made
  of them (it reads a hand-edited non-ObjectId `_id` as undefined, a `github_id` that is no number
  as undefined or null, and casts or refuses such filter values). A filter on such a value goes to
  the driver (`writeStored`, no casting or validation of the update; normal data still goes through
  the model). A conditional write that misses on a document that has not
  changed since it was read and that its filter does not match (e.g. a hand-edited
  `github_username_seen_at` that is no date, which no "older than" filter matches) is not
  contention: a plain error, 500 `internal_error`, logged with the stored `_id` (`printable`),
  never 503. Accepted difference (QA-PB-7): a driver-path update does not give `location` the
  PointSchema subdocument `_id` the model adds; nothing reads it. Every other field is stored with
  the same BSON types.
- **Ownership by stored `github_id`, one rule** (QA-PB-3, QA-PB-5; `utils/githubId.js`
  `storedGithubId`/`isLegacyDoc`, used by `services/devOwnership.js`, `utils/githubAvatarId.js`
  and the operator CLI): a stored value that carries a valid GitHub id is that account's
  ownership: a number of any BSON numeric type (Int32, Double, Long, Decimal128, by value) or the
  canonical decimal string (`"222"`). The account finds it (`findDevByAccount` matches the number,
  then the string), nobody else can claim it by login (an older holder is displaced as usual), and
  the owner's next write that changes the dev stores the plain number when the stored form is not
  a number as the driver reads it (a string, a Decimal128; Int32, Double and safe Longs read as
  numbers and stay as they are). Values with no id at all are **legacy**: missing, null, `""`,
  non-canonical or non-numeric strings (`"0222"`, `"not-a-number"`), 0, negatives, non-integers,
  booleans, documents; claimable by login after the claim guard, and the claim stores the
  account's number. `list` shows exactly these devs; `assign`/`merge` match their `github_id` as
  read. `merge` still only accepts a target profile stored as the plain number (what the
  `github_id_unique` index covers, QA-LM-3). A string-stored profile is not in that partial index,
  so an account could hold two devs (one numeric, one `"222"`) only through hand edits; the numeric
  one wins.
- **Displaced placeholders** (`utils/githubUsername.js` `staleLoginFor`, shared with the CLI's
  `restore`): `_stale_<24 hex>` for an ObjectId `_id` (unchanged); any other stored `_id` is
  tagged and hex-encoded, `_stale_s_<hex of the string's UTF-8>` or `_stale_x_<hex of its
  canonical Extended JSON>`, so `_id`s that differ only in letter case stay distinct under the
  login index's case-insensitive collation (QA-PB-6) and no control character reaches a login.
  The login has no length limit in the schema; a long hand-edited `_id` gives a long placeholder.
- **Lists carry the stored `_id`** (QA-PB-4): `GET /devs` and `GET /search` read lean and hydrate
  with the stored `_id` (`models/utils/hydrateStored.js`), like `/devs/me` and the live events;
  normal devs are answered exactly as before, and `$near` keeps its order.
- **`TRUST_PROXY`** (`config/proxy.js`): off by default, so `req.ip` is the socket address and
  a client cannot choose its rate-limit key by sending `X-Forwarded-For`. Behind a reverse
  proxy, set the hop count (`1`), a comma-separated list of trusted addresses/subnets
  (`loopback,10.0.0.0/8`), or `true` (every hop; only if the proxy overwrites the header).

## Authentication

GitHub sign-in, per `dev/docs/03-auth-spec.md` (delivered; BUG-006 closed). Everything that
shows or changes devs needs a session token; only `/auth/*` is public, plus the health routes
`/healthz` and `/readyz` (Backend, "Health"). A user is a **GitHub
account, identified by its numeric id** (GitHub `GET /user` `id`, auth spec Q10), never by its
login: logins can be renamed and later registered by someone else. The login is display data,
refreshed from GitHub at every sign-in, and is how a legacy profile (created before sign-in
existed) is found (Q5, US-8).

| Surface | Auth | Where |
|---|---|---|
| `GET /auth/github`, `GET /auth/github/callback`, `POST /auth/token` | Public, rate limited | `routes.js` |
| `GET /auth/me` | Bearer token, rate limited | `routes.js` (`requireAuth`) |
| `GET /devs`, `POST /devs`, `GET /search` | Bearer token | `routes.js` (`requireAuth`) |
| `GET /devs/me`, `PUT /devs/me`, `DELETE /devs/me` | Bearer token | `routes.js` (`requireAuth`) |
| Socket.io handshake (`new-dev`, `dev-updated`, `dev-deleted`) | Token in the handshake `auth` payload | `websocket.js` (`io.use`) |

- **Flow** (`backend/src/controllers/AuthController.js`, routes in `routes.js`). Every
  client (web and mobile) uses PKCE (RFC 7636, `utils/pkce.js`) with the backend: it makes a
  random `code_verifier` (43-128 unreserved characters), keeps it, and sends only
  `code_challenge = BASE64URL(SHA256(code_verifier))`. This binds the one-time code to the
  client that started sign-in, so a forwarded callback URL (login CSRF) or an intercepted
  `com.matmss.mobile://` redirect is useless without the verifier.
  1. `GET /auth/github?redirect=<client url>&code_challenge=<challenge>&code_challenge_method=S256`:
     checks `redirect` against the allow-list (`utils/redirectAllowList.js`: any path on a
     `CORS_ORIGINS` origin, or the `MOBILE_APP_SCHEME` custom scheme), requires a base64url
     `code_challenge` of 43-128 characters and the method `S256` (no `plain`), stores a random
     single-use `state` (10 min) with the redirect and challenge, and redirects 302 to
     GitHub's authorize URL with no `scope` (public profile only).
  2. `GET /auth/github/callback?code&state`: a missing, unknown, expired or reused `state`
     answers 400 JSON (the client's redirect is not known yet). Otherwise the state is
     consumed and the browser always goes back to the client with a 302:
     - success: exchanges `code` at GitHub, reads `GET https://api.github.com/user` (account
       `id`, login and public profile), drops the GitHub access token, then
       `<redirect>?code=<one-time code>` (single use, 60 s, carries the challenge, the id, the
       login and the sanitized profile);
     - `error=access_denied`: `<redirect>?error=sign_in_cancelled`;
     - any other failure: `<redirect>?error=sign_in_failed&reason=<reason>`, where `reason` is
       `github_error` (another GitHub `error`), `github_code_missing`, `github_unavailable`
       (GitHub rejected the code, 5xx or unreachable), `github_rate_limited`, or
       `github_user_invalid` (`GET /user` answered without a valid `id`, a positive safe integer
       given as a JSON number, or without a valid login), or `sign_in_unavailable` (the one-time
       code could not be stored: MongoDB failed after the state was spent; QA-MI1-1). Web and
       mobile give their own message only for `github_rate_limited` and `github_unavailable`;
       every other reason shows the generic "Não foi possível entrar com o GitHub, tente
       novamente".
  3. `POST /auth/token` `{ code, code_verifier }`: consumes the one-time code first, then
     checks `BASE64URL(SHA256(code_verifier))` against the stored challenge with a
     timing-safe compare. A missing or wrong verifier is a 400 and the code is spent (sign in
     again). On success: `{ token, token_type: "Bearer", expires_in, user: { github_id,
     github_username, name, avatar_url } }`. The session token never appears in a URL. Any other
     dev still showing this login is displaced, and the account's dev takes it (see "Profile
     ownership").
  4. `GET /auth/me` (Bearer token): `{ github_id, github_username, name, avatar_url }`, answered
     from the token (no GitHub call, no read of any dev). Its session-check rate limiter is shared
     in MongoDB (below), so each call makes one MongoDB round trip, and with MongoDB unreachable
     it answers 500 `internal_error` once server selection times out (QA-MI1-3). Clients call it
     on load to show who is signed in.
- **Shared sign-in state and rate limits** (multi-instance PR1). Each step above may run on a
  different instance.
  - `state` and one-time code (`utils/sharedOneTimeStore.js`, collection `auth_one_time`): issued
    as 32 random bytes (base64url) and stored under their sha256 (`_id`), never raw; the payload is
    `{ redirect, codeChallenge }` for a state and `{ githubId, githubUsername, loginReadAt,
    profile, codeChallenge }` for a code (never the GitHub access token). `expiresAt` is MongoDB's
    clock + 10 min / 60 s (`$$NOW` in an update-pipeline upsert that never overwrites a stored key).
    Consuming is one `findOneAndDelete({ _id, kind })` whose projection also computes
    `expiresAt > $$NOW`: exactly one of any concurrent consumers gets the document, and it is
    deleted whether or not it had expired (a presented value is spent, as before). Expiry never
    waits for the TTL monitor (about once a minute), which only removes unconsumed documents.
    The old in-memory store's 10 000-entry cap is gone: the shared per-IP sign-in rate limit and
    the TTL cleanup bound the collection.
  - Rate limits (`middleware/mongoRateLimitStore.js`, collection `rate_limits`): an
    express-rate-limit v8 Store (`localKeys: false`, `init`/`get`/`increment`/`decrement`/
    `resetKey`/`resetAll`). One atomic upsert per hit; the window opens at the first hit, ends at
    `$$NOW` + 15 min, and a hit after it starts a new window (both decided by MongoDB's clock).
    The store hands express-rate-limit a `resetTime` on the instance's clock (`Date.now()` + the
    time left by `$$NOW`, measured in the same operation), since express-rate-limit subtracts
    `Date.now()` from it: the `RateLimit` reset and `Retry-After` seconds are right whatever the
    skew between an instance and MongoDB (QA-MI1-2); the stored `resetTime` stays MongoDB's. Same
    429 body and draft-7 headers as before. `context.rateLimits.reset()` clears every instance's
    counters.
  - Failures: MongoDB errors become a `SharedStateError` (`utils/sharedStateError.js`) whose
    message names the operation and the driver error's class and code, never the driver message
    (it can quote the key: an IP, an account id, a hash). Fail closed: 500 `internal_error` from
    the error handler (`passOnStoreError: false` for the limiters), so a store outage blocks
    sign-in (`GET /auth/github`, `POST /auth/token`), session checks (`GET /auth/me`) and profile
    changes (`PUT`/`DELETE /devs/me`) instead of lifting the limits. The one exception is the
    callback once its state is spent: a failure there still sends the browser back to the client,
    `?error=sign_in_failed&reason=sign_in_unavailable` (no code), logged with the
    `SharedStateError` message only; a failure before that (the rate limiter, or consuming the
    state) is 500 JSON, as for any request whose client redirect is not known yet.
  - Clocks: expiry and windows follow MongoDB's clock. `loginReadAt` in the code payload (when the
    callback read GitHub) is still the instance's `Date.now()`, as before.
- **Session token** (`utils/sessionToken.js`, `utils/githubId.js`): HS256 JWT signed with
  `JWT_SECRET`, `iss` = `devradar`, `exp` = 7 days, no refresh token. Claims, all required:
  - `sub` = the GitHub account id as a decimal string (`"810438"`). Only the canonical form is
    accepted: digits, no sign, no leading zero, no exponent, at most `Number.MAX_SAFE_INTEGER`.
  - `login` = the GitHub login at sign-in.
  - `profile` = `{ name, avatar_url, bio }` (see "Registration profile" below).
  - `login_read_at` = when GitHub's `GET /user` was read at the callback (ms since the epoch, no
    later than `iat`), which orders logins (see "Profile ownership"). If the server clock stepped
    back between the callback and `POST /auth/token`, it is clamped to the last millisecond of
    the `iat` second instead of failing the sign-in (QA-AUTH6-5); that only makes the read look
    a little older, so it can never override a newer one.
  - `iat`.

  **Why `sub` = the id:** the subject is what the token identifies, and RFC 7519 asks that it be
  unique and never reassigned, which is true of GitHub's id and exactly what is false of a login.
  Every check that decides whose profile a request may touch reads the subject. The alternative,
  keeping `sub` = login and adding a `gid` claim, would leave the reassignable value in the slot
  every JWT library and reader treats as the identity, and an old token (no `gid`) could still
  look complete.

  **Tokens issued before ids were captured** (their `sub` is a login, and they have no `login`
  claim) are `token_invalid`, like any other token without a well-formed claim set (e.g. the
  earliest tokens, without `profile`). Their clients get the signed-out view and sign in again once. Tokens
  live at most 7 days, so this costs each user one sign-in and no migration.
  `verifySessionToken(token)` never throws and is exported for the Socket.io handshake
  (also re-exported as `verifyToken` from `middleware/auth.js`).
- **`requireAuth`** (`middleware/auth.js`): reads `Authorization: Bearer <token>`, sets
  `req.user = { github_id, github_username, profile, login_read_at }`, or answers 401 with a `WWW-Authenticate` header and `{ error, code, details }`. Clients
  switch on `code`:
  `token_missing`, `token_expired` (show "Session expired, sign in again"), `token_invalid`.
  The signature is checked before expiry, so a forged expired token is `token_invalid`.
  A token in the query string is ignored (`token_missing`). `GET /search` checks the token
  before its parameters, so an anonymous caller gets 401, not 400. CORS runs first, so a 401 to
  an allowed browser origin still carries `Access-Control-Allow-Origin` and the web app can read
  the `code`.
- **Socket.io handshake** (`websocket.js`, US-5). An `io.use` middleware runs before the
  `connection` event:
  1. Token: read **only** from `socket.handshake.auth.token` (socket.io-client's `auth` option,
     sent in the Socket.io CONNECT packet), verified with `verifySessionToken`. Not from the
     query string, which ends up in URLs and access logs, and not from an `Authorization`
     header: browsers cannot set headers on a WebSocket (`extraHeaders` only works for
     long-polling and in Node/React Native), so accepting it would make the behavior depend on
     the transport. One place, the same everywhere.
  2. Subscription: `latitude`, `longitude`, `techs` from the handshake query, validated as before
     (BUG-011).
  Any failure calls `next(err)` with `err.message` (human readable) and
  `err.data = { code, details }`; the client gets a `connect_error` with that `data`. Codes:
  `token_missing`, `token_expired`, `token_invalid` (same as the HTTP 401s), then
  `subscription_invalid`, and `internal_error` if verification itself throws (e.g. no usable
  `JWT_SECRET`; logged without the token). This replaces the old `subscription-error` event plus
  server-side disconnect: one mechanism for every refusal, and since the socket never reaches
  `connection`, a refused client is never added to `connections` (BUG-010) and never receives a
  push. socket.io-client does not auto-reconnect after a middleware refusal, so clients do not
  loop. `connectTimeout` is 10 s (default 45 s), so a client that ignores the refusal and never
  joins is disconnected within 10 s. `socket.data.user` holds the identity for later use (the
  same shape as `req.user`). A token issued before ids were captured is refused as
  `token_invalid`, like on HTTP.
  - **Checked on connect only (Q6):** an open socket is not closed when its token expires. If
    it reconnects later (network drop, backend restart), the handshake runs again and an
    expired token is refused as `token_expired`.
  - **CORS:** `allowRequest` (browser `Origin` allow-list, `config/cors.js`) runs at the
    Engine.IO level before the middleware for every new connection (polling or WebSocket-only;
    not for the upgrade of an existing polling session), so a disallowed origin is refused even
    with a valid token; requests without an `Origin` are unaffected. It also accepts the
    backend's **own origin** (QA-MI2-1): React Native's native WebSocket always sends the origin
    of the URL it dials (Android `WebSocketModule` `getDefaultOrigin`, iOS SocketRocket), and the
    WebSocket-only app (multi-instance PR2) meets this check. Own origin = an `Origin` that is a
    bare `http(s)://host[:port]` whose host and port equal the host Express would report
    (`req.host`): the `Host` header, or the first `X-Forwarded-Host` entry when the app's
    `trust proxy fn` (`TRUST_PROXY`) trusts the connecting peer, so a client that bypasses the
    trusted proxy can't use the header. The scheme only picks the default port (80/443): a
    proxy may end TLS, so an `http://` Origin also matches a request made over TLS to the same
    host (by design). The API serves no pages, so no browser page has that origin, and a page
    can't set `Host` or `X-Forwarded-Host` on a WebSocket. Express's CORS is
    unchanged (the app's HTTP requests send no `Origin`).
- **Profile ownership** (Q5, Q10, US-8; `services/devOwnership.js`). One helper,
  `resolveOwnDev`, decides which dev is the signed-in user's, for `POST /devs` and every
  `/devs/me` route. For `req.user = { github_id, github_username }`:
  1. **Own:** a dev with `github_id` equal to the user's. It is theirs.
  2. **Legacy:** otherwise, a dev **without** a `github_id` (field missing, or `null` in
     hand-edited data: both are treated the same) whose login matches the user's
     case-insensitively (created before sign-in existed). Its owner **claims** it on their first
     write (`POST`, `PUT` or `DELETE`): one conditional update sets `github_id` only if the dev
     still has none, still shows that login and its stored avatar still gives the guard's answer
     (`{ _id, github_id: null, github_username }` plus: the same stored string when the avatar had
     evidence; the same stored string, or any non-string value or none, when it had none), so of
     two accounts claiming at once exactly one wins; the loser looks again and finds rule 3 (no
     500). **Claim guard** (`05-claim-guard-spec.md`, B1): a legacy dev whose **stored**
     `avatar_url` is a string that parses (`utils/githubAvatarId.js`) to **another** account's id
     was registered by that account, so it is **guarded** against the user and falls under rule 3
     instead. The guard reads the stored document (`findDevByLogin` reads it with the driver and
     hydrates it): Mongoose would cast a hand-edited non-string (a BSON Binary, `{ _id: <url> }`)
     to a URL string, and a non-string is never evidence, as for the operator CLI (QA-CG-1). A
     guarded displacement requires the same stored avatar string. An avatar with the
     user's id, no parseable id or none keeps this rule (for those Q5 stays an accepted risk).
     Hand-edited or seed data with a GitHub-style avatar is guarded too. Each refused claim and
     each guarded displacement logs one warning: the dev's stored `_id` (printable ASCII, at
     most 64 characters), the login, the user's id and the avatar's id (never the URL, a token, a name or a body; `GET /devs/me` logs nothing). The claim keeps the record: same `_id`, techs, location, name, bio and avatar (a `PUT`
     then changes what it always changes); it takes the login as GitHub spells it now and records
     when that was read (`github_username_seen_at`, so no older session can set it back,
     QA-AUTH6-2). **`GET /devs/me` does not claim:** it returns the legacy dev as it is and
     writes nothing. A read stays a read (the web app calls it on every load), and the claim
     happens on the first write anyway.
  3. **Conflict:** otherwise, a dev with **another** `github_id` but the same login, or a guarded
     legacy dev (rule 2). It is
     **never** theirs: `GET`/`PUT`/`DELETE /devs/me` answer 404 `dev_not_found` (exactly as if
     there were no dev, revealing nothing). On `POST /devs`, if this session's GitHub read is
     strictly newer than that dev's login state, that dev is displaced (below) and the user
     registers; otherwise **409 `github_username_conflict`**: logins stay unique, and the other
     dev's login was confirmed by a read at least as recent as this session's, so this session's
     login is the stale one (signing in again settles it).
  4. **None:** otherwise. `GET`/`PUT`/`DELETE` answer 404; `POST` creates a dev with the user's
     `github_id`.

  - **Logins are unique and follow GitHub, ordered by when GitHub was read** (QA-AUTH6-1/2/3,
    product decision: usernames stay unique across all profiles). Each dev records
    `github_username_seen_at`: the time of the GitHub read its current login state comes from (a
    sign-in's `GET /user`, carried in the token as `login_read_at`; never sent to clients). A
    login is only ever changed by a **newer** read, so an old token (up to 7 days) can never set
    a login back, and two sign-ins of one account are ordered by when they read GitHub, not by
    when they redeemed their one-time code.
  - **Taking a login displaces staler holders.** Whenever an account takes its login, with the
    GitHub read its session carries, any other dev that shows that login with an **older** state
    is **displaced** first. That happens at sign-in (`POST /auth/token`, `refreshLoginAtSignIn`,
    GitHub's fresh answer; best effort, a failure is logged and never fails the sign-in) and on
    the account's own writes that set the login: `POST /devs` (creating, claiming, or returning
    its dev) and `PUT /devs/me` (QA-AUTH6-4). A displaced dev's `github_username` becomes
    `_stale_<its _id>` (unique, and never a valid GitHub login, since `_` cannot appear in one)
    with `github_username_stale: true`, and a `name` that was only the old login (the fallback
    when GitHub had no name) is cleared, since that login now belongs to someone else (clients
    show "Dev sem nome"); **nothing else changes and it is never deleted**, and `dev-updated` is
    pushed for it so maps drop the stale login. Then the account's dev takes the login
    (`dev-updated` if it changed; a name that was only the old login, or a cleared one, follows:
    the sign-in profile's name, else the new login). A displaced dev gets its owner's current
    login back at the owner's next sign-in (or a write with a newer session). A legacy dev is
    displaced only by an account that already owns a dev **or that it is guarded against** (also
    at sign-in); otherwise it is that account's to claim (rule 2). A guarded displacement also
    requires the avatar it read. A dev whose state is **at least as recent** is never touched: the older session
    keeps its own stored login on `PUT` and gets 409 on `POST`. Displacement needs no GitHub call
    about anyone else.
  - **What this guarantees:** the **newest GitHub read always wins**, whatever the order of
    sign-ins and writes. A login is shown by at most one dev, and once a session with the newest
    read for a login signs in, registers or saves, its account's dev shows that login (unless an
    even newer read gave it to someone else). The login's current holder is never refused it in
    favor of an older read: their sign-in, or their `POST /devs`, displaces it. Nobody waits for
    anyone else to sign in. Swaps (A and B exchange logins) and cycles (A to B's, B to C's, C to
    A's) converge in any order, without loops. Until an owner signs in or saves, their dev may
    show a stale login (if nobody newer has claimed it yet) or the placeholder after a
    displacement; clients then show the dev's name with no GitHub link.
  - **Displaced legacy devs** stay listed and are never deleted by the API, but can no longer be
    claimed by login (their login is the placeholder). No automatic rule can safely give them to an
    account: the login they showed belonged to someone else at the time of the displacement. An
    operator gives one back, or retires it, with **`dev/backend/scripts/legacy-devs.js`**
    (`dev/docs/04-legacy-merge-spec.md`, option A), a command-line tool, never an HTTP route:
    - `list [--json]`: every legacy dev (displaced or not) with the GitHub id parsed from its
      `avatar_url` (`utils/githubAvatarId.js`: the pre-auth backend stored GitHub's
      `/users/<login>` avatar, `https://avatars.githubusercontent.com/u/<id>`, so the id is the
      account that held the login at registration; a hint, not proof, and only for devs without a
      `github_id`), who can claim it by login, exactly as the API decides (`claimable_by`: that
      id, the claim guard; `login` without an id; `none` when its login is no GitHub login, e.g.
      `_stale_<_id>`: the claim matches the login, not the stale flag, QA-CG-4), whether that
      account already has a profile,
      duplicate ids, and counts. Read-only.
    - `assign <_id> --github-id <id> [--force] [--apply]` or `assign <_id> --from-avatar [--apply]`
      (`--force` only goes with `--github-id`): the owner has no profile. Sets `github_id` only; `_id` and data are kept, and the owner's next sign-in
      restores their current login (`refreshLoginAtSignIn`). Refused if the account already has a
      profile (use merge), or if the avatar id differs or is missing, unless `--force`.
    - `merge <legacy _id> --into <profile _id> [--force] [--apply]`: the owner already has a
      profile. **The owner's profile wins, unchanged**; the legacy dev is deleted after its full
      document is printed (canonical Extended JSON). Only into a profile whose `github_id` is a
      valid GitHub id (a positive integer), even with `--force`.
    - `restore <file> [--apply]` inserts a printed record back, **always as a displaced dev**
      (login `_stale_<_id>`, `github_username_stale: true`, a name that was only the login
      cleared; the original login is printed), so no account can claim it by login and the file
      cannot create a claimable legacy dev; give it to its owner with `assign`. The record must
      match the Dev schema (types, `techs` an array of strings, a GeoJSON Point), have no
      `github_id` and no future `github_username_seen_at`; the file is checked before connecting.
    - Dry run unless `--apply`. Connects with `MONGO_URI` from the environment or
      `dev/backend/.env` (never an option), prints only its hosts and database name, builds no
      index and calls no GitHub API.
    - **Concurrency:** it runs outside the API process, so it takes no `keyedQueue` key and no
      account lease (PR3, "Account leases"). Every
      write is one conditional single-document `findOneAndUpdate`/`findOneAndDelete` whose filter
      is the state it decided on (`_id`, `github_id: null`, the login it read), like a claim or a
      displacement; if the API claimed, displaced or deleted the dev meanwhile it matches nothing
      and the tool reports "changed since read". A registration of the target account meanwhile
      is refused by `github_id_unique` (the tool refuses to assign when that index is missing).
    - **No live event:** the tool cannot reach the API's sockets, so no `dev-updated`/`dev-deleted`
      is pushed. Connected clients keep the old entry until their next search, reload or
      reconnect.
    - **Runbook:** (1) confirm the owner: their GitHub id (`https://api.github.com/users/<login>`
      shows it) or current login, from the owner themselves; (2) `node scripts/legacy-devs.js list`
      from `dev/backend`; (3) run `assign` or `merge` without `--apply` and read the plan; (4)
      re-run with `--apply`; (5) keep the printed output, in particular the recovery record line
      of a merge (save it to a file for `restore`). Exit codes: 0 done or dry run, 1 refused or
      changed since read (nothing written), 2 invalid command line, 3 unexpected error.
  - **Writes refresh the own dev's login** (including a change of letter case) only when the
    session's read is newer than the stored state, and keep the stored login if another dev still
    holds it with a newer state.
  - **Locks:** every change to a dev runs in the per-account queue of its owner (below). Anything
    that may take a login (sign-in, `POST /devs`, `PUT /devs/me`) runs through `inLoginOrder`: it
    looks up the dev showing the login, holds the account's key and, if that dev belongs to
    another account, that account's key too, taken in sorted order (`keyedQueue.runAll`; then the
    same keys' account leases, in the same order, multi-instance PR3). Every
    multi-key task takes keys in the same order and a single-key task never waits for a second
    key, so no two tasks wait for each other: swaps and concurrent writes cannot deadlock. Under
    the keys it checks the holder is unchanged; if not (or a write lost a race, e.g. a
    duplicate-key error on insert), it starts over, at most three times, then answers 503
    `profile_busy` (see "App assembly and errors"). `DELETE` changes no login
    and takes only the account's key. Legacy devs have no account key: their claim and their
    displacement are conditional updates that exclude each other.
  - **Indexes, one dev per account and per login** (QA-AUTH2-1, Q10): `github_id_unique`, unique
    and **partial** (`partialFilterExpression: { github_id: { $gt: 0 } }`: only positive numeric
    ids), so legacy devs (missing or `null` id) are not in it at all and it always builds without
    touching a document; an equality query on an id uses it; and
    `github_username_unique_ci`, unique with collation `{ locale: 'en', strength: 2 }` (the same
    collation every login query uses, `GITHUB_USERNAME_COLLATION` in `utils/githubUsername.js`).
    `POST /devs` creates the dev with one atomic `findOneAndUpdate` upsert on `github_id`
    (`$setOnInsert`). If an insert still loses a race (same account on another instance, or
    another account with the same login), the index answers a duplicate-key error (E11000) and
    the request resolves ownership again: the existing dev, or the 409. Never a 500, and only the
    request that inserted pushes `new-dev`. `index.js` builds the indexes at startup
    (`Dev.init()`); if legacy duplicates (same login in different letter case) prevent the login
    index, it logs an error and keeps running without that guarantee until they are merged
    (mongoose still builds the other indexes).
  - **No data migration** (US-8): deploying adds the `github_id` index (legacy documents are not
    in it) and rewrites nothing; legacy devs stay listed in `GET /devs` and `GET /search` and get
    a `github_id` only when their owner first writes. Guarded by `legacy-profiles.feature`
    ("Deploying onto a database with legacy profiles rewrites no document").
- **Registration** (US-3, `DevController.store`, `utils/githubProfile.js`). `POST /devs` uses
  `requireAuth`. A `github_username` (or any identity field) in the body is ignored (Q9) and not
  validated; techs/latitude/longitude are validated as before (400 `{ error, details }`). An
  existing or claimed dev is returned unchanged apart from its login refresh; a new one is
  created from the sign-in profile and pushed as `new-dev`.
  - **Profile source:** the authenticated `GET /user` response read in the callback (product
    owner decision). It is sanitized and signed into the session token as the `profile` claim:
    C0/C1 controls, line/paragraph separators and every Unicode Bidi_Control character
    (U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069) become spaces; values are trimmed;
    a value with nothing visible left (only whitespace, zero-width or other format/ignorable
    characters) becomes `null`; `name` is cut to 100 code points and 200 bytes, `bio` to 160
    code points and 400 bytes (bytes of the JSON-encoded UTF-8, so emoji and escaped quotes
    count fully); `avatar_url` is kept only if it is an absolute `https` URL without
    credentials, at most 300 bytes; every other field is dropped.
  - **Token size:** with those caps the largest possible session token is about 1.5 KB (1,537
    bytes at most, measured with the largest GitHub id, a 39-character login, `login_read_at`
    and every field filled with the most expensive characters; a typical one is about 400), well
    under the
    2048-byte value limit of
    `expo-secure-store` the mobile app stores it in. `unit/sessionToken.test.js` pins
    it under 1600 bytes. Verification rejects a `profile` claim that is not exactly
    this shape, so it cannot carry anything the backend did not produce. A `null` name falls
    back to the login when the dev is created.
  - **Why claims in the token rather than a server-side record:** the token is already signed
    and verified on every request, so the profile reaches registration with no extra storage,
    no extra collection or cleanup, and it works across backend instances (as the state/code
    stores do since PR1, through `auth_one_time`). It adds at most about 1 KB to a token that is only sent to
    our own API. The profile is public GitHub data, so it being readable in the JWT exposes
    nothing new. The GitHub access token is still never stored or put in the token.
  - **Snapshot as of sign-in:** a name, avatar or bio changed on GitHub after sign-in only shows
    up after the next sign-in (up to 7 days later), in a new profile or on the next
    `PUT /devs/me`, which refreshes them from the token. `POST /devs` returns an existing dev
    unchanged (apart from its login).
  - **No GitHub call at registration:** the old unauthenticated `GET /users/:username` lookup
    and its 404/503/502 mapping are removed, so registration is not subject to GitHub's 60
    req/hr limit or outages. `qa/backend-tests` fails any scenario that calls
    `api.github.com/users/*`.
- **Own profile** (US-4, BUG-008; `DevController.show`/`update`/`destroy`). The dev is the
  signed-in account's, by the ownership rules above (own by `github_id`; a legacy dev by login in
  any letter case, claimed by the first write: `PUT`, `DELETE`, and `POST /devs` too; never a dev
  of another account). The routes take no
  username or id, so nobody can reach another user's profile; they are registered before any
  `/devs/:param` route could be (none exists: `PUT /devs/bob` is a JSON 404 `not_found`).
  Errors use `{ error, code, details }`, except the 400s, which are exactly `POST /devs`'s
  `{ error, details }`. `PUT` and `DELETE` (and `POST /devs`) answer 503 `profile_busy` with
  `Retry-After: 1` when they give up after too many concurrent changes; `GET` never does.
  - `GET /devs/me`: 200 with the dev, or 404 `dev_not_found`. Added so clients can tell
    "register" from "update" without scanning `GET /devs` (which will need pagination one day).
  - `PUT /devs/me` `{ techs, latitude, longitude }`: **all three required** (no partial update),
    validated by the same `utils/validateDevInput.js` as `POST /devs` (same 400). A full update
    keeps one validation path and matches what the web form sends; a partial update can be added
    later without breaking clients. One atomic `findOneAndUpdate` **without upsert**: a dev deleted
    by a concurrent `DELETE` stays deleted and the update answers 404. **Name, avatar and bio are
    refreshed** from the token's sign-in `profile` claim (already sanitized, a null name falls
    back to the login), so signing in again and saving picks up GitHub changes; so is the login
    (see "Login refresh"). Everything else in the body is ignored (Q9: `github_username`,
    `github_id`, `_id`, `name`, `avatar_url`, `bio`, `location`). 200 with the updated dev, or 404
    `dev_not_found` (nothing is created). Then `dev-updated` goes to the sockets matching the new
    position and techs (Q4), never `new-dev`.
  - `DELETE /devs/me`: hard delete (Q7, `findOneAndDelete`), **204** with no body. Without a
    profile, **404 `dev_not_found`**, also for a repeated delete: consistent with `PUT` and
    `GET /devs/me`, and the client can still tell "already gone" apart (the web app treats a 404
    on delete as done). Afterwards the dev is absent from `GET /devs` and `GET /search`, and
    `POST /devs` registers the user again. Then `dev-deleted` with only
    `{ _id, github_id, github_username }` (nothing else about a deleted profile is sent; a deleted
    legacy dev was claimed first, so it has a `github_id`) goes to the sockets matching its last position
    and techs, so maps drop the marker without a new search.
  - **Stale markers (accepted):** `dev-updated` follows the new position and techs only (Q4), so a
    map that only matched the old ones keeps the old marker until its next search. Fixing it
    would mean a second event (e.g. `dev-deleted`) to the old-only sockets; not in the spec.
  - Legacy duplicates (same login in another letter case, possible only if the unique index
    could not be built, see `index.js`) are not merged: the first claim takes one of them.
  - **Writes are serialized per GitHub account** (QA-AUTH5 review; `utils/keyedQueue.js`).
    `POST /devs`, `PUT` and `DELETE /devs/me`, and the login refresh at sign-in, run their
    database writes *and* their socket announcement inside a per-account queue (key: the
    `github_id`), one at a time in arrival order. Without it a `PUT` whose database reply was slow
    could announce `dev-updated` after a later `DELETE` had announced `dev-deleted`, and mobile
    re-added the deleted marker (same for PUT/PUT and POST/DELETE). The key is the account, not
    the login: it is what owns a dev, it does not change on a rename, and two sessions of one
    account with different logins (before and after a rename) share it. Ordering still holds for
    every dev, because only its owner ever writes it (rule 1), or the one account that wins its
    claim (rule 2; a losing claimant writes nothing), or a sign-in that displaces it while holding
    its owner's key too (sorted, see "Locks" above). Different accounts never wait for each
    other, and a key is dropped as soon as its last task settles. The queue is in memory, per
    server instance (the server context, above); since PR3 an account lease in MongoDB under it
    serializes one account's writes across instances too, in arrival order within an instance only
    ("Account leases").
  - **Push amplification limits** (QA-AUTH5 review): each change is pushed to every matching
    socket, so `PUT`/`DELETE /devs/me` are rate limited **per GitHub account** (`github_id`; not
    per IP, so an account cannot spread changes over addresses and users behind one NAT do not
    share a budget; not per login, so a rename does not reset it):
    `PROFILE_RATE_LIMIT_MAX`, default 30 per 15 minutes, then 429 `rate_limited`. And `techs`
    (`POST /devs` and `PUT /devs/me`, `utils/validateDevInput.js`) is capped at **30 entries of at
    most 50 characters** each (counted after trimming and dropping empty entries; characters are
    code points), else 400 with "techs must list at most 30 technologies (got N)" / "each tech
    must be at most 50 characters". `GET /devs/me` and `POST /devs` are not rate limited (a
    `POST` for an existing dev changes and announces nothing, apart from a login refresh).

  | Status | `code` | When |
  |---|---|---|
  | 400 | (none, `{ error, details }`) | `POST /devs` / `PUT /devs/me` techs/latitude/longitude missing or invalid, or techs over the caps |
  | 401 | `token_missing`, `token_expired`, `token_invalid` | `requireAuth` (also a token issued before GitHub ids were captured) |
  | 404 | `dev_not_found` | `GET`/`PUT`/`DELETE /devs/me` without a profile of this account (including when only another account's dev has this login) |
  | 409 | `github_username_conflict` | `POST /devs` when another account's dev shows this login with a login state from a GitHub read at least as recent as this session's `login_read_at` (rule 3; an older one is displaced and the registration succeeds; sign in again) |
  | 429 | `rate_limited` | `PUT`/`DELETE /devs/me` over `PROFILE_RATE_LIMIT_MAX` for this account |
- **JSON error codes** on `/auth/*` (body `{ error, code, details }`):

  | Status | `code` | When |
  |---|---|---|
  | 400 | `redirect_invalid` | `redirect` missing or not allow-listed |
  | 400 | `code_challenge_invalid` | `code_challenge` missing or not 43-128 base64url chars |
  | 400 | `code_challenge_method_invalid` | `code_challenge_method` is not `S256` |
  | 400 | `state_missing`, `state_invalid` | callback state missing / unknown, expired or reused |
  | 400 | `code_missing`, `code_invalid` | `POST /auth/token` code missing / unknown, expired or reused |
  | 400 | `code_verifier_missing`, `code_verifier_invalid` | verifier missing / malformed or not matching (code is spent) |
  | 401 | `token_missing`, `token_expired`, `token_invalid` | `requireAuth` |
  | 429 | `rate_limited` | rate limit hit |
  | 503 | `not_configured` | GitHub credentials not set |

  Plus the app-wide `body_invalid`, `body_too_large`, `request_invalid`, `internal_error`, and
  503 `profile_busy` on the profile writes (`POST /devs`, `PUT`/`DELETE /devs/me`).
- **Rate limits** (`middleware/rateLimit.js`, `express-rate-limit`, counters shared by every
  instance in MongoDB `rate_limits`, see above), per client IP
  (`req.ip`, see `TRUST_PROXY`) per 15 minutes, two independent limiters:
  sign-in (`GET /auth/github`, the callback, `POST /auth/token`): `AUTH_RATE_LIMIT_MAX`,
  default 60 (a sign-in uses 3); session checks (`GET /auth/me`, called on every client
  load): `AUTH_SESSION_RATE_LIMIT_MAX`, default 600. A third limiter is keyed on the signed-in
  GitHub account (`github_id`) instead of the IP: profile changes (`PUT`/`DELETE /devs/me`, after `requireAuth`):
  `PROFILE_RATE_LIMIT_MAX`, default 30 (see "Own profile").
- **Config** (`config/auth.js`, read from env on each use): `GITHUB_CLIENT_ID`,
  `GITHUB_CLIENT_SECRET`, `GITHUB_CALLBACK_URL` (default
  `http://localhost:3333/auth/github/callback`), `JWT_SECRET`, `MOBILE_APP_SCHEME` (default
  `com.matmss.mobile`, the mobile app's scheme). With `NODE_ENV=production`, `index.js` refuses to start unless the client id,
  client secret and a `JWT_SECRET` of at least 32 characters are set. Outside production a
  missing `JWT_SECRET` falls back to a random per-process secret (sessions reset on restart),
  and `GET /auth/github` answers 503 until the GitHub credentials are set. Secrets and tokens
  are never logged or returned.
- **`MOBILE_APP_SCHEME`** is an allow-list of shape: `^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$`
  (e.g. `devradar`, `com.devradar.app`), and `http`, `https`, `intent`, `exp`, `exps`,
  `javascript`, `data`, `file`, `ftp`, `ws`, `wss`, `about`, `blob`, `content`, `vbscript`,
  `chrome` are refused (they resolve to web pages, scripts or other apps, e.g. Android's
  `intent://` opens arbitrary https URLs). A refused or invalid value disables mobile
  redirects, and startup logs a warning that does not print the value. It must equal the
  mobile app's scheme (see Mobile, "App scheme").
- **Multi-instance status:** the `state` store, the one-time code store and the rate-limit
  counters are shared through MongoDB since PR1 (above), and live pushes since PR2 (the
  `dev_events` bus, see Backend), and one account's writes are serialized across instances since
  PR3 (account leases under the local queue, see Backend). The socket subscriptions and the local
  queues still live in memory, per server instance (the server context, see "App assembly and
  errors").

## Web (`web/`)

- **Framework:** React 18 built with Vite (`web/vite.config.js`), unit tests with Vitest +
  jsdom + React Testing Library (`npm test`). Moved off Create React App (react-scripts 5.0.1,
  unmaintained) on 2026-11-23; `src/` logic did not change, files with JSX became `.jsx`.
  - Dev server (`npm start`) and `npm run preview` listen on `127.0.0.1:3000` only, never on
    `::` or `0.0.0.0` (BUG-013), and print `http://127.0.0.1:3000`, which is in the backend's
    default `CORS_ORIGINS` (also the sign-in redirect allow-list). Open that URL, not
    `localhost`: on macOS a wildcard (`::`) listener on port 3000 can bind next to Vite's
    127.0.0.1 one (Vite only warns) and answers `localhost`/`::1`. `strictPort` fails the start
    only when another process holds 127.0.0.1:3000 itself, instead of moving to 3001. Both serve
    `index.html` for unknown paths, so `/auth/callback` works.
  - `npm run build` writes `web/build/` (`build.outDir`), with `public/` copied as is; that
    folder is what `release.yml` zips.
  - Browser target: kept from CRA. Its production browserslist (`>0.2%, not dead,
    not op_mini all`) resolved on 2026-11-23 to Chrome 109 at the oldest (the last release for
    Windows 7/8), iOS Safari 16.6, Safari 17.6, Firefox 157, Edge 154. `build.target` in
    `vite.config.js` pins `chrome109`, `edge109`, `firefox115`, `safari16.6`, `ios16.6` (at or
    below every one of those), because Vite reads no browserslist for JavaScript; the
    `browserslist` field left `package.json` with react-scripts. Syntax is lowered to that
    target; neither CRA nor Vite adds API polyfills. The list's UC Browser entry is unknown to
    both CRA's Babel and Vite, as before.
- **API access:** `web/src/services/api.js`, reads `import.meta.env.VITE_API_URL`
  (Vite exposes only `VITE_`-prefixed variables to client code) with a `localhost:3333`
  fallback for dev. It is inlined at build time: restart the dev server after changing
  `web/.env`. `REACT_APP_API_URL` (the CRA name) is no longer read.
  An axios request interceptor adds `Authorization: Bearer <token>` when a
  session exists and remembers which token each request carried. Every 401,
  whatever its body (QA-AUTH2-4), ends the session: token cleared, signed-out
  view, with "Sessão expirada, entre novamente" for `token_expired` and no
  message for any other or missing `code` (e.g. a proxy's 401). The stored
  token is cleared only if it is still the one the failing request carried
  (`session.clearToken(expectedToken)`, compare and remove in one task): a 401
  for a token another tab has already replaced re-validates the new token
  instead of clearing it. localStorage has no cross-tab lock, so a write from
  another tab that this tab has not seen yet can in theory still be lost in
  that instant; the other tab then gets a 401 on its next request and shows
  the signed-out view (no security impact). Every request times out after
  10 s (`REQUEST_TIMEOUT_MS`) and then fails like an unreachable server, so a
  hung `GET /auth/me` shows the "unavailable" view (below), not "Carregando..."
  forever. A stored token from before GitHub ids were captured gets a 401
  `token_invalid` on the first `GET /auth/me`, so the app shows the signed-out
  view (no message) and the user signs in again once.
- Talks to the same `/devs` and `/search` endpoints as mobile, plus the
  `/auth/*` endpoints and `GET`/`PUT`/`DELETE /devs/me`; no web-specific backend routes exist. Nothing secret is
  in the bundle: only `VITE_API_URL`.
- **Sign-in flow** (US-6, `web/src/services/auth.js`, `services/pkce.js`):
  1. "Entrar com GitHub" makes a 32-byte random PKCE verifier
     (`crypto.getRandomValues`, base64url, 43 characters) and its S256 challenge
     (`crypto.subtle.digest`), stores the verifier in `sessionStorage`
     (`devradar.pkce_verifier`), and navigates to
     `<API_URL>/auth/github?redirect=<web origin>/auth/callback&code_challenge=...&code_challenge_method=S256`.
     Web Crypto needs a secure context: https in production (`http://localhost` works in
     development).
  2. The backend sends the browser back to the fixed callback path `/auth/callback` with
     `?code=` or `?error=sign_in_cancelled|sign_in_failed&reason=`. The app reads those values,
     then immediately replaces the URL with `/` (`history.replaceState`) and removes the
     verifier, before the exchange, so neither can be reused or left in history.
  3. It exchanges `{ code, code_verifier }` at `POST /auth/token` and keeps the token.
  Nothing from the callback URL is used as a navigation target (the app always returns to `/`),
  and `reason` is only a lookup key for a fixed message, never rendered. A callback without a
  stored verifier (e.g. a link forwarded from another browser) fails without calling the
  backend.
  **A callback that does not complete a sign-in never touches a stored session**
  (QA-AUTH2-5): if a token is stored, the app ignores the failed callback and restores that
  session as on any load; only a successful exchange replaces the token. This is the safer of
  the two options: clearing the token instead would let anyone sign a user out by sending a
  crafted `/auth/callback` link, and showing the signed-out view while keeping the token (the
  old behavior) made people believe they were signed out on a shared computer.
- **Deployment: SPA fallback required.** The production build is static files, and GitHub
  sign-in returns to `<web origin>/auth/callback`. The web server must answer every unknown
  path (at least `/auth/callback`) with `index.html`, e.g. nginx `try_files $uri /index.html`,
  Netlify `/* /index.html 200`, or `serve -s build`. Without it the callback is a 404 and
  sign-in cannot finish. The Vite dev server and `vite preview` already do this. Also noted in
  `web/.env.example`.
- **Views:** signed out, only the sign-in button (plus a message after "Login cancelado", a
  failure, or an expired session; the button is also the retry). Signed in, the GitHub username
  and avatar (from `POST /auth/token`, then `GET /auth/me` on every load), "Sair", the
  registration form without a username field, and the dev list. "Salvar" is disabled while a
  registration is in flight (QA-AUTH2-1).
- **Own profile** (US-6 "Already registered"; `App.jsx`, `components/DevForm`). After
  sign-in the app asks `GET /devs/me` (in parallel with `GET /devs`; the form waits with
  "Carregando seu perfil..."). 404: the registration form ("Cadastro", "Salvar", location from
  the browser). A profile: "Meu perfil", the form prefilled with the saved techs ("ReactJS,
  Redux") and saved coordinates (the browser's position is not asked for), "Atualizar"
  (`PUT /devs/me`) and "Excluir meu perfil". Deleting needs an in-page confirmation ("Confirmar
  exclusão" / "Cancelar"), never `window.confirm`, which blocks the page and browser automation.
  After a save the list entry is replaced (`services/devList.js`: matched by `_id`, else by
  `github_id` when both entries have one, else by login in any letter case for a legacy entry;
  so a profile deleted and registered again elsewhere is not listed twice, and two accounts that
  show the same login are never merged; or appended) and the form
  is remounted with the saved values ("Perfil atualizado"; registering also switches to update
  mode); after a delete the entry leaves the list and the form returns to registration ("Perfil
  excluído"). Every button is disabled while a save or delete is in flight. A displaced dev
  (`github_username_stale`, or any login that is not a GitHub login, `services/githubLogin.js`)
  is listed with its name ("Dev sem nome" if the backend cleared a name that was only the old
  login) and "Perfil do GitHub indisponível" instead of a GitHub link
  (`components/DevItem`): the placeholder is no GitHub page, and an old login would open someone
  else's. Coordinates are
  written into the form as plain decimals (`services/coordinates.js`): `String(1e-7)` is "1e-7",
  which the backend rejects, so an unchanged "Atualizar" used to fail (QA-AUTH5-2).
  **Only a 404 with `code: "dev_not_found"` means "no profile"** (QA-AUTH5-1): any other 404
  (e.g. `not_found` from a backend without these routes, or a proxy that does not route
  `/devs/me`) changed nothing, so it is shown as an error and the form stays in update mode.
  A save or delete answered 503 `profile_busy` shows "Perfil ocupado, tente novamente."
  (`services/requestErrors.js`) instead of the backend's text, keeps the typed values and the
  session; any other failure shows the backend's `error: details`.
  Update answered `dev_not_found` (deleted on another device): registration form with "Seu
  perfil não existe mais, cadastre-se novamente" and the values the user typed, so "Salvar"
  registers them. Delete answered `dev_not_found`: treated as done. If `GET /devs/me` fails
  otherwise (server unreachable), or another tab registered meanwhile, the registration form is
  shown and `POST /devs` answers with the existing profile unchanged. The app notices because
  the answer does not hold what was submitted (techs as the backend parses them, coordinates as
  numbers): it then says "Você já tinha um perfil cadastrado (<saved techs>). Os dados que você
  digitou estão no formulário: clique em "Atualizar" para salvá-los.", lists the stored profile
  and keeps the typed values in the update form. As with registration, a change is only sent for the user this tab shows
  (QA-AUTH2-3), and a 401 ends the session. If the stored session cannot be checked (server
  unreachable or timed out, or `GET /auth/me` answers 429), the token is kept and the app shows why ("Muitas
  tentativas em pouco tempo, tente novamente mais tarde" for 429) with "Tentar novamente" and
  "Sair", never a misleading "expired" or signed-out view.
- **"Sair" only ends the session in this browser.** It removes the token from `localStorage`
  (which also signs out the other tabs). There is no server-side logout or revocation: tokens
  are stateless JWTs, so a copy of the token (e.g. taken by XSS before sign-out) stays valid
  until it expires, up to 7 days after sign-in. Revoking sooner would need a server-side
  denylist or a token version per user, which is out of scope (no refresh tokens, Q3).
- **Several tabs** (QA-AUTH2-3): the token in `localStorage` is shared, but each tab only acts
  for the token it validated. A `storage` event on `devradar.session_token` makes the other
  tabs follow: token removed, signed-out view; token changed (another account signed in),
  re-validate with `GET /auth/me` and show that user. Registering re-checks that the stored
  token is still the one the tab shows, and re-validates instead of sending someone else's.
- **Token storage** (`web/src/services/session.js`): `localStorage`
  (`devradar.session_token`), so the session survives reloads and tabs. Trade-off: any script on
  the origin can read it, so an XSS bug would leak a token that stays valid until it expires (no
  revocation). An httpOnly cookie would hide it from scripts, but the API is Bearer-based (no
  cookies, so no CSRF surface) and shared with mobile. Mitigations: React escaping, no
  `dangerouslySetInnerHTML`, no third-party scripts, the token holds no GitHub credentials, and
  serving the build with a strict Content-Security-Policy is recommended.

## Mobile (`mobile/`)

- **Framework:** Expo SDK 57 / React Native.
- **API access:** `mobile/src/services/api.js` and `services/socket.js`,
  read `EXPO_PUBLIC_API_URL` via `src/config.js` (Expo's build-time-inlined env var prefix,
  supported SDK 49+) with a `localhost:3333` fallback. Requests time out after 15 s. The socket
  uses the WebSocket transport only (`transports: ['websocket']`, multi-instance PR2), so it works
  behind a load balancer over several backend instances without sticky sessions.
  - This was previously hardcoded to a developer's LAN IP (BUG-001), which
    blocked CI entirely. Fixed — see `mobile/.env.example`.
- **Location:** uses `expo-location` for the device's current position,
  which becomes the center point for both the map view and the
  `latitude`/`longitude` query params sent to `/search` and the socket
  connection. Asked for only once signed in (the map screen is not mounted before).
- **Screens** (US-7, `src/routes.js`, `src/SessionContext.js`, `services/sessionState.js`). A
  `SessionProvider` holds the session; the navigator only contains the screens allowed in the
  current state (React Navigation's auth-flow pattern), so the map cannot be reached signed out:
  - loading: "Carregando..." while the stored session is checked;
  - signed out: `pages/SignIn.js`, "Entrar com GitHub", plus a message after "Login cancelado",
    a failed sign-in, or an ended session;
  - signed in: the map (`pages/Main.js`, with its "Ver lista" list view) with the GitHub username
    and "Sair" in the header, and `pages/Profile.js`;
  - unavailable: `pages/SessionUnavailable.js`, when the stored session cannot be checked
    (unreachable, timeout, 429): the token is kept, with "Tentar novamente" and "Sair".
- **Sign-in flow** (`services/auth.js`, `services/pkce.js`), the same backend PKCE flow as the
  web:
  1. "Entrar com GitHub" makes a 32-byte verifier from `expo-crypto`'s `getRandomBytes` (the
     platform's cryptographically secure generator), base64url (43 characters), and its S256
     challenge (`digestStringAsync`). The verifier stays in memory for this one sign-in.
  2. It opens `<API_URL>/auth/github?redirect=com.matmss.mobile://auth/callback&code_challenge=...&code_challenge_method=S256`
     with `expo-web-browser`'s `openAuthSessionAsync` (ASWebAuthenticationSession on iOS,
     Custom Tabs on Android), which returns when the browser reaches the redirect URI.
  3. The callback is parsed by hand (React Native's `URL` is unreliable for custom schemes) and
     only accepted if it is exactly the redirect URI plus a query. Closing the browser or
     `error=sign_in_cancelled` shows "Login cancelado"; `sign_in_failed` a message by `reason`
     (a lookup key, never rendered).
  4. `POST /auth/token` `{ code, code_verifier }` returns the token and the user.
  Expo Go cannot finish sign-in: its `exp://` redirect is refused by the backend on purpose
  (QA-AUTH-3). Use a development build (`npm run android` / `ios`).
- **App scheme: `com.matmss.mobile`**, the app's own applicationId / bundle identifier. RFC
  8252 7.1 recommends reverse-domain schemes for native OAuth redirects, and using the store
  identifier ties the scheme to a name the stores keep unique to this app, which makes an
  accidental or malicious clash (another app registering the same scheme to catch the redirect,
  which Android would resolve with a chooser) less likely than with a short word such as
  `devradar`. PKCE already makes an intercepted code useless; this is defense in depth.
  `com.devradar.app` would be reverse-domain too, but of a domain the project does not control
  and tied to nothing. The scheme must be the same in `app.json` (`scheme`), `src/config.js`
  (`APP_SCHEME`), the Android intent filter in `android/app/src/main/AndroidManifest.xml`
  (generated by `expo prebuild`), the iOS URL types in `ios/mobile/Info.plist`
  (`CFBundleURLTypes` → `CFBundleURLSchemes`, generated by `expo prebuild --platform ios`) and the
  backend's `MOBILE_APP_SCHEME` (its default); the iOS bundle identifier
  (`PRODUCT_BUNDLE_IDENTIFIER`, every build configuration in `ios/mobile.xcodeproj/project.pbxproj`)
  is the same string. `dev/tests/mobile/config.test.js` checks all of them. If the package or
  bundle id ever changes, change the scheme with it.
- **Token storage** (`services/session.js`): `expo-secure-store` (iOS Keychain, Android
  Keystore-encrypted storage), key `devradar.session_token`, `WHEN_UNLOCKED_THIS_DEVICE_ONLY`
  (never migrated to another device), excluded from Android Auto Backup by the
  `expo-secure-store` config plugin. Never AsyncStorage. The session survives relaunches until
  the token expires (7 days, Q3). The token is also cached in memory so requests can attach it
  synchronously. **Deleting the app signs out** (BUG-019, fixed 2026-12-17, spec
  `dev/docs/11-reinstall-sign-out-spec.md`): iOS does not remove an app's Keychain items on
  uninstall, so before restoring, `SessionContext.restore` runs `services/installCheck.js` once per
  process. It reads an install marker (`services/installMarker.js`: the file
  `devradar.install-marker` in the app's document directory, `expo-file-system/legacy`, which the
  OS deletes with the app; never in the Keychain or expo-secure-store; outside Android Auto Backup,
  whose rules from the expo-secure-store plugin include only shared preferences; content a
  constant). No marker (first launch after an install): `wipeStoredSession()`, then the marker is
  written, and the store is not read again in that process until `saveToken()` (iOS's delete
  resolves even when `SecItemDelete` failed, QA-R19-2): "Entrar com GitHub", no message. Same path
  on Android (D3), where the store already went with the app. The E2E launch token is taken after
  the check, so a fresh install with one starts signed in. Failures fail toward signed out without
  blocking: an unreadable marker counts as absent; an unwritable one means another wipe next
  launch; a refused delete keeps the old token out of `loadToken` for this process and skips the
  marker, so the next launch retries. In those cases a session saved in the same launch (sign-in
  or E2E launch token) calls `confirmInstall()`, which writes the marker, so the relaunch keeps
  it (QA-R19-1). Each step is bounded at 3 s (`STEP_TIMEOUT_MS`); warnings carry the error
  message only. Residual: a silent iOS delete failure with no sign-in in that launch still writes
  the marker (spec section 11). The first update shipping this cannot tell an update from a reinstall, so
  signed-in users were signed out once (D2, accepted before release).
- **Using the session:** `GET /search` sends `Authorization: Bearer <token>`; the socket sends
  it in the handshake `auth` payload (`socket.auth = { token }`), never in the query. Any 401
  (whatever its body) or a socket `connect_error` with a token code ends the session and shows
  the sign-in screen with "Sessão expirada, entre novamente" (`token_expired`) or "Sua sessão não
  é mais válida, entre novamente" (anything else), never an empty map. As on the web, the token
  is cleared only if a session is active and it is still the token the failing request or
  handshake used: a late 401 for an older session does not end a newer one, and a failure for
  something sent without a token ends nothing (no message after a voluntary "Sair",
  QA-AUTH4-1). The map remembers the token a search was sent with and opens the socket only if
  it is still mounted and that token is still in use; the socket service never connects without
  a token. Other socket refusals (`subscription_invalid`) are only logged; other search failures
  show "Não foi possível buscar devs, tente novamente", except a 503 `profile_busy`, which shows
  "Perfil ocupado, tente novamente." (`services/authErrors.js` `requestFailureMessage`; the app
  makes no profile writes today, so this is the web's mapping kept for any request that gets
  that answer; never an auth failure). If the location cannot be read (services
  off, permission denied or the request failing), the map screen says so with "Tentar
  novamente". A second "Entrar com GitHub" tap during a sign-in is ignored.
- **"Sair"** closes the socket, forgets its token and deletes the token from secure storage.
  Like the web, there is no server-side revocation.
- **Live markers** (US-7 "Live profile update"; `pages/Main.js`, `services/devList.js`,
  `services/socket.js`). The map subscribes once per event for its lifetime (`new-dev`,
  `dev-updated`, `dev-deleted`; one listener each, removed on unmount). `new-dev` and
  `dev-updated` replace the dev's entry in place, so its marker (keyed by `_id`) moves and its
  callout updates without a new search, or add it if it is not on the map (the backend only sends
  devs that match this map's subscription). `dev-deleted` removes it. A dev is the same entry by
  `_id`; else, when both have one, by `github_id` (a dev deleted and registered again has a new
  `_id` but the same account; a renamed dev keeps its account); else, for a legacy entry without
  an id, by `github_username` in any letter case. Two accounts that show the same login (one
  renamed away) are never merged. A push without a usable `location.coordinates` or `techs` is
  ignored. A displaced dev (`dev-updated` with `github_username_stale` and a placeholder login)
  keeps its marker; its callout shows its name ("Dev sem nome" if cleared), says "Perfil do
  GitHub indisponível" and does not open the
  Profile screen, and `pages/Profile.js` itself only opens a WebView for a valid GitHub login
  (`services/githubLogin.js`). A stored token from before GitHub ids were captured gets `token_invalid` on launch, so
  the app shows the sign-in screen ("Sua sessão não é mais válida, entre novamente"). Mobile has no
  registration or profile editing screen.
- **Nearby list** (spec `dev/docs/12-nearby-list-spec.md`, BUG-017 mitigation;
  `components/NearbyList.js`, `services/nearbyList.js`). Once the map is shown, the
  `nearby-list-toggle` button ("Ver lista" / "Ver mapa", top right below the search form) swaps
  the map for a list of the same `devs` state (no separate fetch or filter): a `FlatList` keyed by
  `_id`, sorted nearest first from the last successful search's latitude/longitude (haversine on
  6378.1 km, as the backend; ties by name, then `_id`), so live pushes land in their sorted place.
  The `MapView` is never unmounted: an opaque backdrop covers it and it is hidden from screen
  readers while the list is shown, so its region, markers and the socket are untouched and toggling
  searches nothing. Rows show name ("Dev sem nome"), techs, bio, and a "Ver perfil" button
  (`navigation.navigate('Profile', ...)`) only when `githubLoginOf` gives a login, else "Perfil do
  GitHub indisponível"; the row itself is not touchable. A row's details are one accessibility
  element, the button another ("Ver perfil de <name> no GitHub"). Each successful search announces
  its result count, a failed one its error, and a toggle
  press the view now shown (`announceForAccessibilityWithOptions`, `queue: true`); pushes announce
  nothing. In the list view the search error sits above the rows, outside the scrolling list. The
  map's wrapper View is `collapsable={false}`, or Fabric would re-parent the native map on every
  toggle (QA-N17-1). Android markers are still
  invisible to Espresso/Maestro (BUG-017), so the E2E suites check search results and live pushes
  on Android through the list's testIDs (`qa/mobile-tests/README.md`).

## Data flow: registering a dev and seeing it live elsewhere

1. A signed-in client (web; mobile has no registration screen) submits `POST /devs` with its
   session token and `techs`, `latitude`, `longitude`.
2. Backend takes the GitHub account (id and login) from the token and looks
   for its dev (by `github_id`, or a legacy dev by login, which it claims); if
   there is none, builds the dev from the profile captured at sign-in (no
   GitHub call), turns the submitted lat/long into a GeoJSON point, and
   persists the `Dev` with the account's `github_id`.
3. Backend computes which currently-connected sockets have a search radius
   and tech filter that the new dev matches, and emits `new-dev` to just
   those sockets; then it publishes the event to the `dev_events` bus, and every other backend
   instance does the same matching for its own sockets.
4. Any signed-in client with an open socket connection whose filters match sees the
   new dev appear on their map without polling or refreshing.

Updating and deleting follow the same path: the web app sends `PUT /devs/me` or
`DELETE /devs/me`, the backend changes the token account's dev, then emits `dev-updated` (to the
sockets matching the new position and techs) or `dev-deleted` (to those matching the last ones),
and the mobile map moves or removes the marker.

## Known architectural constraints worth designing around

- **Logins are as fresh as their owners' last sign-in.** DevRadar never asks GitHub about other
  users. A dev whose owner renamed their GitHub account keeps showing the old login until the
  owner signs in, or until the login's new holder signs in or registers, which displaces it (then
  it shows its name with no GitHub link until its owner signs in). Nobody depends on someone else
  signing in to register: their own sign-in or registration frees their login.
- **A guarded legacy dev with a newer login state logs on every registration.** `POST /devs`
  has no rate limit, so with such a dev (hand-edited data only: a legacy dev has no
  `github_username_seen_at` unless someone wrote one) each `POST` by the login's holder answers
  409 and logs one "claim refused" warning, without bound.
- **Retries are bounded.** A write that takes a login starts over at most three times for a lost
  race (`MAX_ATTEMPTS`); a round that displaced the holder starts over without using one up
  (QA-CG-2), and all rounds are capped at nine (`MAX_ROUNDS`), after which it answers 503
  `profile_busy` with `Retry-After: 1` (a legacy claim that loses three races in a row too).
- **Login ordering trusts the server clock.** Reads are compared by the backend's `Date.now()`
  at the callback. A clock that steps back between two sign-ins of different accounts could make
  the later read look older; a step back within one sign-in is clamped (QA-AUTH6-5).

- **Socket identity is checked once.** The socket handshake verifies the token, but an open
  socket keeps receiving pushes after its token expires (Q6), and nothing server-side ends it
  (no revocation; "Sair" only closes the app's own socket). Closing sockets at expiry would
  need a timer per socket keyed on the token's `exp`.
- **Profile is a sign-in snapshot.** Registration uses the GitHub profile as
  of sign-in; an existing dev only picks up GitHub changes when its owner
  signs in again and saves (`PUT /devs/me`). A save from a session signed in
  before a GitHub change writes the older snapshot.
- **Live pushes follow the new state only.** `dev-updated` reaches the maps that
  match a dev's new position and techs (Q4); a map that only matched the old
  ones keeps a stale marker until it searches again. A map that misses a push
  (socket down, app in background) also only catches up on its next search.
- **Single MongoDB collection, no pagination.** `GET /devs` returns
  everything. Fine at seed-data scale; will need pagination or a stricter
  default radius before this is a real dataset.
