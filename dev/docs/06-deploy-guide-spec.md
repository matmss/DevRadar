# DevRadar: the multi-instance deploy guide (multi-instance PR4)

Status: **decided, delivered by DEV** as `dev/docs/07-deploy-guide.md`. Documentation only. The PO
wrote the scope and the acceptance criteria against `main` at `94323ab`. DEV then checked every
claim against `dev/backend/src` and changed the ACs where the code says something else (section 8).
It follows the multi-instance phases PR0 to PR3 (`dev/docs/00-architecture.md`, "Live push bus"
and "Account leases"), which are the source of the design. The guide is the operator's view of
that design: it links to it and does not re-derive it.

## 1. Problem

Since PR3 the backend can run as several instances behind a load balancer. Sign-in state, rate
limits, live pushes and per-account write order are shared through MongoDB. Nothing tells a
deployer how to do it, though. Which settings must be identical on every instance? What does
the proxy have to pass on? What happens on a restart, a rolling deploy or a MongoDB outage?
Which log lines matter? The answers are spread over `CLAUDE.md`, the architecture doc, code
comments and `.env.example`. Some of them (startup with MongoDB down, how a hop-count
`TRUST_PROXY` treats a client that bypasses the proxy) are written down nowhere.

`release.yml` publishes only the web build and says that no deployment target is defined. The
guide does not invent one.

## 2. Decided behaviour

- **One operator guide**, `dev/docs/07-deploy-guide.md`, platform-neutral. Every statement in it
  matches today's code: every number, env var, default, log line and behaviour. Anything that
  was not checked is listed under "Not verified".
- **nginx appears only as an illustrative sample**, labelled as not tested in this repo.
- **MongoDB Atlas is not asserted.** It goes under "Not verified".
- **The guide describes today's behaviour.** There is no health endpoint and no SIGTERM handler.
  These are planned follow-ups: PR5 (`dev/docs/08-health-endpoint-spec.md`) and PR6
  (`dev/docs/09-graceful-shutdown-spec.md`). The guide's procedures work without them and get
  updated when they land.
- **No code change.** Only docs and comments change: the guide, this spec, links in `CLAUDE.md`,
  `dev/docs/00-architecture.md`, `README.md` and `dev/backend/.env.example`, and the accuracy
  fixes of the AC-16 amendment (section 8).

## 3. User stories

- **US-1** As a deployer, I want one document listing the prerequisites and the shared
  configuration, so that two or more backend instances behave as one service.
- **US-2** As a deployer, I want the proxy, WebSocket and web-hosting requirements spelled out, so
  that sign-in, live pushes and rate limits work behind a reverse proxy.
- **US-3** As an operator, I want to know how startup, shutdown, rolling deploys and MongoDB
  outages behave, which log lines to watch, and the known limits, so that I can run and
  monitor the service without reading the source.

## 4. Acceptance criteria

Each AC is checked by reading the guide against the named code or doc. "The guide states X"
means a reviewer can find X in the guide and confirm it in the source.

**AC-1 Prerequisites and topology**
```
Given the guide's prerequisites
Then it states MongoDB 4.4+, a standalone mongod is enough, and no replica set, change streams,
     Redis or transactions are needed
And every instance uses the same MONGO_URI and database
And it lists the shared collections: devs, auth_one_time, rate_limits, account_leases, and the
    capped dev_events (16 MB / 50000 documents)
And it states which indexes are built at startup and by what: Dev.init() for the devs indexes;
    AuthOneTime, RateLimit and AccountLease init() in index.js for the TTL indexes
And it states that dev_events is created capped on first use
And it states that index builds are idempotent, so instances can start at the same time, and
    that a failure is logged ("Could not build the Dev indexes. ..." /
    "Could not build the auth_one_time / rate_limits / account_leases TTL indexes:") and the
    server keeps running
And it states that a non-capped dev_events that holds other documents leaves that instance
    with local pushes only (error log), and that an uncapped one holding only bus documents is
    re-created capped automatically
And it lists the database operations the code needs (including createCollection, createIndex,
    listCollections and dropCollection) and marks the exact role as not verified
```

