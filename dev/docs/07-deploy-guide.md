# DevRadar: running several backend instances (deploy guide)

**Who this is for.** This guide is for whoever deploys and operates the DevRadar backend
(`dev/backend/`) as two or more instances behind a load balancer. It also covers the web build
and the mobile app builds that talk to it.

**What it assumes.** You can run Node.js processes and a MongoDB server, and you can configure a
reverse proxy or load balancer. It names no platform: the project has no deployment target
(`.github/workflows/release.yml` publishes only the web build). The design behind every behaviour
here is in [`00-architecture.md`](00-architecture.md) ("Live push bus", "Account leases",
"Authentication"). This guide links to it and does not repeat it. The scope and acceptance
criteria of this guide are in [`06-deploy-guide-spec.md`](06-deploy-guide-spec.md).

**What it describes.** This is the code as of PR6 (December 2026). It has liveness and
readiness endpoints, `GET /healthz` and `GET /readyz` (section 9), and a **graceful shutdown**
on `SIGTERM`/`SIGINT` (section 10). Anything the guide could not check is listed in section 15,
"Not verified".

## Contents

1. [Topology and prerequisites](#1-topology-and-prerequisites)
2. [Configuration](#2-configuration)
3. [What is shared and what is per instance](#3-what-is-shared-and-what-is-per-instance)
4. [Reverse proxy, TRUST_PROXY and WebSockets](#4-reverse-proxy-trust_proxy-and-websockets)
5. [Sample nginx configuration (illustrative, not tested)](#5-sample-nginx-configuration-illustrative-not-tested)
6. [Hosting the web client](#6-hosting-the-web-client)
7. [Mobile app builds](#7-mobile-app-builds)
8. [Clocks](#8-clocks)
9. [Startup and health](#9-startup-and-health)
10. [Shutdown and rolling deploys](#10-shutdown-and-rolling-deploys)
11. [MongoDB outages](#11-mongodb-outages)
12. [Logs to watch](#12-logs-to-watch)
13. [Limits and residual risks](#13-limits-and-residual-risks)
14. [Known gaps and planned follow-ups](#14-known-gaps-and-planned-follow-ups)
15. [Not verified](#15-not-verified)

## 1. Topology and prerequisites

```
 browsers ──▶ web host (static build/, SPA fallback)
                 │ HTTPS API calls
 browsers ───────┴─▶ reverse proxy / load balancer ──▶ backend instance A ─┐
 mobile app ────────▶   (HTTP + WebSocket, no      ──▶ backend instance B ─┼─▶ one MongoDB
                         sticky sessions)          ──▶ ...                 ─┘    (same database)
```

- **MongoDB 4.4 or later.** A standalone `mongod` is enough. No replica set, change streams,
  Redis or transactions are needed: every shared operation is a single-document atomic update
  or a capped-collection cursor (`dev/backend/.env.example`; architecture "Live push bus" and
  "Account leases").
  - 4.4 is the MongoDB driver's floor (`MIN_SUPPORTED_SERVER_VERSION` `'4.4'` in driver 7).
  - The QA suites run against mongod 8.3.16 (the default of `mongodb-memory-server` 12, since
    #110; before that 7.0.x). On 4.4.29 only a startup smoke test was run (QA, 2026-12-15). See
    section 15.
- **Every instance uses the same `MONGO_URI` and the same database.** That shared database is how
  the instances act as one service. Two instances pointed at different databases are two
  separate services.
- **Shared collections** (all in that one database):

  | Collection | Holds | Created by |
  |---|---|---|
  | `devs` | the developer profiles | Mongoose (model `Dev`) |
  | `auth_one_time` | OAuth `state` (10 min) and one-time sign-in codes (60 s), stored by hash | Mongoose (model `AuthOneTime`) |
  | `rate_limits` | rate-limit counters, 15-minute windows | Mongoose (model `RateLimit`) |
  | `account_leases` | one lease per account whose write is running; a released lease stays stored (`owner` null) as the last-event watermark until the TTL index removes it | Mongoose (model `AccountLease`) |
  | `dev_events` | the live push bus: **capped**, 16 MB / 50000 documents | the first instance that needs it, created capped |

- **Indexes are built at startup** by `dev/backend/src/index.js`:
  - `Dev.init()` builds the `devs` indexes: the `2dsphere` index on `location`, the partial
    unique `github_id_unique`, and the unique case-insensitive `github_username_unique_ci`.
  - `AuthOneTime.init()`, `RateLimit.init()` and `AccountLease.init()` build the three TTL
    indexes. These only clean up. Expiry itself is checked on every read by MongoDB's clock,
    so correctness never waits for them.
  - Building an index that already exists does nothing, so **any number of instances can start
    at the same time**. A failure is logged (section 12) and the server keeps running:
    - A failed Dev index build usually means legacy developers whose logins differ only in
      letter case. Merge them with `node scripts/legacy-devs.js` (runbook in
      `00-architecture.md`), then restart.
    - A failed TTL index build only means expired documents are not removed.
  - The index builds are not awaited, and readiness does not wait for them either (section 9).
    On the very first start against an empty database, the server can take requests for a moment
    before the unique indexes exist (`models/Dev.js`).
- **`dev_events` must be capped:**
  - **A `dev_events` that is not capped and holds other documents:** that instance logs an
    error and runs **local-only**. Its pushes reach only its own sockets, and `GET /readyz`
    answers 503 (section 9). Fix: drop the
    collection (it only ever holds live events) or `convertToCapped`, then restart.
  - **One that is not capped but holds only bus documents:** an insert re-created it after a
    drop. It is dropped and created capped again automatically, with one warning.
- **Database user rights.** Besides find, insert, update and delete (including
  `findOneAndUpdate` and `findOneAndDelete`), the code calls `createIndex`, `createCollection`
  (the capped `dev_events`), `listCollections` and `dropCollection` (the re-create case above),
  plus the `ping` command for readiness (section 9), which needs no privilege.
  MongoDB's built-in `readWrite` role on the database is documented to include all of these.
  The tests run without access control, so a least-privilege user is **not verified**
  (section 15).
- **Node.js 20.19 or later.** Mongoose 9 and MongoDB driver 7 require it (their `engines`). CI
  runs the current LTS (`lts/*`).
- **Dependencies:** install with `npm ci` in `dev/backend` from the committed lockfile. The backend has no build step. Start it with `node src/index.js`. `npm run dev` is
  nodemon and is meant for development.

## 2. Configuration

All backend settings are environment variables (`dev/backend/.env.example`).

`index.js` loads a `.env` file from the **working directory** (dotenv), so either start the
process from `dev/backend/` or set real environment variables. Variables already set in the
environment win over `.env`.

| Variable | Required? | Same on every instance? | Default | When it is wrong |
|---|---|---|---|---|
| `MONGO_URI` | Yes | **Yes**: same server and database | none | Missing: the process throws `Missing MONGO_URI environment variable...` and exits. The first connection (section 9): unreachable, a server selection timeout, a network error or a DNS lookup with no usable answer (an unresolvable host, an SRV/TXT lookup of a `mongodb+srv://` URI that times out, is refused, fails or finds no record) is retried without limit (backoff 1 s doubling to 30 s), and nothing listens meanwhile; bad credentials, a malformed URI (also a misformatted `mongodb+srv://` host name such as `cluster0..example.net`, `EBADNAME`) or any other error exit with code 1 as soon as the driver reports them (usually within about a second). Credentials missing from the URI while the server requires them are not a connect error: the instance connects and listens, then its MongoDB operations fail (section 9). A different database per instance: the instances stop sharing anything. |
| `NODE_ENV` | Set `production` | **Yes** | unset | Without `production`, missing GitHub credentials and `JWT_SECRET` are not caught at startup: each instance then makes up its own random secret, and tokens from one instance are `token_invalid` on another. |
| `PORT` | No | No | `3333` | The instance listens on every network interface on this port (there is no host setting). Make it reachable only from the proxy (section 4). Checked at startup before connecting to MongoDB: anything but a number from 1 to 65535 exits 1 with `Invalid PORT ...`; a port in use exits 1 with `Could not listen on port ...` once MongoDB is connected (section 9). |
| `JWT_SECRET` | Yes in production | **Yes** | random per process outside production | Different values: a token from one instance is `token_invalid` on another, so users get signed out at random. In production the server refuses to start without it, or with fewer than 32 characters (`config/auth.js`). Outside production it falls back to a random per-process secret and warns `JWT_SECRET is not set...` the first time a token is signed or checked (not at startup). That is fatal with several instances. Tokens last 7 days, and changing the secret signs everyone out. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Yes in production | **Yes** | empty | In production the server refuses to start without them. Outside production, `GET /auth/github` answers 503 `not_configured`. They are backend-only: never put them in a web or mobile build. |
| `GITHUB_CALLBACK_URL` | Yes | **Yes** | `http://localhost:3333/auth/github/callback` | It must be the **public** URL of the load balancer (`https://<api host>/auth/github/callback`), not an instance's address, and it must equal the callback registered in the GitHub OAuth App. GitHub's redirect can land on any instance: the `state` lives in MongoDB. |
| `CORS_ORIGINS` | Yes | **Yes** | `http://localhost:3000,http://127.0.0.1:3000,http://localhost:8081` | Comma-separated browser origins. List the web app's exact origin (scheme, host and port, no trailing slash). It is also the sign-in redirect allow-list, so a missing origin breaks both the API calls and sign-in for that site. **Do not list the API's own origin.** Requests without an `Origin` header (the mobile app's HTTP calls, curl) are not affected. |
| `MOBILE_APP_SCHEME` | Yes, if you ship the app | **Yes** | `com.matmss.mobile` | Must equal `"scheme"` in `dev/mobile/app.json`. Allowed shape: lowercase letters and digits in dot- or hyphen-separated groups. Web and OS schemes (`http`, `https`, `intent`, `exp`, ...) are refused, so Expo Go cannot finish sign-in. A refused value disables mobile sign-in redirects and logs `Auth configuration warning: ...` at startup. **Unset means the default, but set and empty means disabled, with no log line** (`config/auth.js`). For every other variable here, empty is the same as unset. |
| `TRUST_PROXY` | Yes behind a proxy | **Yes** | off | See section 4. An invalid address makes the process throw at startup (Express: `invalid IP address`). |
| `AUTH_RATE_LIMIT_MAX` | No | Should be | `60` | Sign-in requests (`GET /auth/github`, the callback, `POST /auth/token`) per IP per 15 minutes. A sign-in uses 3. |
| `AUTH_SESSION_RATE_LIMIT_MAX` | No | Should be | `600` | `GET /auth/me` per IP per 15 minutes. |
| `PROFILE_RATE_LIMIT_MAX` | No | Should be | `30` | `PUT`/`DELETE /devs/me` per GitHub account per 15 minutes. |
| `SHUTDOWN_DRAIN_DELAY_MS` | No | Should be | `5000` | After the first `SIGTERM`, how long `/readyz` answers 503 while everything is still served, before the port closes (section 10). Make it longer than your load balancer's readiness polling needs to take the instance out (interval times failure threshold). `0`: no delay. `SIGINT` always skips it. |
| `SHUTDOWN_REQUEST_WAIT_MS` | No | Should be | `10000` | How long requests in flight and running profile writes get to finish once the port is closed (section 10). |
| `SHUTDOWN_TIMEOUT_MS` | No | Should be | `25000` | The hard ceiling of the whole shutdown: exit code 1 when reached. Never lower than `SHUTDOWN_DRAIN_DELAY_MS` + `SHUTDOWN_REQUEST_WAIT_MS` + 8000 (the four 2 s steps): a lower value is raised to that sum, with a warning at startup, but never past 2147483647 (the largest timer delay; with such values the ceiling can cut the last steps short). **The orchestrator's grace period** (Kubernetes `terminationGracePeriodSeconds`, Docker's `--stop-timeout`, systemd `TimeoutStopSec`) **must be at least this plus a margin: 30 s with the defaults** (Docker's default is 10 s: raise it). |

About the three rate limits:

- The counters are **shared**: requests spread over any number of instances count once each.
  Each instance compares the shared count with its **own** maximum, so set the same values
  everywhere.
- A value that is not a positive whole number silently falls back to the default (no warning).
- If `TRUST_PROXY` is wrong, the per-IP limits count the wrong address (section 4).

The three shutdown settings are different: a value that is not a whole number of milliseconds
from 0 to 2147483647 (`abc`, `-1`, `1.5`, `5s`) falls back to its default **with one warning at
startup**, `Shutdown configuration warning: ...` (section 12).

## 3. What is shared and what is per instance

| Shared through MongoDB (any instance can serve the next step) | Per instance (in memory) |
|---|---|
| OAuth `state` and one-time sign-in codes (PR1) | Socket.io connections and their subscriptions |
| Rate-limit counters (PR1) | The local per-account write queue |
| Live push events, through the `dev_events` bus (PR2) | Bus cursor position and dedupe memory |
| Per-account write leases (PR3) | Parked leases and "superseded" marks (seconds) |

- **No sticky sessions are needed** for the current clients:
  - **The mobile app is WebSocket-only** (`transports: ['websocket']`): one connection to one
    instance. Pushes made on any instance reach it through the bus.
  - **The web app has no socket.** It only makes HTTP calls.
  - Sign-in can run each of its three steps on a different instance.
- **Old mobile builds that use HTTP long-polling** (before multi-instance PR2) spread one
  Socket.io session over many requests that must all reach the same instance. The server still
  accepts polling. Behind a load balancer without sticky sessions those clients get broken live
  updates. Either keep them on one instance, enable sticky sessions for `/socket.io/`, or wait
  for those builds to age out (architecture "Live push bus", "Deployment"; follow-up F-4).
- **The operator CLI** `dev/backend/scripts/legacy-devs.js`:
  - It runs as a separate process, takes **no lease** and sends **no event**.
  - Its single-document conditional writes cannot corrupt a write the API is making at the same
    time. One of the two misses and is retried or reported.
  - It reads `MONGO_URI` from the environment, else from `dev/backend/.env`. It is a dry run
    unless you pass `--apply`.
  - Connected clients see its changes on their next search or reconnect.
  - Run it from any one host. It needs no instance to be stopped.

## 4. Reverse proxy, TRUST_PROXY and WebSockets

The backend speaks plain HTTP and WebSocket on `PORT`. It has no TLS settings: end TLS at the
proxy.

**`TRUST_PROXY`** (`config/proxy.js`) decides whether the client IP, and so the rate-limit key,
comes from `X-Forwarded-For`:

| Value | Meaning | Use |
|---|---|---|
| unset, empty, `false` | Use the TCP peer address | Only when clients connect directly (no proxy) |
| `1`, `2`, ... | Trust that many proxy hops | Behind one proxy: `1`. A cloud load balancer in front of nginx: `2`. |
| `loopback,10.0.0.0/8` | Trust these proxy addresses or subnets | When you know the proxies' addresses |
| `true` | Trust every hop | Only if the proxy **overwrites** `X-Forwarded-For`. express-rate-limit also logs `ERR_ERL_PERMISSIVE_TRUST_PROXY` for it. |

- **Unset behind a proxy:** every client has the proxy's IP. All users then share one sign-in
  bucket (60 per 15 minutes by default) and one session-check bucket. express-rate-limit logs
  `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` when it sees `X-Forwarded-For` with trust off.
- **Too permissive:** a client can pick its own rate-limit bucket by sending `X-Forwarded-For`.
- **Instances must only be reachable through the proxy.** With a hop count or `true`, Express
  trusts *any* peer at the first hop. This was checked with the lockfile's Express. So a client
  that reaches an instance directly can choose its IP (and its `X-Forwarded-Host`, below). Keep
  the instances on a private network or behind a firewall. Or use an address list, which trusts
  the header only from those addresses.

**The WebSocket Origin check** (`config/cors.js`, architecture "Socket.io handshake", QA-MI2-1):

- Browsers must come from an origin in `CORS_ORIGINS`. Requests without an `Origin` are
  accepted.
- The mobile app's WebSocket sends the **backend's own origin**: React Native sets it to the URL
  the app dials, e.g. `https://api.devradar.example`. The Socket.io check accepts an `Origin`
  whose host and port equal the host the request was made for:
  - normally the `Host` header;
  - the **first `X-Forwarded-Host` entry** instead, when `TRUST_PROXY` trusts the connecting
    peer.
- The scheme is ignored except to pick the default port (80 or 443). So an `http://` Origin also
  matches a request that reached the proxy over TLS for the same host. This is by design.
- **So the proxy must pass on the host the client dialled, with its port:**
  - in `Host` (unchanged), or in `X-Forwarded-Host` with `TRUST_PROXY` set;
  - if the proxy rewrites `Host` to an instance address and sends no `X-Forwarded-Host`, the
    app's live updates are refused (`connect_error`).

**WebSocket forwarding:**

- Socket.io's path is the default `/socket.io/`: `websocket.js` does not change it.
- The proxy must forward `Upgrade` and `Connection` (HTTP/1.1).
- DevRadar sets no ping options, so Socket.io's defaults apply: the server pings every **25 s**
  (`pingInterval`) and drops a client that does not answer within **20 s** (`pingTimeout`).
- The proxy's idle or read timeout for WebSocket connections must be **longer than 25 s**.
  60 s or more leaves a margin.
- A handshake that does not complete is closed after 10 s (`connectTimeout`).

## 5. Sample nginx configuration (illustrative, not tested)

> **Illustrative only: this configuration was not run in this repo.** Adapt the names, addresses,
> TLS and timeouts to your setup, and test it (section 15). It pairs with `TRUST_PROXY=1` on every
> instance, with nginx as the only proxy hop.

```nginx
upstream devradar_api {
    # Two or more instances. No ip_hash or other stickiness: the instances share state in MongoDB.
    server 10.0.0.11:3333;
    server 10.0.0.12:3333;
}

map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name api.devradar.example;
    # ssl_certificate ...; ssl_certificate_key ...;

    # Socket.io (default path). nginx does not inherit proxy_set_header into a location that sets
    # its own, so every header is repeated here.
    location /socket.io/ {
        proxy_pass http://devradar_api;
        proxy_http_version 1.1;
        proxy_set_header Upgrade           $http_upgrade;
        proxy_set_header Connection        $connection_upgrade;
        # $http_host keeps the port the client dialled; $host would drop it, and the own-origin
        # check compares ports.
        proxy_set_header Host              $http_host;
        proxy_set_header X-Forwarded-Host  $http_host;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # Longer than Socket.io's 25 s ping interval.
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }

    # REST API and sign-in.
    location / {
        proxy_pass http://devradar_api;
        # nginx's default retry. It also re-sends PUT and DELETE to another instance after an
        # upstream error (e.g. an instance stopped mid-request). Use "off" to return the error
        # instead (section 10).
        proxy_next_upstream error timeout;
        proxy_http_version 1.1;
        proxy_set_header Host              $http_host;
        proxy_set_header X-Forwarded-Host  $http_host;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

- `$proxy_add_x_forwarded_for` appends the address nginx saw. With `TRUST_PROXY=1`, Express
  reads the client IP from that last entry, so a value the client put in the header is ignored.
- JSON request bodies are limited to 100 kb by the backend. nginx's default
  `client_max_body_size` (1 MB) is above that.
- This upstream block has no active health check: nginx open source only fails over
  passively, on refused connections, errors and timeouts (`max_fails`/`fail_timeout`), so an
  instance that answers HTTP but has lost MongoDB keeps getting requests. For that you need a
  load balancer that polls `GET /readyz` (section 9), for example nginx Plus's `health_check`
  or the orchestrator's readiness probe.

## 6. Hosting the web client

- **Build:** `npm ci && npm run build` in `dev/web/` writes static files to `dev/web/build/`.
  The release workflow zips that folder as `devradar-web-<tag>.zip` and attaches it to a GitHub
  Release. **That is the only release artifact.** There is no backend artifact and no deploy
  job. Serve the static files with any web server.
- **`VITE_API_URL`** (`dev/web/.env.example`): the public API URL, e.g.
  `https://api.devradar.example`. Vite **inlines it at build time**, so changing it means
  rebuilding. Nothing secret goes in the web build.
- **SPA fallback is required.** GitHub sign-in returns to `<web origin>/auth/callback`, so the web
  server must answer unknown paths (at least `/auth/callback`) with `index.html`. Examples:
  nginx `try_files $uri /index.html;`, Netlify `/* /index.html 200`, `serve -s build`. Without
  it the callback is a 404 and sign-in cannot finish (`dev/web/.env.example`; architecture
  "Web", "Deployment: SPA fallback required").
- **Serve it over HTTPS.** The PKCE step uses Web Crypto, which needs a secure context
  (architecture "Web", "Sign-in flow").
- **Add the web origin to `CORS_ORIGINS`** on every instance (section 2).

## 7. Mobile app builds

- **`EXPO_PUBLIC_API_URL`** (`dev/mobile/.env.example`): the public API URL. Expo **inlines it
  at build time**, so a new URL needs a new build.
- **App scheme `com.matmss.mobile`.** These must all match: `dev/mobile/app.json` `"scheme"`,
  the Android intent filter, the iOS `Info.plist` `CFBundleURLSchemes`, the bundle identifier,
  and the backend's `MOBILE_APP_SCHEME`. `dev/tests/mobile/config.test.js` checks the app side.
- **Expo Go cannot sign in:** its `exp://` scheme is refused. Use a development or release build.
- **Android maps need `GOOGLE_MAPS_API_KEY`** in the build environment, or the map crashes.
  BUG-016 is open: markers have not been checked with a real key (`qa/docs/05-bug-tracker.md`).
- **Deleting the app signs out** (BUG-019, fixed): the iOS Keychain keeps the stored token after
  an uninstall, but the app removes it on the first launch after an install. The first release
  build with this fix signs every signed-in user out once, update or reinstall (it cannot tell them
  apart; accepted before the first release).
- The app is WebSocket-only. Its WebSocket `Origin` is the API URL it dials (section 4).

## 8. Clocks

**MongoDB's clock (`$$NOW`)** decides, in the database, whatever instance runs the request:

- expiry of the OAuth `state` (10 min) and of one-time codes (60 s);
- the start and end of rate-limit windows (15 min);
- lease expiry, renewal and the waiter reservation (architecture "Account leases");
- the bus resume point. That is a BSON Timestamp that `mongod` fills in on insert, not a clock
  reading from an instance (architecture "Live push bus").

**The instances' own clocks are still used** for:

- **Login order:**
  - `login_read_at` is the instance's `Date.now()` when the sign-in callback read GitHub.
  - It is compared with a profile's `github_username_seen_at`, which was written from another
    session's `login_read_at`, possibly made on another instance.
  - If one instance's clock is behind another's, a newer sign-in made on it can look older. Its
    login change is then refused (409 `github_username_conflict` on `POST /devs`, or it keeps the
    stored login) until the user signs in again, later than the other instance's reading by at
    least the clock skew. Signing in again right away on the same slow instance does not help.
    A clock step within one sign-in is clamped
    (architecture "Session token", "Known architectural constraints: Login ordering trusts the
    server clock").
- **Session tokens:** `iat` is set by the instance that issues the token, and the 7-day `exp` is
  checked by whichever instance verifies it.
- The rate-limit `Retry-After` headers are converted to the instance's clock. They stay correct
  under skew by design (architecture "Shared sign-in state and rate limits").

**When the `mongod` clock steps:**

- **Back:**
  - A lease stored with a far-future expiry blocks its account for at most one more lease
    length (15 s): each acquire attempt cuts it back to `$$NOW` + 15 s.
  - The bus notices a marker older than its resume point and restarts from that marker. It
    logs `Live event bus: the server clock went back ...`.
  - Bus documents dated more than 2 s ahead of the server's "now" are skipped and logged, never
    delivered. Residual: once the clock catches up, such a document can be delivered once
    (architecture "Live push bus", "Untrusted `ts`").
  - Codes, states and rate windows last longer by the size of the step.
- **Forward by more than 10 s** (the 15 s lease minus the 5 s renew interval): live leases
  expire early and can be taken over. This is the "lost lease" case (section 13). Codes and
  states expire early, and users retry the sign-in.

**Recommendation:** keep NTP running on the `mongod` host **and** on every instance host. This
guide claims nothing beyond the behaviours above.

## 9. Startup and health

**What `node src/index.js` does, in order:**

1. Loads `.env` from the working directory (dotenv may print a line of its own saying how many
   variables it injected).
2. Exits with an error if `MONGO_URI` is not set.
3. `assertAuthConfig()`:
   - logs `Auth configuration warning: ...` for an ignored setting;
   - in production, exits with `Invalid auth configuration: ... See dev/backend/.env.example.` if
     `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` or `JWT_SECRET` is missing, or if `JWT_SECRET` is
     shorter than 32 characters. Only variable names are printed, never values.
4. Builds the app and the HTTP server. `TRUST_PROXY` is parsed here, and an invalid address throws.
5. Starts the index builds (section 1). They wait for the MongoDB connection and run once it is
   open.
6. Connects to MongoDB (`utils/connectWithRetry.js`, spec
   [`10-startup-mongo-retry-spec.md`](10-startup-mongo-retry-spec.md)), retrying until it
   succeeds or fails fatally (below). **Nothing listens yet: the port refuses connections.**
7. Once connected, listens on `PORT` and logs **`Server listening on port N`**.
8. On `listening`, the bus starts. It finds the MongoDB connection open, creates `dev_events`
   capped if needed, inserts its start marker and tails. Only events published after that
   marker are delivered: nothing is replayed.

**Important:**

- **`Server listening on port N` comes after MongoDB is connected**, so it means the first
  connection succeeded. Until then the port is closed: a load balancer or a client sees the
  instance as down, the same as one that is not running.
  It does **not** mean the configured user is authorized: with access control on and no
  credentials in `MONGO_URI`, the connection succeeds (the handshake needs no authentication),
  the instance listens, and then the index builds log `Could not build ... requires
  authentication` lines, the bus logs `Live event bus: tailing failed, re-opening (MongoServerError
  Unauthorized)` repeatedly, and every MongoDB route answers 500 `internal_error`. `GET /readyz`
  answers 503 then: the ping needs no authentication, but the bus never inserts its start marker,
  so it never tails (`qa/backend-tests/features/startup-retry.feature`). The rolling-deploy checks
  of section 10 catch it.
- **The first MongoDB connection is retried** when the error is transient: MongoDB unreachable,
  a server selection timeout, a network error (also MongoDB going away during the handshake), or
  a DNS lookup with no usable answer: a host that does not resolve (`ENOTFOUND`, `EAI_AGAIN`), or
  the SRV/TXT lookup of a `mongodb+srv://` URI timing out (`ETIMEOUT`; that attempt takes about
  50 s), refused or failing (`EREFUSED`, `ESERVFAIL`) or finding no record (`ENODATA`,
  `ENOTFOUND`). A host name DNS can never resolve because it is misformatted (an empty label, as in
  `cluster0..example.net`: `EBADNAME`) is a malformed URI, not retried. Without limit, with a backoff of
  1 s doubling to 30 s (with jitter), and one warn line per failed attempt,
  `MongoDB connection attempt <n> failed (<error class>[, code <code>][: <details>]); retrying in <s> s`.
  For a server selection error the details are the driver's view of the deployment: its topology
  type and the distinct errors of its servers (class and code), e.g.
  `(MongooseServerSelectionError: Unknown, MongoNetworkError code ECONNREFUSED)`. Each attempt
  itself can take up to the driver's server selection timeout (30 s by default; the
  `serverSelectionTimeoutMS` option in the `MONGO_URI` query string changes it). After a
  retry, `MongoDB connected after <n> attempts` comes just before `Server listening`. A first-try
  success logs neither. A wrong host name therefore retries forever: watch for the warn lines.
- **Some misconfigurations look like an outage and are retried forever too**; the details tell
  them apart (section 12): TLS on the client but not the server (`MongoNetworkError code
  ECONNRESET`), a server certificate the instance does not trust (`MongoNetworkError` with a
  certificate code such as `UNABLE_TO_VERIFY_LEAF_SIGNATURE`), a `replicaSet` name that matches
  no server (`ReplicaSetNoPrimary`), a server older than MongoDB 4.4 (`MongoCompatibilityError`),
  an IP allow-list or firewall that drops or refuses the connection (`MongoNetworkError code
  ETIMEDOUT` or `ECONNREFUSED`), a port where no mongod answers.
- **Any other error exits with code 1 as soon as the driver reports it** (usually within about a
  second; bad credentials once the server answered), with one line,
  `MongoDB connection failed, not retrying (<error class>[, code <code>]). Check MONGO_URI and the credentials.`,
  before the port is ever opened. That covers bad credentials (`MongoServerError, code 18`), a
  malformed URI (`MongoParseError`), invalid URI options (`MongoAPIError` and its subclasses) and
  any unknown error. Seen in the startup scenarios on 2026-12-15 (section 15). A process
  supervisor (systemd, a container restart policy, ...) is only needed for these fatal errors; it
  should restart the process, and the line says what to fix.
- These lines carry only error class names, codes and the topology type: never the URI, a
  credential, a host, an SRV name or the driver's message.
- **`PORT`** is checked before the first MongoDB attempt: an invalid value prints
  `Invalid PORT "<value>": it must be a TCP port number from 1 to 65535.` and exits 1. A port in
  use (or not allowed) can only be seen when listening, after MongoDB is connected: one line,
  `Could not listen on port <N> (Error, code EADDRINUSE). Check PORT and that no other process uses it.`,
  then exit 1.
- A signal (`SIGTERM`, `SIGINT`) while retrying stops the retry and the process exits with code
  0 (the graceful shutdown, section 10, with nothing to drain): the port never opens and nothing
  is held yet. A connection attempt in flight is ended at once (the driver's client is closed),
  so the exit code is 0 there too.
- If MongoDB was reachable at start and goes away later, the process keeps running and the
  driver reconnects by itself (section 11): no retry lines then.

**Health endpoints** (multi-instance PR5, spec
[`08-health-endpoint-spec.md`](08-health-endpoint-spec.md); architecture "Health"). Two public
routes: no token, no CORS requirement (a probe sends no `Origin`), **no rate limiter**, and
`Cache-Control: no-store` and no `ETag` on every answer (never a 304, whatever `If-None-Match`
says). `HEAD` answers the same status with no body. `POST`, `PUT`, `DELETE` and `PATCH` get the
JSON 404, as does any other path (`/health`, `/ready`). `OPTIONS` is the CORS preflight, as on
every route. A trailing slash or other letter case (`/healthz/`, `/READYZ`) and a query string
(`/readyz?x=1`) reach the same route.

| Route | Answers | Use it for |
|---|---|---|
| `GET /healthz` (liveness) | 200 `{"status":"ok"}` whenever the process answers HTTP. It never looks at MongoDB, the bus or draining. | Restarting a hung process. A MongoDB outage never makes it fail, so it does not get every instance restarted at once. |
| `GET /readyz` (readiness) | 200 `{"status":"ok"}`, or 503 `{"error":"service is not ready","code":"not_ready","details":[]}` | Taking the instance in and out of the load balancer's pool |

`GET /readyz` is 200 only if all of these hold, checked in this order:

1. The instance is not draining. The graceful shutdown (section 10) turns this on at the first
   `SIGTERM` or `SIGINT`. Once on, it stays on until the process ends.
2. It has started: the server listens and the push bus was started.
3. The push bus has reached `tailing` since start, and is neither `disabled` (a `dev_events` that
   is not capped, section 1: this instance would push to its own sockets only) nor `stopped`.
   After that first `tailing`, the bus's short cursor re-opens (100 ms to 5 s backoff) do not
   make the instance unready.
4. MongoDB answers: the connection is open and a `ping` on it answered within **1 s**. One ping
   at a time per instance (a ping still unanswered after its 1 s is waited for by the next
   checks, never sent again), and its result is reused for **2 s**. So `/readyz` turns 503
   within about 1 s plus those 2 s after MongoDB stops answering (at once when the driver
   already reports the connection closed), and comes back to 200 by itself, with no restart,
   once the driver is connected again and a ping answers (plus up to 2 s of the cached failure).
   A single call answers within about 1 s. However often it is polled, it sends MongoDB at most
   one ping per 2 s.

**The answer never says why.** The 503 body is the same for every cause, and no answer carries
a version, uptime, host name, id or collection name. The cause is in the log, one line per
change (section 12):
`Readiness: not ready (<check>), GET /readyz answers 503` (warn), where `<check>` is `draining`,
`bus_disabled`, `bus_not_tailing` or `mongodb_unreachable`, and
`Readiness: ready, GET /readyz answers 200` when it becomes ready, the first time included.
Readiness is worked out when `/readyz` is called, so these lines appear only on an instance that
is being probed. A probe itself logs nothing.

**What readiness does not cover:**

- The startup index builds (section 1). An instance is ready before they finish (user decision
  of 2026-12-16).
- Whether the configured MongoDB user may read and write: the `ping` needs no authentication. A
  user without rights still shows up, through the bus (step 3 never happens), and then the 500s
  of section 11.
- GitHub, and whether the other instances receive this one's events.

**Startup.** Nothing listens until the first MongoDB connection succeeds (above), so before
that neither route answers: the connection is refused. An orchestrator's liveness probe must
allow for that wait, which has no upper bound while MongoDB is down (for example a Kubernetes
`startupProbe` on `/healthz`, or a long initial delay), or it restarts an instance that is only
waiting for MongoDB. A readiness probe needs no such allowance: refused is "not ready".

**Sample probe settings (illustrative, not tested).** Use the instance's own address, not the
public one. These values are a starting point, not a recommendation measured on a deployment.

nginx Plus active check. nginx open source has no `health_check` and never calls `/readyz`: its
`proxy_next_upstream` (section 5) only moves a request to another instance after an error or a
timeout of that request, so an instance whose `/readyz` is 503 keeps getting requests there.

```nginx
# nginx Plus only. The upstream block of section 5 also needs a shared memory zone:
#     upstream devradar_api { zone devradar_api 64k; server ...; }
# Then, inside its "location /" block:
health_check uri=/readyz interval=3s fails=2 passes=2;
```

Kubernetes (each pod is one instance; `PORT` 3333):

```yaml
startupProbe:            # covers the wait for the first MongoDB connection
  httpGet: { path: /healthz, port: 3333 }
  periodSeconds: 5
  failureThreshold: 120  # 10 minutes; pick what your MongoDB start can take
livenessProbe:
  httpGet: { path: /healthz, port: 3333 }
  periodSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet: { path: /readyz, port: 3333 }
  periodSeconds: 3
  failureThreshold: 2
```

Without an active check, a manual one after starting an instance is `GET /readyz` on its own
address (200 expected).

## 10. Shutdown and rolling deploys

**Graceful shutdown** (multi-instance PR6, spec
[`09-graceful-shutdown-spec.md`](09-graceful-shutdown-spec.md), `dev/backend/src/shutdown.js`;
architecture "Shutdown"). `index.js` handles `SIGTERM` and `SIGINT`. On the first one it logs
`Shutting down (SIGTERM)` and, with the defaults:

1. **`GET /readyz` answers 503 at once** (draining, section 9). Nothing else changes: every route,
   writes included, and the sockets are served as before. A load balancer that polls `/readyz`
   takes the instance out of its pool meanwhile.
2. **It waits `SHUTDOWN_DRAIN_DELAY_MS` (5 s).** `SIGINT` (Ctrl-C) skips this wait.
3. **The port closes**: new connections are refused, idle keep-alive connections are closed, and
   the last answer still to come on each connection carries `Connection: close`, so no new
   request starts on it (a request already pipelined behind an earlier answer is answered too).
4. **Requests in flight and running profile writes finish**, at most `SHUTDOWN_REQUEST_WAIT_MS`
   (10 s), and get their normal answers. A request whose client hung up is still waited for until
   its handler is done, so its write is announced and hands its lease back like any other.
5. **Every socket is disconnected** with a plain transport close (at most 2 s): socket.io-client
   (the mobile app uses its default reconnection) reconnects by itself, through the proxy, to
   another instance, since this one no longer listens. Pushes missed in the gap (about a second)
   are not replayed: clients catch up on their next search. A client that has not answered the
   close after 2 s (a phone gone silent) is dropped, with one info line; that does not make the
   exit code 1, since nothing is lost.
6. **The last live events are written to the bus and the account leases are handed back** (at
   most 2 s), with their watermark, so the next write of those accounts, on any instance, runs at
   once and its events follow in database order. No `profile_busy` for them.
7. **The context closes** (bus tailer stopped, any lease still held released; at most 2 s), then
   **the MongoDB connection** (at most 2 s).
8. **Exit code 0**, with `Shutdown complete; exiting with code 0`. **Exit code 1** if any wait
   was cut short (one warn line names it, section 12), if the whole took `SHUTDOWN_TIMEOUT_MS`
   (25 s), or if **a second signal** (either kind) arrived: that one exits at once.

The bounds add up to at most 23 s with the defaults (5 + 10 + 4 x 2), under the 25 s ceiling.
**Give the process at least `SHUTDOWN_TIMEOUT_MS` plus a margin before your platform kills it:**
30 s with the defaults (section 2). Kubernetes' default `terminationGracePeriodSeconds` is 30;
Docker's `docker stop` waits 10 s by default, so set `--stop-timeout 30` (Compose:
`stop_grace_period: 30s`). These platform values come from their documentation and were not
run (section 15).

A signal before the first MongoDB connection (section 9) stops the retry and exits with code 0:
nothing listens, nothing is held. `npm run dev` (nodemon) restarts by `SIGUSR2`, which is not
handled: that process ends at once (development only).

**What a stop still costs:**

- **Sockets** move to another instance (above), with a gap of about a second.
- **A write still running after the request wait** (a stuck MongoDB, a very slow request) loses
  its lease at step 7: it finishes without it (it may overlap the next holder's write of the
  account, architecture "Account leases", "Lost lease") or is cut by the exit; its client gets
  no answer or the proxy's error. The exit code is 1.
- **A process killed without the shutdown** (`SIGKILL`, a crash, or the grace period running
  out) costs what any stop cost before PR6:
  - **Leases it held are not released.** They expire within 15 s, by MongoDB's clock. Until
    then, writes of those accounts on other instances (`POST /devs`, `PUT`/`DELETE /devs/me`)
    wait up to 5 s from their arrival and may answer **503 `profile_busy`** with
    `Retry-After: 1`. Web and mobile show "Perfil ocupado, tente novamente." and keep the
    session. A sign-in waits at most 1 s for the lease and still succeeds.
  - **Its WebSockets drop** (the clients reconnect elsewhere, as above).
  - **Bus events still queued** on that instance are lost. Other instances' clients catch up on
    their next search.
  - **Writes in flight** may or may not have reached the database. Behind a proxy, their
    clients get the proxy's error (e.g. 502).
    - Proxies may re-send such a request to another instance. nginx's default
      `proxy_next_upstream error timeout` re-sends idempotent methods, including `PUT` and
      `DELETE`, after an upstream error, as long as nothing was sent to the client yet.
    - A write that committed but got no answer was stopped while holding its account lease: the
      answer goes out when the task settles, and the lease is released after that. So the
      re-sent request usually finds the stopped instance's lease still held (10 to 15 s left),
      waits its 5 s and answers 503 `profile_busy` (`Retry-After: 1`).
    - Only the client's retry after that can see the effect of the first attempt: a committed
      `DELETE /devs/me` then answers 404 `dev_not_found`, and a `PUT /devs/me` is applied (and
      pushed) again.
    - A request that failed before its write started is simply served by the other instance.
    - To get the error instead, set `proxy_next_upstream off;` (no failover at all), or keep the
      default and accept the re-send.
    - The nginx part comes from nginx's documentation and was not run, and the lease outcome is
      derived from the code (section 15).

**Rolling deploy, one instance at a time** (keep at least one instance in the pool throughout):

1. **Check the release** for changes to shared document shapes (see "Mixed versions" below). If
   there are any, do not roll it.
2. **Send `SIGTERM`** to the instance. Its `/readyz` answers 503 at once, and for
   `SHUTDOWN_DRAIN_DELAY_MS` (5 s) it keeps serving everything while a load balancer that polls
   `/readyz` takes it out of the pool: set the delay longer than that takes (polling interval
   times failure threshold). With a load balancer that does not poll `/readyz`, remove the
   instance from the pool by the load balancer's own means first, then send `SIGTERM`.
3. **Wait for it to exit**, at most `SHUTDOWN_TIMEOUT_MS` (25 s). Exit code 0 and
   `Shutdown complete; exiting with code 0`: everything finished in time. Exit code 1: read the
   `Shutdown: ...` warn line (section 12); a write cut by the request wait may need checking.
   Its sockets have already moved to the other instances.
4. **Start the new version** with the same configuration (section 2).
5. **Check it** before it takes traffic:
   - wait until the log shows `Server listening on port N`: it is printed only once the first
     MongoDB connection succeeded (section 9). `MongoDB connection attempt <n> failed (...)` warn
     lines mean it is not connected yet (its port is closed): do not add it back while they go
     on. `MongoDB connection failed, not retrying (...)` means it exited: fix the configuration;
   - **wait for `GET /readyz` on the instance's own address to answer 200** (section 9). While
     it answers 503, the `Readiness: not ready (<check>)` line, if any, and the bus lines say
     why. It stays 503 when connected but not authorized (credentials missing from `MONGO_URI`);
   - `GET /auth/me` without a token, on the same address, answers 401 (MongoDB answered for a
     real request, a rate-limit write). A 500 `internal_error` here although `/readyz` answers
     200 means MongoDB writes are failing: check the user's rights (section 1);
   - none of these lines appeared: `Could not build ...`, `Live event bus disabled`,
     `Live event bus: tailing stopped`, `Invalid auth configuration`.
6. **Add it back to the pool** (a load balancer that polls `/readyz` does this by itself once
   it answers 200).
7. Repeat for the next instance.

**Mixed versions during the roll (not verified).** While old and new instances run together,
they share every collection and accept each other's tokens (same `JWT_SECRET`). No shared
document carries a format version: bus events, leases, one-time codes, rate-limit counters,
profiles, and the token claims. No rolling upgrade between two DevRadar versions has been tested.
Rule:

- If a release changes the shape of any of those, or the event payloads, **do not roll it**.
- Instead, stop all old instances before starting new ones (a short outage), or confirm in that
  release's PR that both versions read each other's documents.

**Restarting all instances at once** loses nothing stored in MongoDB. With `SIGTERM`, requests
in flight finish and queued bus events are written first; a process killed without the shutdown
loses them, as above. Sessions survive, since tokens are verified with `JWT_SECRET` and there
is no server-side session. Sockets reconnect once an instance is back.

## 11. MongoDB outages

DevRadar sets no Mongoose or driver connection options, so everything is the defaults.
Reconnecting after a drop is the MongoDB driver's own job. The app adds no retry of its own
except the bus loop below.

**One measured case** (QA, 2026-12-15, mongod stopped so the connection was refused):

- `GET /auth/me` answered 500 `internal_error` after about 30 s (server selection timed out;
  also QA-MI1-3).
- The bus logged `Live event bus: tailing failed, re-opening (MongoNetworkError)` once, also
  after about 30 s.
- When mongod came back, the same request answered 401 again about 1.6 s later, with no
  restart.

How long requests wait in other failure modes (a network partition, a slow or overloaded
server) is **not verified** (section 15).

**While MongoDB is down or failing (fail closed):**

- **Every route that touches MongoDB answers 500 `internal_error`**, reads included:
  - sign-in (`GET /auth/github`, the callback before the `state` is spent, `POST /auth/token`)
    and session checks (`GET /auth/me`): their rate limiters and the one-time-code store fail
    closed, so the limits are never lifted;
  - `GET /devs`, `GET /search`, `GET /devs/me`;
  - `POST /devs`, `PUT`/`DELETE /devs/me`.
- **Only answers that need no MongoDB keep working:** the 401s for requests without a valid
  token on routes that check the token first (every `/devs` route and `GET /search`; not
  `GET /auth/me`, whose rate limiter runs first), the JSON 404 for unknown paths, malformed-body
  400s, Socket.io handshakes, and the health routes: `GET /healthz` stays 200 and `GET /readyz`
  answers 503 `not_ready` (never 500) within about 1 s plus its 2 s cache, so a load balancer
  that polls it takes the instance out of the pool (section 9). With every instance on the same
  MongoDB, that is every instance at once: the load balancer then has no ready instance, and
  what it does depends on it (some answer with their own error, some send traffic to every
  instance anyway). Either way clients cannot use the service until MongoDB is back.
- **One exception:** a failure at the GitHub callback *after* the `state` was spent still sends
  the browser back to the client with `error=sign_in_failed&reason=sign_in_unavailable`.
- A MongoDB error while taking an account lease is 500 `internal_error`. A lease held elsewhere
  for longer than the wait is **503 `profile_busy`** (`Retry-After: 1`).
- Sign-in's login refresh catches both of these errors: it logs
  `Could not refresh the developer login at sign-in: ...`, and the sign-in still succeeds
  (`refreshLoginAtSignIn`).
- **The bus:**
  - re-opens with a backoff of 100 ms doubling to 5 s, with one warn line per failure; it never
    crashes and never spins;
  - a failed insert drops its batch with one warn line;
  - more than 1000 queued events drops the oldest with one warn line;
  - pushes to the instance's own sockets keep working, and other instances' clients catch up on
    their next search.
- Socket handshakes need no MongoDB, so clients stay connected, but no writes, and so no pushes,
  succeed.

**Recovery needs no restart.** Once the driver reconnects, requests succeed again and
`GET /readyz` answers 200 again (after at most 2 s of its cached failure). The bus re-opens from its resume point minus 5 s.
If it fell further behind than the capped collection holds, it logs "capped position lost" and
continues from a new marker (the latest point). Leases that expired during the outage can be
taken again. A write whose lease was lost logs a warning and finishes (section 13).

## 12. Logs to watch

Everything goes to stdout and stderr as plain text (`console.log`, `.warn`, `.error`): no
structured logs, no metrics. "Text" is quoted verbatim, and `...` or `<...>` mark the parts that
vary.

**Startup and configuration**

| Level | Text | Meaning | Action |
|---|---|---|---|
| info | `Server listening on port <N>` | The first MongoDB connection succeeded and the HTTP listener is up. Connected, not necessarily authorized (section 9) | Section 10 checks |
| warn | `MongoDB connection attempt <n> failed (<error class>[, code <code>][: <topology type>, <server error class>[ code <code>], ...]); retrying in <s> s` | The first MongoDB connection is being retried; the port is closed until it succeeds | Read the details. `MongoNetworkError code ECONNREFUSED`: MongoDB down, or a wrong host or port. `ENOTFOUND`, `EAI_AGAIN`, `ETIMEOUT`, `EREFUSED`, `ENODATA` (also as `(Error, code ...)` for a `mongodb+srv://` lookup): DNS, or a typo in the host (retries forever). `ECONNRESET`: TLS on the client and not on the server (`tls=true`), or not a mongod on that port. A certificate code (e.g. `UNABLE_TO_VERIFY_LEAF_SIGNATURE`): the server's CA is not trusted. `ETIMEDOUT`: an IP allow-list (Atlas Network Access) or a firewall drops the connection. `ReplicaSetNoPrimary`: the `replicaSet` name matches no server, or no primary. `MongoCompatibilityError`: the server is older than MongoDB 4.4. Do not add the instance to the pool yet. |
| info | `MongoDB connected after <n> attempts` | The retried first connection succeeded (`Server listening` follows) | None |
| fatal | `MongoDB connection failed, not retrying (<error class>[, code <code>]). Check MONGO_URI and the credentials.`, then exit code 1 as soon as the driver reports the error (usually within about a second) | The first MongoDB connection failed with an error that is not retried: e.g. `MongoServerError, code 18` (bad credentials), `MongoParseError` (malformed URI, also a `mongodb+srv://` URI with a port), `Error, code EBADNAME` (a misformatted `mongodb+srv://` host name, e.g. `cluster0..example.net`) | Fix `MONGO_URI` or the credentials. The supervisor restarts it. |
| fatal | `Invalid PORT "<value>": it must be a TCP port number from 1 to 65535.`, then exit code 1 before connecting | Bad `PORT` | Fix `PORT` |
| fatal | `Could not listen on port <N> (<error class>, code <code>). Check PORT and that no other process uses it.`, then exit code 1 | The port is in use (`EADDRINUSE`) or not allowed (`EACCES`), seen after MongoDB connected | Free the port or change `PORT` |
| fatal | `Missing MONGO_URI environment variable. ...` | Not configured | Set `MONGO_URI` |
| fatal | `Invalid auth configuration: <variable reasons>. See dev/backend/.env.example.` | Production without GitHub credentials or a 32+ character `JWT_SECRET` | Fix the variables named |
| fatal | `TypeError: invalid IP address: ...` | Bad `TRUST_PROXY` address | Fix `TRUST_PROXY` |
| warn | `Auth configuration warning: MOBILE_APP_SCHEME is not an allowed app scheme; mobile sign-in redirects are disabled` | Mobile sign-in disabled | Fix `MOBILE_APP_SCHEME` |
| warn | `JWT_SECRET is not set: using a random per-process secret (sessions reset on restart).` (at the first token signed or checked, not at startup) | Not production, no secret | With several instances this breaks sessions: set `JWT_SECRET` |
| error | `Could not build the Dev indexes. If this is a duplicate key error, merge the developers whose github_username differs only in letter case, then restart: <driver message>` | Login uniqueness not enforced | `scripts/legacy-devs.js`, then restart |
| error | `Could not build the auth_one_time / rate_limits / account_leases TTL indexes: <driver message>` | Expired documents are not cleaned up | Check DB rights. Correctness is not affected. |
| error | `ValidationError` from express-rate-limit with `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` or `ERR_ERL_PERMISSIVE_TRUST_PROXY` | `TRUST_PROXY` unset behind a proxy (and a request with `X-Forwarded-For`), or `true` | Section 4. Logged by the library once per limiter, at its first request, and only by the sign-in and session limiters (the profile limiter keys on the account). Seen in a run with 8.7.5 (QA, 2026-12-15). |

**Readiness** (`services/health.js`). One line per change, only while `/readyz` is being
called; no id, URI or error message.

| Level | Text | Meaning | Action |
|---|---|---|---|
| info | `Readiness: ready, GET /readyz answers 200` | The instance became ready (the first time, or again) | None |
| warn | `Readiness: not ready (draining), GET /readyz answers 503` | A graceful shutdown began (section 10) | None: it is leaving the pool |
| warn | `Readiness: not ready (bus_disabled), GET /readyz answers 503` | `dev_events` is not capped (the `Live event bus disabled` error line says more) | Fix `dev_events` (section 1), then restart |
| warn | `Readiness: not ready (bus_not_tailing), GET /readyz answers 503` | The bus has stopped (`tailing stopped`, or the instance is closing) | Look for bus lines; restart if `tailing stopped` |
| warn | `Readiness: not ready (mongodb_unreachable), GET /readyz answers 503` | The MongoDB connection is closed, or a ping failed or took more than 1 s | Check MongoDB (section 11) |

Only a ready instance that stops being ready logs the warn line. An instance that was never
ready logs nothing until it becomes ready: then look at the other lines (a bus that never tails
logs `Live event bus: tailing failed, re-opening (...)`).

**Live push bus** (`services/devEventBus.js`, `services/devEvents.js`)

| Level | Text | Meaning | Action |
|---|---|---|---|
| error | `Live event bus disabled: the MongoDB collection "dev_events" exists but is not capped. ...` | This instance is local-only; `/readyz` answers 503 (`bus_disabled`) | Drop or `convertToCapped` `dev_events`, then restart |
| warn | `Live event bus: the bus collection was created uncapped by a write after a drop; creating it capped again` | Self-repair | None |
| warn | `Live event bus: the tailing cursor ended, re-opening` | Cursor ended (e.g. the collection was dropped) | None, unless it repeats |
| warn | `Live event bus: tailing failed, re-opening (<error name and code>)` | MongoDB error while tailing | Repeating: check MongoDB |
| warn | `Live event bus: this instance fell behind and missed events (capped position lost); its clients catch up on their next search. Continuing from the latest event.` | Reader more than the capped size behind | Check load and MongoDB latency |
| warn | `Live event bus: the server clock went back (MongoDB restarted?); continuing from the latest event` | `mongod` clock stepped back | Check NTP on the `mongod` host |
| warn | `Live event bus: skipped an event document this instance cannot read or push` (at most once a minute, then `(and <N> more since the last warning)`) | Malformed bus document | Investigate if it is frequent |
| warn | `Live event bus: skipped an event document dated ahead of the server clock (written before MongoDB restarted with an earlier clock, or by hand)` (rate limited the same way) | See section 8 | Check NTP |
| warn | `Live event bus: could not publish <N> event(s); other instances miss them until their clients search again (<error>)` | A bus insert failed | Check MongoDB |
| warn | `Live event bus: dropped <N> unpublished event(s), MongoDB is not keeping up` | More than 1000 events queued | Check MongoDB |
| error | `Live event bus: tailing stopped (<error>)` | Last resort: this instance receives **no more remote pushes** until restarted; `/readyz` answers 503 (`bus_not_tailing`) | Restart the instance |
| warn | `Live events: could not push a deferred <event> event (<error name>)` | A fenced local push failed | Investigate if it repeats |
| warn | `Live event bus: could not encode a <event> event (<error name>)` | Event not published to the bus | Investigate |

**Account leases** (`utils/accountLeases.js`). They name only the account id.

| Level | Text | Meaning | Action |
|---|---|---|---|
| warn | `Account lease: lost the lease of github_id <id> while its write was running (it expired or another instance took it over); this write may overlap another write of the account` | MongoDB slow or down beyond 15 s, or a clock step forward | Check MongoDB and NTP |
| warn | `Account lease: could not renew the lease of github_id <id> (<driver error>)` | Renewal failed. The next 5 s tick retries | Check MongoDB |
| warn | `Account lease: a write of github_id <id> has held its lease for over 60000 ms; no longer renewing it (it expires within 15000 ms)` | A stuck write | Check MongoDB and that request |
| warn | `Account lease: the live events of a write of github_id <id> were not on the bus after 2000 ms; releasing its lease anyway` | Slow bus insert | Check MongoDB |
| warn | `Account lease: the previous live event of github_id <id> had not reached this instance's sockets after 2000 ms; pushing anyway (<N> time(s) since the last line)` (at most once a minute) | This instance's tailer lags | Look for bus re-open lines |
| warn | `Account lease: could not release the lease of github_id <id> (<driver error>); it expires within 15000 ms` | Release failed | Check MongoDB |

**Shutdown** (`shutdown.js`, `config/shutdown.js`, section 10). No id, token, URI or request data.
`<N>` is the step's bound in ms.

| Level | Text | Meaning | Action |
|---|---|---|---|
| warn | `Shutdown configuration warning: <VARIABLE>="<value>" is not a whole number of milliseconds from 0 to 2147483647; using the default, <N>` (at startup) | An invalid `SHUTDOWN_*` value (section 2) | Fix the variable |
| warn | `Shutdown configuration warning: SHUTDOWN_TIMEOUT_MS=<N>[ (the default)] is lower than the sum of the shutdown steps' bounds (<M>); using <M>` (at startup) | The ceiling was raised | Raise `SHUTDOWN_TIMEOUT_MS`, and the grace period with it |
| info | `Shutting down (SIGTERM)` or `(SIGINT)` | The first signal: the shutdown began | None |
| warn | `Shutdown: requests or profile writes still running after <N> ms (their account leases are released next); continuing` | The request wait was cut short: those writes lose their lease; exit code 1 | Look for slow MongoDB or stuck requests; maybe raise `SHUTDOWN_REQUEST_WAIT_MS` |
| info | `Shutdown: dropped <N> socket connection(s) still open after 2000 ms; continuing` | Clients that never answered the WebSocket close (gone silent) were disconnected; not counted as cut short (exit code unaffected) | None |
| warn | `Shutdown: live events or account lease hand-backs still pending after 2000 ms; continuing` | The bus or the lease releases were slow: other instances may see a write's events late, or wait for a lease | Check MongoDB |
| warn | `Shutdown: closing the bus and account leases took 2000 ms or more; continuing` | Same, at the context close | Check MongoDB |
| warn | `Shutdown: the MongoDB connection did not close within 2000 ms; continuing` | MongoDB unresponsive | Check MongoDB |
| warn | `Shutdown: the <step> step failed (<error class>); continuing` | A step threw | Report it |
| warn | `Shutdown: not done after <N> ms (SHUTDOWN_TIMEOUT_MS); exiting with code 1` | The ceiling ended it | Look at the lines before |
| warn | `Shutdown: second signal (<signal>); exiting now with code 1` | A second signal forced the exit | None, if you meant it |
| info | `Shutdown complete; exiting with code <0 or 1>` | Done; 1 if a wait above was cut short | 1: read the warn lines above |

**Requests and ownership**

| Level | Text | Meaning | Action |
|---|---|---|---|
| warn | `Gave up on <METHOD> <path>: profile_busy (503)` | Contention, or a lease left by an instance killed without its shutdown (up to 15 s) | Occasional: none. Sustained: investigate. |
| error | `Unhandled error on <METHOD> <path>: <stack>` | Any 500. With MongoDB failing, the stack starts `SharedStateError: <operation> failed: <error class>[ (code ...)]` (the code part only when the driver error has one) | Check MongoDB, then the stack |
| warn | `Rejected request to <METHOD> <path>: <body-parser type> (<status>)` | Malformed or too-large JSON | None |
| error | `Socket handshake verification failed: <error name>` | The token check itself failed (e.g. unusable `JWT_SECRET`) | Check `JWT_SECRET` |
| error | `A developer login could not be refreshed: another developer still uses it` | Login refresh blocked by another profile | See architecture "Profile ownership" |
| error | `Could not refresh the developer login at sign-in: <message>` | Sign-in succeeded without the refresh (busy lease, MongoDB error) | Repeating: check MongoDB |
| warn | `Legacy developer claim refused` or `Legacy developer displaced`, then `: its avatar names another GitHub account (dev <_id>, login <login>, account <id>, avatar id <id>)` | Claim guard (`05-claim-guard-spec.md`) | Operator CLI if needed |

**Sign-in and GitHub**

| Level | Text | Meaning | Action |
|---|---|---|---|
| error | `Could not store the one-time sign-in code: <operation> failed: ...` | MongoDB failed after the state was spent. The user is redirected with `sign_in_unavailable` | Check MongoDB |
| error | `GitHub sign-in callback returned an error: <code>` | GitHub sent an error to the callback | Check the OAuth App |
| error | `GitHub token exchange rejected: <code>` | E.g. a wrong client secret or callback URL | Check `GITHUB_*` against the OAuth App |
| error | `GitHub user lookup returned no valid <id or login>` | Unexpected `GET /user` answer | Retry, check GitHub status |
| error | `GitHub <call> failed: <message>` | Network error or 5xx at GitHub | Check outbound access to GitHub |

**What is not logged:**

- session tokens, the GitHub access token, secrets, request bodies, and bus payloads;
- the raw `state` or code (`auth_one_time` stores only their hashes).

**What some lines do contain:**

- account ids (lease lines);
- `_id`s, logins and account ids (the claim-guard line);
- driver messages (the index-build lines; a duplicate-key message quotes the duplicated login);
- the raw error message in `Could not refresh the developer login at sign-in: <message>`
  (`devOwnership.js`), which can quote an E11000 key (a login) or a MongoDB `host:port`;
- the HTTP client's message in `GitHub <call> failed: <message>` (`githubOAuth.js`);
- the full stack of unexpected 500s.

The startup connection lines (`MongoDB connection ...`) carry only error class names, codes and
the driver's topology type, never the URI, a credential, a host, an SRV name or the driver's
message.

Shared-store errors are reduced to the operation, error class and code
(`utils/sharedStateError.js`).

**Missing signals:** no metrics endpoint, no structured or JSON logs, no request log (F-3,
section 14). The health endpoints of section 9 say whether an instance is ready, not why: the
cause is only in the `Readiness:` lines.

## 13. Limits and residual risks

Short versions. The architecture sections have the reasoning.

- **Missed pushes are not repaired.** A socket that was down, an instance that fell behind, or
  a bus write that failed means some clients miss an event. They catch up on their next search
  ("Live push bus", "Limits").
- **Re-open overlap is 5 s.** Concurrent inserts reach the collection out of `ts` order: QA
  measured about 85% out of order, by up to 1 s, under 8 writers. An event whose insert commits
  more than 5 s after it got its `ts`, while an instance re-opens, is missed by that instance.
  Dedupe memory is 10 s and at most 20000 ids ("Live push bus", "Re-open").
- **Capped size.** A reader more than 16 MB or 50000 documents behind loses the events in
  between ("capped position lost").
- **Writes of one account across instances are serialized, not FIFO.** One live waiter gets the
  next turn (500 ms reservation). Several waiting instances have no order among them ("Account
  leases", "Guarantee").
- **No fencing on a standalone `mongod`.** A holder that lost its lease can overlap the next
  holder's write of the same account. Conditional writes keep the data consistent; only the
  order of their live events is not guaranteed ("Lost lease").
- **Bounded waits:**
  - Lease: 15 s, renewed every 5 s, renewal stops after 60 s held.
  - Acquire wait: 5 s from the request's arrival (1 s at sign-in), then 503 `profile_busy`.
  - Publish wait before release: 2 s.
  - Watermark wait for the next holder's local pushes: 2 s. Past that, the account is marked
    superseded for up to 10 s (at most 10000 accounts) ("Account leases", "Event order").
  - Shutdown: drain delay 5 s, request wait 10 s, then 2 s each for sockets, the last events
    and lease hand-backs, the context close and the MongoDB close; 25 s in all at most
    (section 10). A write still running after the request wait loses its lease.
- **Input caps:** at most 30 techs of 50 characters each (`validateDevInput.js`). JSON bodies at
  most 100 kb. Session tokens stay well under 2048 bytes (the `expo-secure-store` limit).
- **Sockets are checked at connect only.** An open socket outlives its token's expiry
  ("Socket.io handshake").
- **`POST /devs` has no rate limit** ("Known architectural constraints").
- **Legacy CLI writes send no live events.** Clients see them on their next search.

## 14. Known gaps and planned follow-ups

| Id | Gap | Plan |
|---|---|---|
| F-1 | No health or readiness endpoint: a load balancer could not check MongoDB or the bus | **Done** (PR5): [`08-health-endpoint-spec.md`](08-health-endpoint-spec.md). `GET /healthz` and `GET /readyz`, public and not rate limited (section 9) |
| F-2 | No graceful shutdown on `SIGTERM`/`SIGINT`: a stop cost up to 15 s of `profile_busy` for accounts mid-write, and dropped queued events | **Done** (PR6): [`09-graceful-shutdown-spec.md`](09-graceful-shutdown-spec.md). Readiness 503, drain delay, bounded waits for requests, sockets, events and leases, exit 0 or 1 within `SHUTDOWN_TIMEOUT_MS` (section 10) |
| F-3 | No metrics and no structured logs | Not planned yet |
| F-4 | Old polling mobile builds need one instance or sticky sessions | Decide whether to drop polling once those builds age out |
| F-5 | A failed first MongoDB connection crashed the process instead of retrying | **Done**: [`10-startup-mongo-retry-spec.md`](10-startup-mongo-retry-spec.md). Transient errors are retried without limit, fatal ones exit 1 with one line, and the port opens only once connected (section 9) |

## 15. Not verified

Each item says what was checked and what was not.

- **Instances on separate hosts behind a real proxy.**
  - Checked: the backend suites run two (and for event order three) `createServer()` instances in
    one Node process on 127.0.0.1, sharing one MongoMemoryServer
    (`qa/backend-tests/features/multi-instance.feature`, `push-bus.feature`,
    `account-lease.feature`, `mi-pr*-review.feature`).
  - Not checked: separate processes or hosts, real network latency, a real load balancer.
- **Fairness with three or more instances under load.**
  - Checked: lease contention between two instances, and event order with a third.
  - Not checked: three or more instances competing under load.
- **Mobile WebSocket and `Origin` on real phones.**
  - Checked on 2026-12-08 against one E2E backend on 127.0.0.1, with no proxy and no TLS:
    - on the iOS 26.3 simulator (Detox 7/7, Maestro 8/8): the app's WebSocket handshake was
      accepted although `CORS_ORIGINS` did not list the backend's URL. The `Origin` value itself
      was not captured. That it is the backend's own origin is inferred from React Native's
      source (QA-MI2-1);
    - on the Android emulator (Detox 3 passed, 4 marker scenarios skipped for BUG-017; Maestro
      8/8).
  - Not checked: phones, a proxy, TLS, or several instances.
- **The nginx sample in section 5.** It was not run. The `$http_host`, header-inheritance and
  `proxy_next_upstream` points come from nginx's documented behaviour, not from a test. That
  includes the re-sent `PUT`/`DELETE` after an instance stops mid-request (section 10). What that
  re-sent request then gets (usually 503 `profile_busy` from the stopped instance's lease) is
  derived from the code, not run.
- **TLS termination.** The backend has no TLS. Ending TLS at a proxy has not been tried with the
  own-origin check.
- **MongoDB Atlas, or any replica set.**
  - The `.env.example` URI has the `mongodb+srv://` form, but everything was built and tested
    against a standalone `mongod` (MongoMemoryServer).
  - Whether a replica set (which every Atlas cluster is) behaves the same is not established.
    This covers the server-filled bus `ts`, the capped collection, the tailable cursor across a
    failover, and `$$NOW` across members.
  - Whether any Atlas tier restricts capped collections is not established either.
  - Do not assume it works without testing.
- **MongoDB server versions.**
  - Checked: the QA suites run on mongod 8.3.16 (`mongodb-memory-server` 12's default, since
    #110), and ran on 7.0.x before that.
  - Checked on 4.4.29 (the oldest version the driver supports): only a startup smoke test (QA,
    2026-12-15).
  - Not checked: the suites on 4.4, 5.0 or 6.0, or on any version newer than 8.3.
- **Database user rights.** The operations are listed in section 1. A least-privilege user was
  not tried: the tests use no access control.
- **Request timing during a MongoDB outage.** The driver's defaults decide how long requests
  wait.
  - Measured once (QA, 2026-12-15) with the connection refused: `GET /auth/me` answered 500
    after about 30 s, and 401 again about 1.6 s after mongod came back, with no restart.
  - Covered by tests: that 500 (QA-MI1-3) and the bus behaviour.
  - Not measured: other failure modes (a network partition, a slow or overloaded server) and
    other routes.
- **The startup connection retry (section 9, F-5).**
  - Checked (`qa/backend-tests/features/startup-retry.feature`, the real `index.js` as a child
    process against a local MongoMemoryServer, with `serverSelectionTimeoutMS=2000` in the URI):
    a MongoDB started after several failed attempts is connected to with no restart, the port is
    refused until then and serves after, the indexes and the bus start marker appear; a malformed
    URI and a real wrong password (a MongoDB with access control) exit 1 at once with one line; an
    unresolvable host is retried; no credential, host or URI reaches the log; `SIGTERM`/`SIGINT`
    while retrying end the process within 1 s (exit code 0 since PR6, nothing listening); a MongoDB restart after the first connection needs no
    restart. After QA's review, also with fakes on 127.0.0.1: a DNS server refusing the SRV
    lookup of a `mongodb+srv://` URI (retried), a server answering as MongoDB 4.2 (retried, the
    line names `MongoCompatibilityError`), a MongoDB that drops between handshakes
    (`MongoPoolClearedError`, retried; QA's `startup-retry-review.feature`), a misformatted
    `mongodb+srv://` host name (`EBADNAME`, raised before any DNS query), an invalid `PORT` and a
    port in use (one line, exit 1), and a MongoDB with access control and no credentials in the
    URI (listens, `GET /auth/me` answers 500). The backoff schedule, the error classification
    (with Node's real DNS errors, including a real `querySrv ETIMEOUT` from a silent DNS server)
    and the retry line's details are unit-tested (`unit/connectWithRetry*.test.js`).
  - Not checked: MongoDB Atlas or any `mongodb+srv://` cluster (only SRV lookups that fail were
    tried; the about 50 s `ETIMEOUT` attempt only by QA, by hand), real TLS, certificate,
    `replicaSet` and IP allow-list misconfigurations (their retry details come from the driver's
    error shapes, unit-tested, and one TLS-against-plain run by hand), the default 30 s server
    selection window end to end, a real
    orchestrator or supervisor (liveness probes against a closed port, restart policies), and
    transient `MongoServerError` codes at connect (for example `ShutdownInProgress`, which count
    as fatal).
- **The health endpoints (section 9, F-1).**
  - Checked (`qa/backend-tests/features/health.feature`, in-process instances on 127.0.0.1,
    and `unit/health.test.js`): every acceptance criterion of the spec, with the MongoDB check
    failed through a test seam (connection closed, ping failing, slower than 1 s, or hanging);
    against a MongoMemoryServer of the scenario's own, stopped then restarted (503 within 4 s,
    200 again with no restart) and paused with `SIGSTOP` (503 after the 1 s timeout, 200 again
    after `SIGCONT`); the real bus disabled, stopped and re-opening a killed cursor; and, with the
    real `index.js` as a child process (`startup-retry.feature`), `/healthz` and `/readyz`
    answering 200 once it listens, and `/readyz` 503 against a MongoDB with access control and no
    credentials.
  - Not checked: a real load balancer or orchestrator polling them (the nginx Plus and
    Kubernetes samples were not run), separate processes or hosts, MongoDB failures other than a
    stopped or paused mongod (a network partition, a replica set failover), and how long the
    driver takes to report a dead connection on a real network.
- **The graceful shutdown (section 10, F-2).**
  - Checked (`qa/backend-tests/features/graceful-shutdown.feature`, `unit/shutdown.test.js`,
    `unit/shutdownConfig.test.js`): every acceptance criterion of the spec. In process, with two
    or three `createServer()` instances on 127.0.0.1 and shortened bounds: `/readyz` 503 at once
    while every other route is served; the listener closing after the drain delay (at once for
    `SIGINT`); a write held in flight finishing with its 200, its event reaching another
    instance, its lease stored free with its watermark before the exit; a third instance getting
    the account's events in database order across the shutdown; new connections refused, idle
    keep-alive connections closed and the last answers sent with `Connection: close`; a stuck
    write cut by the request wait (exit 1); the ceiling and a second signal (exit 1 at once); a
    real `socket.io-client` (WebSocket only, default reconnection) behind a small TCP balancer
    in the test, disconnected with `transport close`, reconnecting by itself to the other
    instance and getting its next push; a raw WebSocket client that never answers the close,
    dropped after 2 s with exit 0; a lease hand-back written 500 ms late, waited for. After QA's
    review (`graceful-shutdown-review.feature`): two pipelined `PUT`s both answered; a `PUT`
    whose client hung up before its write was queued, still waited for and written; a signal
    during a first-connection attempt (exit 0 at once); and (unit) a ceiling raised past the
    largest timer delay. With the real `index.js` as a child process (real
    signals, default timings): exit 0 with the listener closing no sooner than 5 s after
    `SIGTERM`, the mongoose connection closed before the exit, no lease held, data and bus
    untouched; `SIGINT` at once; a second signal; a paused (`SIGSTOP`) MongoDB with a request
    stuck (exit 1 within the ceiling); invalid settings; a signal during the startup retry.
  - Not checked: a real load balancer or orchestrator (removal from the pool on `/readyz` 503,
    grace periods, `docker stop`, Kubernetes), the mobile app on a real phone reconnecting
    through a proxy (the reconnect is proven at protocol level only), separate hosts, and a
    replica set.
- **Mixed versions during a rolling deploy** (section 10).