**AC-2 Shared configuration table**
```
Given the guide's configuration table
Then each variable (MONGO_URI, NODE_ENV, PORT, JWT_SECRET, GITHUB_CLIENT_ID,
     GITHUB_CLIENT_SECRET, GITHUB_CALLBACK_URL, CORS_ORIGINS, MOBILE_APP_SCHEME, TRUST_PROXY,
     AUTH_RATE_LIMIT_MAX, AUTH_SESSION_RATE_LIMIT_MAX, PROFILE_RATE_LIMIT_MAX) has: required or
     optional, whether it must be identical on every instance, and the failure when it is wrong
And JWT_SECRET: identical everywhere (else token_invalid on another instance); in production
    required and at least 32 characters, enforced at startup by config/auth.js; outside
    production a random per-process fallback
And GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET: production refuses to start without them; they are
    kept out of web and mobile bundles
And GITHUB_CALLBACK_URL: the one public URL (the load balancer's), equal to the GitHub OAuth
    App's callback; it works on any instance because the state is in MongoDB
And CORS_ORIGINS: lists the web origin, never the API's own origin; it is also the browser
    redirect allow-list; requests without an Origin are not affected
And MOBILE_APP_SCHEME: equals app.json, has the shape .env.example gives, and Expo Go is refused
And the three rate-limit maxima are counted across instances, should be equal everywhere, and
    an invalid value silently falls back to the default
```

**AC-3 Shared state, no sticky sessions**
```
Given the guide's shared-state section
Then it lists what is shared (OAuth state, one-time codes, rate-limit counters, account leases,
     live push events) and what is per instance (sockets, local write queues)
And it states that the mobile app is WebSocket-only and the web app has no socket, so no sticky
    sessions are needed
And it states that old mobile builds that use polling need sticky sessions or a single
    instance (architecture "Live push bus", "Deployment")
And it states that scripts/legacy-devs.js takes no lease and sends no event, reads MONGO_URI
    from the environment or dev/backend/.env, is a dry run unless --apply, and that clients see
    its changes on their next search or reconnect
```

**AC-4 Reverse proxy and TRUST_PROXY**
```
Given the guide's proxy section
Then it explains TRUST_PROXY: off by default; a hop count (preferred by .env.example); an
     address list; "true" only behind a proxy that overwrites X-Forwarded-For; an invalid
     address stops the server at startup
And without it every client shares the proxy's IP and rate-limit bucket
And with a hop count or "true", every peer is trusted, so a client that reaches an instance
    directly picks its own rate-limit IP and X-Forwarded-Host; instances must only be
    reachable through the proxy, or TRUST_PROXY must be an address list
And it explains the Socket.io own-origin check of config/cors.js: Host, or the first
    X-Forwarded-Host when the peer is trusted; the scheme only picks the default port; an
    http:// Origin matches a TLS request to the same host
And the proxy must pass the Host (with port) the client dialled
And WebSocket needs Upgrade/Connection forwarded and a proxy read timeout above Socket.io's
    ping interval (25 s, a Socket.io default that DevRadar does not change)
```

**AC-5 Sample nginx config**
```
Given the guide's nginx sample
Then it is labelled "illustrative, not tested in this repo"
And it has an upstream of 2+ instances without ip_hash, /socket.io/ (Socket.io's default path,
    which websocket.js does not change) with the upgrade headers, proxy_http_version 1.1 and a
    long read timeout, and Host, X-Forwarded-For, X-Forwarded-Proto and X-Forwarded-Host
And it pairs with TRUST_PROXY=1
```

**AC-6 Web hosting and mobile**
```
Given the guide's client sections
Then the web section states the SPA fallback for /auth/callback (dev/web/.env.example,
     architecture "Web", "Deployment: SPA fallback required"), VITE_API_URL inlined at build
     time, the build/ output, and that release.yml publishes only the web zip, with no deploy
     target and no backend artifact
And the mobile section covers EXPO_PUBLIC_API_URL (inlined), the scheme com.matmss.mobile matching
    app.json, the Android intent filter, Info.plist and MOBILE_APP_SCHEME, and that Expo Go
    cannot sign in
```

**AC-7 Clock assumptions**
```
Given the guide's clock section
Then it states that MongoDB's clock ($$NOW) decides state and one-time-code expiry, rate-limit
     windows and lease expiry, and that mongod's Timestamp is the bus resume point
And it states that instance clocks are still used for: the login order (login_read_at is the
    instance's Date.now() at the callback, compared with github_username_seen_at written from
    another session's login_read_at) and session-token iat/exp
And it states the mongod clock-step behaviour: a step back is tolerated (a lease blocks at most
    one more lease length; the bus restarts at its marker and logs it; documents dated ahead
    are skipped, with the architecture's residual risk); a step forward of more than 10 s
    expires live leases early
And it recommends NTP on the mongod host and on every instance host, and claims no more
```

**AC-8 Startup and health**
```
Given the guide's startup section
Then it states the order in index.js: .env from the working directory, the MONGO_URI check,
     assertAuthConfig (refuses to start in production), the app (TRUST_PROXY parsed), the
     MongoDB connect (not awaited), the index builds, then listen and
     "Server listening on port N"; the bus starts tailing when the server listens, once
     mongoose is connected
And it states that "Server listening" comes before MongoDB is connected, and that any failure
    of the first MongoDB connection makes the process exit with code 1 (unreachable or an
    unresolvable mongodb:// host after about 30 s; bad credentials or an unresolvable
    mongodb+srv:// SRV record within about a second)
And it states that there is no health or readiness endpoint and gives stopgaps, each with its
    limit: a JSON 401 from GET /devs (process up, MongoDB not checked); a 401 from GET /auth/me
    (its rate limiter has just made a MongoDB round trip, so MongoDB answered; the bus is not
    checked); GET /auth/github (its sign-in limiter also runs first; 400 redirect_invalid in
    production, 503 not_configured only outside production; each call uses one sign-in request
    of the IP's budget); none of them is a readiness check
And no endpoint is added in PR4
```

**AC-9 Shutdown and rolling deploys**
```
Given the guide's shutdown section
Then it states that index.js registers no SIGTERM/SIGINT handler, so a stop kills the process
     without context.close(): sockets drop and clients reconnect through the proxy; leases it
     held expire within 15 s, and in that time writes of those accounts wait their 5 s budget
     and may get 503 profile_busy (Retry-After: 1); writes in flight may or may not finish
And it states that context.close() exists (idempotent, bounded at 2 s even with MongoDB down)
    but is only called when the HTTP server closes, and that graceful shutdown is PR6
And the rolling-deploy procedure is a numbered checklist consistent with that: remove from the
    pool, drain, stop, start the new version, check it (not just the "Server listening"
    line), add it back, then the next instance
And the mixed-version window is stated honestly (marked "not verified" where unknown)
And clients reconnect and catch up missed pushes on their next search
```

**AC-10 MongoDB outage**
```
Given the guide's outage section
Then it states fail-closed: auth, rate-limit and lease store errors give 500 internal_error;
     GET /auth/me fails too; the one exception is the callback after the state was spent
     (redirect with error=sign_in_failed&reason=sign_in_unavailable)
And a busy lease gives 503 profile_busy for writes; sign-in still succeeds
    (refreshLoginAtSignIn catches both errors)
And the bus: backoff 100 ms doubling to 5 s, one warn line per failure, no crash; more than
    1000 queued events drops the oldest; a failed insert drops its batch; local pushes still
    work; clients catch up on their next search
And reconnection after a drop is the MongoDB driver's (DevRadar sets no connection options);
    anything beyond that is marked not verified
And recovery needs no restart (except the startup case of AC-8)
```

**AC-11 Observability table**
```
Given the guide's log table
Then every line is quoted verbatim or by prefix from the source, with level, meaning and action:
     startup and configuration, the bus (devEventBus.js, devEvents.js), the leases
     (accountLeases.js), ownership and request errors, sign-in and GitHub
And it states what is never logged (tokens, secrets, request bodies, bus payloads) and which
    lines do carry account ids, logins or driver messages
And it names the missing signals: no metrics endpoint, no structured logs
```

**AC-12 Limits and residual risks**
```
Given the guide's limits section
Then it lists, briefly, each with a pointer to the architecture section: unrepaired missed
     events; the 5 s re-open overlap vs out-of-order inserts; cross-instance writes serialized
     but not FIFO; no fencing on a standalone mongod; renewal for at most 60 s; acquire wait 5 s
     (1 s at sign-in); the 2 s watermark wait and the 10 s superseded window; the 2 s publish
     wait; the capped collection size; the 30 x 50 techs caps; the 2048-byte token budget
And mobile bugs (BUG-016, BUG-019) only where they touch deployment, pointing to
    qa/docs/05-bug-tracker.md
```

**AC-13 "Not verified"**
```
Given the guide's "Not verified" section
Then it lists at least: instances on separate hosts behind a real proxy; fairness with 3+
     instances under load; mobile WebSocket and Origin on real phones; the nginx sample; TLS
     termination; MongoDB Atlas
And each says what was verified and what was not
And nothing in the guide claims a check that was not done
```

**AC-14 Truthfulness against the code (review gate)**
```
Given every number, env var, default and log line in the guide
Then each one is in dev/backend/src or .env.example with the same value
And the guide cites the architecture section instead of re-deriving the design
And any claim not in the architecture doc is flagged in the PR description
```

**AC-15 Links**
```
Given the change
Then CLAUDE.md (Backend commands, Push bus and account-lease paragraphs), 00-architecture.md
     ("Live push bus" Deployment, "Account leases" Lifecycle), README.md and
     dev/backend/.env.example point to the guide, and every link resolves
And the guide opens with who it is for, what it assumes, and a numbered table of contents
```

**AC-16 No regression**
```
Given the change
Then no *.jsx or package*.json file changes, and a *.js file changes only in comments, so no
     suite needs a new run
And CLAUDE.md stays accurate: its multi-instance paragraphs gain a link, plus fixes to text that
    the code contradicts (as do README.md and 00-architecture.md; amended 2026-12-15, section 8)
```

## 5. Docs to update (part of done)

- New: `dev/docs/07-deploy-guide.md` (the guide) and this spec.
- `CLAUDE.md`: a one-line pointer in the Backend commands block, and links in the "Push bus" and
  account-lease paragraphs.
- `dev/docs/00-architecture.md`: links from "Live push bus" (Deployment) and "Account leases"
  (Lifecycle).
- `README.md`: a docs link to `dev/docs/` (today it lists only `qa/docs/`).
- `dev/backend/.env.example`: a header comment that points to the guide.
- `.github/workflows/release.yml`: no change (its comment already says there is no deploy target).
- PR5 and PR6 specs (`08-health-endpoint-spec.md`, `09-graceful-shutdown-spec.md`, status
  proposed) are added on the same branch. The guide's "Known gaps" links to them.

## 6. Out of scope

- Any app code change, and any new test or QA scenario.
- Gaps that need code. They are listed in the guide's "Known gaps" and in the PR description:
  - **F-1:** no health or readiness endpoint. Planned as PR5, `08-health-endpoint-spec.md`.
  - **F-2:** no graceful shutdown on SIGTERM/SIGINT. Planned as PR6,
    `09-graceful-shutdown-spec.md`.
  - **F-3:** no metrics and no structured logging.
  - **F-4:** old polling clients only work against one instance or with sticky sessions.
    Decide whether to drop polling once those builds have aged out.
- Redis, a replica set, change streams, transactions or fencing tokens.
- A Dockerfile, compose or Kubernetes manifests, a CI deploy job or backend release automation,
  infrastructure as code, and a TLS or certificate guide.
- Changing the legacy CLI so that it takes leases or publishes events.
- Real multi-host tests, load tests with 3+ instances, and tests on phones. The guide records
  them as not verified.
- Further mobile or web client changes.

## 7. Questions for the user (decided 2026-12-14)

1. **Numbering:** this spec is `06-deploy-guide-spec.md` and the guide is
   `07-deploy-guide.md`.
2. **Follow-ups F-1 and F-2:** a health endpoint (PR5) and graceful shutdown (PR6) each get their
   own spec (`08`, `09`). The guide describes today's behaviour and is updated when they land.
3. **Platform:** platform-neutral. nginx is an untested illustration only. MongoDB Atlas is
   listed under "Not verified" and its compatibility is not asserted.

## 8. Corrections made against the code (DEV, before writing the guide)

The PO's draft asked for some claims to be checked first. The checks below changed the ACs above.

- **Clocks (AC-7).** The draft said MongoDB's clock decides the login displacement and that
  instance clocks are never compared. That is wrong for logins. `login_read_at` is the
  instance's `Date.now()` at the callback (`AuthController.js`). `github_username_seen_at` is
  written from the `login_read_at` of whichever session took the login, which may have been
  issued on another instance. The architecture doc already says so ("Login ordering trusts the
  server clock"; "Clocks"). Token `iat`/`exp` are also instance clocks. So the guide asks for
  NTP on the instance hosts as well as on the mongod host.
- **JWT_SECRET length (AC-2).** Enforced: `config/auth.js` refuses to start in production with a
  secret shorter than 32 characters.
- **Startup (AC-8).** `mongoose.connect` runs before `listen` and is not awaited.
  "Server listening on port N" is logged before MongoDB is connected. Every failure of the first
  connection is unhandled and exits with code 1: unreachable or an unresolvable `mongodb://` host
  after about 30 s (`MongooseServerSelectionError`); bad credentials or an unresolvable
  `mongodb+srv://` SRV record within about a second (`MongoServerError: Authentication failed.`,
  `querySrv ENOTFOUND ...`). This was
  run locally on 2026-12-14 (DEV) and 2026-12-15 (QA) with the lockfile's dependencies. So
  "Server listening" alone is not a sign that a new instance is good.
- **Health stopgaps (AC-8).** `GET /auth/me` runs its MongoDB rate limiter before `requireAuth`,
  so its 401 shows that MongoDB answered. A 401 from `GET /devs` does not. `GET /auth/github`
  also runs its (sign-in) limiter first. Its 503 `not_configured` can only happen outside
  production; in production it answers 400 `redirect_invalid` without a query.
- **TRUST_PROXY (AC-4).** With a hop count or `true`, Express trusts every peer at hop 0.
  This was checked with the lockfile's Express. So a client that reaches an instance directly
  can choose its rate-limit IP and its `X-Forwarded-Host`. Only an address list limits that to
  the proxy.
- **Socket.io ping (AC-4).** DevRadar sets no ping options. The defaults are
  `pingInterval` 25 s and `pingTimeout` 20 s (engine.io in the lockfile).
- **nginx (AC-5).** `$host` drops the port, and the own-origin check compares ports. So the
  sample forwards `$http_host`.
- **Database rights (AC-1).** Besides CRUD, `createCollection` and `createIndex`, the bus also
  calls `listCollections` and `dropCollection`. The guide lists them and does not assert a role.
- **Log lines (AC-11).** All were checked against the source. The draft missed several
  (publish failure, fell behind, dated ahead, release failure, the sign-in code store,
  express-rate-limit's own validation errors). The guide adds them. Not every line is free of
  identifiers: index-build and unhandled errors print driver messages and stacks, and the
  claim-guard line names a login and ids.
- **Rate-limit maxima (AC-2).** An invalid value falls back to the default without a warning
  (`rateLimit.js` `limitFromEnv`).
- **Bus backoff (AC-10).** The code resets the backoff only once a cursor has stayed open 5 s,
  or an attempt took 5 s without opening one. It never resets after a delivery, which the
  architecture doc used to say. The guide follows the code, and the
  architecture doc is fixed (below).

**Amendment to AC-16 (user decision, 2026-12-15, after QA's review of PR4).** Inaccuracies found
while writing the guide are fixed in this PR instead of being left as follow-ups. Allowed:
comment-only edits in `*.js` files, and accuracy fixes in `CLAUDE.md`, `README.md` and
`00-architecture.md`. Still no code, `*.jsx` or `package*.json` change. Done:

- `CLAUDE.md` "Push bus": a re-open starts from the last `ts` minus 5 s, not with a "1 s overlap"
  (`OVERLAP_SECONDS = 5`).
- `README.md` "How the pieces connect" and the GitHub integration line: GitHub sign-in,
  token-protected routes including `/devs/me`, `POST /devs` from the token with no GitHub call,
  live pushes over Socket.io and the bus.
- `dev/backend/src/config/cors.js` comment: `X-Forwarded-Host` is honoured whenever Express trusts
  the peer, so with a hop count or `true` a direct client can set it.
- `00-architecture.md` "Live push bus": the backoff resets only after a cursor stayed open 5 s
  (or an attempt took 5 s without opening one), not after a delivery.

**QA's review (2026-12-15)** confirmed the corrections above and added facts that are now in the
guide:

- every failed first connection exits with code 1, not only an unreachable server (an
  unresolvable `mongodb://` host after about 30 s like an unreachable one; bad credentials or an
  unresolvable `mongodb+srv://` SRV record within about a second);
- an empty `MOBILE_APP_SCHEME` disables mobile redirects silently;
- the `JWT_SECRET` warning comes at first use, not at startup;
- Node.js 20.19+, and the MongoDB versions tested;
- MongoDB outages make reads fail too, with one measured case;
- express-rate-limit's messages were seen in a run;
- more lines that carry identifiers;
- what the `GET /auth/github` probe shows;
- the iOS `Origin` was inferred, not captured;
- proxy re-sends of `PUT`/`DELETE`;
- the lease watermark stays stored;
- the login order under clock skew.
