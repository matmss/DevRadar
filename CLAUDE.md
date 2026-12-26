# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

DevRadar: developers register their location + GitHub-derived tech stack, and discover
nearby devs on a map in real time. Four independent npm projects, no monorepo tooling
(no Lerna/Turborepo/Nx) — each has its own `package.json` and is installed/run separately:

- `dev/backend/` — Node.js, Express 5, Mongoose 9 (MongoDB), Socket.io 4
- `dev/web/` — React 18 (Vite, Vitest)
- `dev/mobile/` — React Native / Expo SDK 57
- `qa/` — the test suites for all three of the above (own workspace, see below)

## Commands

Each install root (`dev/backend`, `dev/web`, `dev/mobile`, `qa`) has a committed
`package-lock.json` (lockfileVersion 3, generated with the npm that CI's Node `lts/*` ships).
Install with `npm ci`, as CI does. Use `npm install <pkg>` / `npm update` only to change
dependencies, and commit the lockfile with the `package.json`. The `qa/*-tests` workspaces have no
lockfile of their own: change their deps from `qa/` (`npm install -D <pkg> --workspace=web-tests`),
and put `overrides`/`allowScripts` in `qa/package.json` (npm ignores them in members). See
`qa/docs/04-qa-process.md` §9.

### Backend (`dev/backend/`)
```bash
cp .env.example .env   # MONGO_URI; for sign-in also GITHUB_CLIENT_ID/SECRET and JWT_SECRET (see the file)
npm ci
npm run dev             # nodemon src/index.js, port 3333 by default
node scripts/legacy-devs.js help   # operator CLI for legacy/displaced profiles: list, assign, merge, restore
```
No lint/build/test scripts are defined in `dev/backend/package.json` — its tests live entirely
under `qa/backend-tests/`. `scripts/legacy-devs.js` (spec `dev/docs/04-legacy-merge-spec.md`) is
dry-run unless `--apply`, reads `MONGO_URI` from the environment or `.env` only, sends no socket
events (clients see changes on their next search/reconnect); `list` shows `claimable_by` (the
avatar's id, `login`, or `none` when the login is no GitHub login); runbook in `dev/docs/00-architecture.md`.
Running more than one instance (config, proxy, rolling deploys, logs): `dev/docs/07-deploy-guide.md`.
`index.js` connects with `utils/connectWithRetry.js` (spec `dev/docs/10-startup-mongo-retry-spec.md`)
and listens only once connected: transient errors (unreachable, DNS, server selection) are retried
without limit with backoff (driver subclasses and DNS lookups with no usable answer included, an explicit code list), bad
credentials/malformed URI/unknown errors exit 1 with one line (class, code and topology type only,
never the URI or host); `PORT` is checked first; the port is closed until then, so `Server
listening on port N` means MongoDB is connected (not authorized). Its `startup` AbortController
stops the retry: a signal while retrying exits 0 without listening (an attempt in flight is ended by
force-closing the driver client). The harnesses never run `index.js` (`startup-retry.feature` spawns it).
**Graceful shutdown** (multi-instance PR6, `src/shutdown.js` + `src/config/shutdown.js`, spec
`dev/docs/09-graceful-shutdown-spec.md`, ops in `dev/docs/07-deploy-guide.md` section 10):
`index.js` installs it on `process` for SIGTERM/SIGINT (`createServer()` installs nothing). First
signal: `context.beginShutdown()` (`/readyz` 503), wait `SHUTDOWN_DRAIN_DELAY_MS` (5000; SIGINT skips
it), `server.close()` (the last answer of each connection gets `Connection: close`, never an earlier
pipelined one), wait for API requests in flight (until the handler ended the response, even if the
client hung up) and `writesByAccount.size() === 0` up to `SHUTDOWN_REQUEST_WAIT_MS` (10000),
`realtime.close()` (transport close, clients reconnect elsewhere; sockets still open after 2 s are
destroyed with one info line, not counted as cut short), `bus.idle()` + `accountLeases.idle()`
(leases handed back with their watermark), `context.close()`, `mongoose.connection.close()` (2 s
each), then exit 0, or 1 if a wait was cut short. `SHUTDOWN_TIMEOUT_MS` (25000, raised to drain +
request + 8000 if lower, at most 2147483647) or a second signal exits 1 at once. Invalid values:
default plus one startup warning. Orchestrator grace period: at least 30 s with the defaults.

### Web (`dev/web/`)
```bash
cp .env.example .env   # VITE_API_URL, defaults to http://localhost:3333 (inlined: restart the dev server after a change)
npm ci
npm start                # Vite dev server, 127.0.0.1:3000 only (strictPort), SPA fallback for /auth/callback
npm run build            # vite build -> build/ (what release.yml zips; also built on every PR, pr.yml `web-unit`)
npm run preview          # serves build/ on 127.0.0.1:3000, same SPA fallback
npm run lint             # ESLint 10 flat config (eslint.config.js, Vite's React template), --max-warnings 0; on every PR (pr.yml `web-unit`)
npm test                  # Vitest + jsdom unit tests (src/services, src/components); watch mode unless CI is set; on every PR (pr.yml `web-unit`, CI=true npm test -- --run)
```
Config lives in `dev/web/vite.config.js` (dev server, build target, Vitest); `index.html` is at
the `dev/web/` root, files with JSX are `.jsx`. Open the URL it prints, `http://127.0.0.1:3000`
(in the backend's default `CORS_ORIGINS`, so sign-in works), not `localhost`: on macOS a
wildcard (`::`) listener on port 3000 can coexist with Vite's 127.0.0.1 one and answers
`localhost`/`::1`. `strictPort` only fails against another exact 127.0.0.1 holder.

### Mobile (`dev/mobile/`)
```bash
cp .env.example .env   # EXPO_PUBLIC_API_URL, defaults to http://localhost:3333
npm ci
npm start                # expo start
npm test                 # Jest unit tests in dev/tests/mobile/ (run on every PR, pr.yml `mobile-unit`)
npm run android / ios / web
```
`dev/mobile/android` was generated via `expo prebuild` (Expo SDK 57) and is checked in, plus hand
edits a prebuild drops: the Detox wiring (`app/build.gradle`, `build.gradle`,
`app/src/androidTest/.../DetoxTest.java`) and the E2E launch argument (`MainActivity.kt`,
`E2ELaunchArgs.kt`, the `E2E_LAUNCH_ARGS` buildConfigField); `dev/tests/mobile/config.test.js`
checks the latter. `dev/mobile/ios` is checked in too, generated with
`npx expo prebuild --platform ios` (never without `--platform ios`: it would regenerate android/ and
drop those edits) plus `pod install` (`Podfile.lock`, `mobile.xcworkspace`; `Pods/` and `build/`
are ignored by `ios/.gitignore`, run `pod install` per checkout); no hand edits. `config.test.js`
checks its URL scheme, bundle identifier and location usage string.
The name users see is **"DevRadar"** (`strings.xml` `app_name`, `Info.plist`
`CFBundleDisplayName`/`CFBundleName`, `app.json` `ios.infoPlist`; an Android prebuild reverts
`strings.xml`). `expo.name` stays `"mobile"`: Expo derives `PRODUCT_NAME` (`mobile.app`, Detox's
`binaryPath`) and the Gradle/Xcode project names from it (spec 17; `config.test.js` checks both).
iOS builds need Xcode, not the Command Line Tools: `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` when
`xcode-select -p` is not Xcode's. `pod install` needs CocoaPods 1.16+ on **Ruby 2.7+**, not macOS's
system Ruby 2.6 (Expo SDK 57's pod scripts use `filter_map`): a Ruby from a version manager or
Homebrew, then `gem install cocoapods` (no `sudo`), or Homebrew's `cocoapods`
(`qa/mobile-tests/README.md` iOS setup). Detox on iOS also needs applesimutils (third-party tap
`wix/brew`): simulator listing; location goes through `simctl`.

**Mobile E2E sign-in (test builds only).** A build made with `EXPO_PUBLIC_E2E=1` (in the
environment of Gradle/Xcode and Metro, never in a `dev/mobile/.env*` file) takes a session token
from the launch argument `e2eSessionToken` (Detox `launchArgs`, Maestro `launchApp: arguments`) and
stores it with `saveToken` before restoring the session (`src/services/e2eLaunchSession.js`;
Android via the in-app native module `DevRadarE2ELaunchArgs`, never initial props (RN dev logs
those); iOS via `Settings`/NSUserDefaults). Without the flag the hook is inert (Expo inlines the
variable; the Android side reads no extra and registers no module). Also off in any release
build: the JS gate needs `__DEV__`, and the Android release build type pins `E2E_LAUNCH_ARGS` to
false. Taken once: Android only on a fresh launch (not re-creation or Recents), iOS remembers a
taken token's digest (`e2eSessionTokenTaken`). A launch argument that is not adopted ends signed
out (stored session removed). The token is never logged by the app.
Android needs `GOOGLE_MAPS_API_KEY` in the build environment or the map crashes (BUG-016); Detox
skips the `@markers` scenarios on Android (BUG-017, open, mitigated: the `@nearby-list` scenarios
and Maestro `02`/`07`/`08` check searches and live pushes through the map screen's list view, whose
rows `nearby-item-<_id>` are real views on both platforms). On iOS a marker is found by its avatar's
testID `avatar-<_id>` (the `Marker`'s own `marker-<_id>` is not in the window, BUG-018). A fresh
install (Maestro `clearState`, Detox `delete: true`) starts signed out, or as the launch token's
user: the app's first-launch check wipes the session the iOS Keychain kept (BUG-019, fixed), so
no flow resets the Keychain. How to run: `qa/mobile-tests/README.md` (`npm run metro:e2e`, `npm run build:android`,
`npm run test:android` / `npm run maestro`; iOS: `metro:e2e:ios`, `build:ios`, `test:ios`).

### QA (`qa/` — separate npm workspace, install here too)
```bash
cd qa
npm ci                    # sets up the backend-tests/web-tests/mobile-tests workspaces (one lockfile, qa/package-lock.json)
npm run test:backend      # Cucumber.js against dev/backend/src, in-process (supertest + mongodb-memory-server)
npm run test:web          # Playwright + playwright-bdd, real backend+Mongo, only GitHub API mocked
npm run test:mobile       # prints guidance, then runs Maestro (needs a booted emulator, E2E APK, `npm run metro:e2e`)
npm run test:all          # == bash run-all-tests.sh — runs all three, merges into reports/index.html
npm run test:smoke        # @smoke-tagged scenarios only (backend + web)
npm run test:regression   # @regression-tagged scenarios only (backend + web)
```
Single-suite tag filtering (run from inside the relevant `qa/*-tests/` dir):
```bash
cd qa/backend-tests && npx cucumber-js --tags '@smoke'
cd qa/backend-tests && npm run unit              # plain Jest: calculateDistance, parseStringAsArray
cd qa/web-tests && npx bddgen && npx playwright test --grep @smoke
cd qa/mobile-tests && npm run maestro            # E2E backend + Maestro flows; needs a booted emulator/simulator with the E2E build installed and `npm run metro:e2e` running (README)
cd qa/mobile-tests && npm run unit               # QA mobile unit tests (uses dev/mobile's Jest; npm ci there first)
```
`run-all-tests.sh` accepts `TAGS="@smoke" ./run-all-tests.sh` and `RUN_MOBILE=true` (mobile
is opt-in: Maestro CLI, a booted emulator/simulator with the E2E build, and `npm run metro:e2e`).

## Architecture

### Backend request/data flow
`dev/backend/src/app.js` (`createApp` / `createServer`) assembles everything in one fixed order —
trust proxy, CORS, JSON body parsing, routes, JSON 404, global error handler — and wraps it in a
raw `http.Server` (not `app.listen`) so Socket.io (`context.realtime.attach(server)`) shares the port.
`index.js` and **both test harnesses** (`qa/backend-tests/.../testApp.js`,
`qa/web-tests/.../backend-server.js`) call it, so middleware order can't drift between prod and
tests. **No runtime state is a module singleton:** each `createApp()`/`createServer()` call builds a
fresh server context (`src/serverContext.js`: Socket.io + `connections`, the push `bus`, the OAuth state and
one-time code stores, the three rate limiters, the `writesByAccount` queue and its `accountLeases`, and the announcer /
`devOwnership` queue operations bound to them, the readiness state `health` (PR5, below), plus `start()`/`close()` and
`beginDraining()` (one-way: `/readyz` answers 503 from then on) and `beginShutdown()`/`isShuttingDown()` (PR6:
draining plus a one-way flag; while set, `app.js`'s server `close` listener does not call `context.close()`, the
graceful shutdown does, after the lease hand-back); `createServer()` returns `{ app, server, context }`,
also `app.locals.context`). Controllers and routes are factories over it (`createRoutes`,
`createDevController`, `createAuthController`, `createHealthController`). Since multi-instance PR1 the stores and limiters
keep their data in MongoDB, shared by every instance (see Auth); since PR2 live pushes are shared
too (**push bus**, below); since PR3 one account's writes are serialized across instances by a
MongoDB lease per account under the local queue (**account leases**, below); sockets stay per
instance. The one
deliberate exception is `config/auth.js`'s `fallbackJwtSecret` (random per process when
`JWT_SECRET` is unset outside production): separate processes need one `JWT_SECRET`, or a token
from one is `token_invalid` on another. `websocket.js` `SOCKET_OPTIONS` is one object shared by
every `io` (Socket.io writes `path` onto it): per-instance options go in a copy. Every error, including unknown routes, is JSON `{ error, code, details }`
(`middleware/errorHandler.js`, BUG-012); it never returns stacks and never logs request bodies.
Unknown errors are 500 `internal_error`, whatever `status` they carry; the only typed 5xx is
`ProfileBusyError` (`utils/profileBusyError.js`) → 503 `profile_busy` + `Retry-After: 1`, one warn line
(`/readyz`'s 503 `not_ready` is the route's own answer, not an error).
Routes (`dev/backend/src/routes.js`):

- **Health** (multi-instance PR5, `services/health.js`, `controllers/HealthController.js`, spec
  `dev/docs/08-health-endpoint-spec.md`, user decisions 2026-12-16; ops in
  `dev/docs/07-deploy-guide.md` section 9): `GET /healthz` and `GET /readyz`, **public, behind no
  rate limiter** (the MongoDB limiters would turn "MongoDB down" into 500), before the token routes,
  `Cache-Control: no-store`, no `ETag` (written with `res.end`: never a 304); `HEAD` mirrors the
  status with no body; `POST`/`PUT`/`DELETE`/`PATCH` get the JSON 404; `OPTIONS` is the CORS
  preflight, as on every route; a trailing slash, other letter case or a query string
  (`/readyz?x=1`) reaches the same route.
  `/healthz` is always 200 `{ "status": "ok" }` (never MongoDB, bus or draining). `/readyz` is 200
  `{ "status": "ok" }` only if, in this order: not draining, started (`context.start()` ran, i.e.
  the server listens), the bus reached `tailing` since start (a latch: cursor re-opens never flip
  it) and is not `disabled` (uncapped `dev_events`) or `stopped`, and MongoDB answers
  (`readyState === 1` and one `admin().ping()` on the existing connection, bounded at 1 s by a
  timer, single flight: an unanswered ping is reused, never doubled; result cached 2 s); else 503
  `{ "error": "service is not ready", "code": "not_ready", "details": [] }`, identical for every
  cause. Index builds are not part of it. The cause is only logged: one warn
  `Readiness: not ready (<check>), GET /readyz answers 503` when a ready instance stops being ready
  (so never `not_started`; the checks that need no MongoDB run again after the ping, QA-H-1),
  one `Readiness: ready, GET /readyz answers 200` when it becomes ready (first time included), none
  per probe; evaluated only when probed. Checks are injectable for tests via the `health` option of
  `createServerContext`/`createServer` (`connection`, `ping`, `pingTimeoutMs`, `cacheMs`, `now`).

- **Auth** (`AuthController`, spec in `dev/docs/03-auth-spec.md`, details in
  `dev/docs/00-architecture.md`): `GET /auth/github` (PKCE S256 required, redirect allow-listed)
  → `GET /auth/github/callback` → client gets a 60 s one-time code → `POST /auth/token`
  (`code` + `code_verifier`) → 7-day HS256 JWT. `GET /auth/me` is behind `requireAuth`
  (`middleware/auth.js`; 401 codes `token_missing`/`token_expired`/`token_invalid`). State,
  codes and rate-limit counters are **in MongoDB, shared by every instance** (multi-instance PR1;
  standalone mongod 4.4+, no replica set): `auth_one_time` (`models/AuthOneTime.js`,
  `utils/sharedOneTimeStore.js`: `_id` = sha256 of the raw state/code, never the raw value or the
  GitHub token; consumed by one atomic `findOneAndDelete` that burns it whether expired or not and
  checks expiry against MongoDB's clock, `$$NOW`) and `rate_limits` (`models/RateLimit.js`,
  `middleware/mongoRateLimitStore.js`, an express-rate-limit Store; fixed windows by `$$NOW`; it
  returns `resetTime` as `Date.now()` + the time left by `$$NOW`, so the headers are right under
  clock skew). TTL indexes (built by `index.js`) only clean up. A store failure fails closed (500
  `internal_error`, logged without keys, `utils/sharedStateError.js`), session checks included
  (`GET /auth/me` makes one MongoDB round trip for its limiter); except that a code-store failure
  at the callback, after the state was spent, still redirects to the client with
  `error=sign_in_failed&reason=sign_in_unavailable` (no code). `utils/oneTimeStore.js` is
  the old in-memory store, kept for its unit tests only. Env: see `dev/backend/.env.example`.
  **Every dev-facing surface requires a token: `POST /devs`, `GET /devs`, `GET /search`,
  `GET`/`PUT`/`DELETE /devs/me` and the Socket.io handshake** (only `/auth/*`, `/healthz` and `/readyz` are public). Backend and web tests
  must sign in first (use the harnesses' test sign-in helpers). The JWT carries a sanitized, size-capped `profile` claim
  (`utils/githubProfile.js`; keep tokens well under 2048 bytes, the `expo-secure-store` limit).
  **Identity is GitHub's numeric user id, not the login** (spec Q10): token `sub` = the id (decimal
  string), plus `login` and `login_read_at` (when GitHub was read at the callback); `req.user` is
  `{ github_id, github_username, profile, login_read_at }`. Tokens without these are `token_invalid`.

- **Profile ownership** (`services/devOwnership.js`): a dev with my `github_id` is mine; a legacy
  dev (stored `github_id` names no account: missing, null, `""`, `"not-a-number"`, 0, ...; one rule,
  `utils/githubId.js` `storedGithubId`, shared with the CLI: any numeric BSON type or the canonical
  string `"222"` IS account 222's, and its next write stores the plain number) whose login matches mine case-insensitively is claimed on my first
  POST/PUT/DELETE (atomic conditional update matching the login and the stored avatar: the same
  string, or with no evidence also any non-string; keeps `_id`/data; `GET /devs/me` reads without
  claiming); a dev owned by another id is never readable or writable by me. **Claim guard** (spec
  `dev/docs/05-claim-guard-spec.md`): a legacy dev whose **stored** avatar is a string that parses
  (`utils/githubAvatarId.js`) to another account's id is treated like that
  account's dev: 404 on GET/PUT/DELETE, displaced by my sign-in or POST (which registers me
  fresh); one warn log line with ids and login only. Logins stay **unique**
  (case-insensitive index) and the **newest GitHub read wins**: a sign-in, POST or PUT whose
  `login_read_at` is strictly newer than the holder's `github_username_seen_at` *displaces* the
  holder (login → `_stale_<_id>` via `staleLoginFor`, hex-encoded for non-ObjectId `_id`s, `github_username_stale: true`, nothing else changed, never
  deleted, `dev-updated` pushed) and takes the login; an older session gets 409
  `github_username_conflict` (POST) or keeps its stored login (PUT). Clients show "Perfil do GitHub
  indisponível" and no link for stale logins. Displaced legacy devs can't be claimed: an operator assigns or merges them with
  `dev/backend/scripts/legacy-devs.js` (separate process, single-document conditional writes, no
  queue keys; the avatar id parser `utils/githubAvatarId.js` is only evidence for legacy devs, for the CLI and the claim guard).
  These multi-account writes take both accounts' queue keys in sorted order, then their account
  leases in the same order (`keyedQueue.runAll` via `inLoginOrder`); don't add another lock order.
  Retries are bounded (`resolveOwnDev`'s claim loop and `inLoginOrder`: `MAX_ATTEMPTS`/`MAX_ROUNDS`;
  an account lease held elsewhere: 5 s from the request's arrival, 1 s at sign-in);
  giving up throws `ProfileBusyError` → **503 `profile_busy`**, `Retry-After: 1` (POST /devs,
  PUT/DELETE /devs/me; GET /devs/me never claims, so never gives up; sign-in catches it and still
  succeeds). Web and mobile show "Perfil ocupado, tente novamente." and never sign out for it.
  The caller's own profile is unchanged then; displacements done in earlier rounds stay (pushed).
  **Conditional writes match stored values** (QA-PB-1): `_id`/`github_id`/login as the driver read
  them (`storedDoc`, `asStored`, `writeStored`), never Mongoose's cast of hand-edited data; a miss on
  an unchanged document the filter can't match is a plain 500 naming the stored `_id`, never 503.
  `GET /devs` and `GET /search` also answer the stored `_id` (lean + `models/utils/hydrateStored.js`).

- `POST /devs` (`DevController.store`, behind `requireAuth`) — registers **the signed-in user**:
  the username and `name`/`avatar_url`/`bio` come from the token (`req.user`, captured from
  GitHub's `/user` at sign-in); a body `github_username` is ignored, and there is **no GitHub API
  call** at registration any more. Input is validated by `utils/validateDevInput.js` (400 with
  `{ error, details[] }`). The dev is created with one atomic `findOneAndUpdate` upsert, backed by
  a **unique case-insensitive index on `github_username`** and a partial unique index on `github_id` (`models/Dev.js`, collation
  `{locale:'en', strength:2}`); a lost race (E11000) returns the existing dev, and only the
  request that created the dev pushes `new-dev` (the context's announcer,
  `services/devEvents.js`, over `realtime.findConnections()` + `sendMessage()`, then the push bus) to nearby, tech-matching sockets of every instance. An already registered user gets their dev back unchanged.
  If legacy case-duplicates block the index build, `index.js` logs it and keeps running.
- `GET /devs/me`, `PUT /devs/me`, `DELETE /devs/me` (`DevController`, BUG-008 fixed) — the signed-in
  user's own profile; there is no `/devs/:username` route, so nobody can touch another profile.
  `GET` → 200 or 404 `dev_not_found`. `PUT` needs techs + latitude + longitude (same validation as
  POST, no partial update), refreshes name/avatar/bio from the token, ignores body identity fields,
  404 `dev_not_found` without a profile, and pushes **`dev-updated`** to sockets matching the *new*
  location/techs (never `new-dev`; sockets that only matched the old values get nothing). `DELETE`
  is a hard delete → 204 (404 `dev_not_found` without a profile) and pushes **`dev-deleted`**
  `{ _id, github_id, github_username }` to sockets matching the old location/techs. PUT/DELETE are rate
  limited per account id (`PROFILE_RATE_LIMIT_MAX`, default 30/15 min, 429 `rate_limited`).
  **Writes for one account (POST, PUT, DELETE, the sign-in login refresh, displacements; key
  `github_id:<id>`) are serialized across instances** by the context's `writesByAccount`: the local
  FIFO `utils/keyedQueue.js` and, under it (its `hold`), the **account leases** (multi-instance PR3,
  `utils/accountLeases.js`, collection `account_leases` `{ _id: key, owner, expiresAt, lastEvent?,
  waiter?, waiterAt? }`, TTL index for cleanup only, built by `index.js`). Within an instance writes
  keep arrival order; across instances they run one at a time but **not in arrival order**: waiters
  poll with jittered backoff, and one live waiter registers in the lease and gets the next turn
  (`handoffMs` 500 ms reservation, QA-MI3-5; a `waiterAt` ahead of `$$NOW` reserves nothing, QA-MI3-9). Acquire = one pipeline `findOneAndUpdate` upsert on
  `{ _id }` that takes the lease only if free (missing, `expiresAt` <= `$$NOW`, or no date) and not
  reserved for another waiter, and cuts a held expiry further ahead than `$$NOW` + lease back to that
  (QA-MI3-3; MongoDB refuses `$expr` in an upsert filter). Lease 15 s, renewed every 5 s by owner,
  renewal stops after 60 s held; a mongod clock step forward of more than 10 s expires live leases
  early. The wait budget is **5 s from the request's arrival** (keyedQueue passes `arrivedAt` to
  `hold`, QA-MI3-2; at least one attempt), **1 s for the sign-in refresh** (`signInAcquireTimeoutMs`,
  QA-MI3-6), then `ProfileBusyError` (503 `profile_busy`, `Retry-After: 1`); a MongoDB error acquiring
  is a `SharedStateError` (500, fail closed). The **answer goes out when the task settles** and the
  local queue goes on at once; the lease is **parked**: released (a conditional update on
  `{ _id, owner }` that frees it, owner null, and stores the **watermark** `lastEvent: { origin, id,
  at }`, the last written bus event) only after the bus publishes made under it settle (max 2 s;
  `utils/publishTracker.js`, AsyncLocalStorage; `devEvents` hands each `publish()` promise over). The
  next write of the same key on the same instance **carries the parked lease over** (one renewal by
  owner that also reads the waiter reservation) and runs at once, unless another instance's waiter is
  live or the lease has been held 60 s in all; then it is released and re-acquired, waiter first
  (QA-MI3-4, QA-MI3-7). The next holder on another instance, if its tailer has not handled the
  watermark event yet (`bus.whenPushed`), runs its task at once but **fences its own local pushes**
  behind it (max 2 s, `watermarkWaitMs`), so its own watchers get the events in database order too
  (QA-MI3-1); local pushes of one account on one instance also stay behind the previous write's
  fence. If that wait gives up, the account is **superseded** up to that event (its bus `ts`, read
  once, before the lease is released): older events of the account arriving later from the bus are
  dropped for this instance's sockets (`devEvents.receive` asks `accountLeases.isSuperseded`; 10 s,
  10000 accounts at most), newer ones never (QA-MI3-8).
  Release/renew errors only log (account id only). A lost lease logs one warn line and the write in
  flight finishes as usual (no fencing on a standalone: it may overlap the next holder's write;
  residual risks in `dev/docs/00-architecture.md` "Account leases"). Multi-key writes (`runAll`) take
  the local keys, then the leases, both in sorted order; don't add another lock order. Sign-in's
  `refreshLoginAtSignIn` catches both errors (sign-in still succeeds). `context.close()` stops renewals,
  frees held and parked leases (bounded 2 s; parked ones **without** their watermark) and refuses new
  ones, so the graceful shutdown calls it only after running tasks finished (request wait) and
  `accountLeases.idle()` (every parked lease released the normal way, after its bus publishes); a task
  still running after the request wait loses its lease early. The legacy CLI takes no lease and sends no event (its single-document conditional
  writes exclude the API's). Route new per-user writes through `inAccountOrder`/`inLoginOrder`.
  `validateDevInput` caps techs at 30 entries of 50 characters (POST and PUT).
  Running more than one instance: `dev/docs/07-deploy-guide.md`.
- **Push bus** (multi-instance PR2, `services/devEventBus.js`, spec in `dev/docs/00-architecture.md`
  "Live push bus"): `announce()` pushes to this instance's matching sockets at once (unchanged), then
  publishes `{ event, position, techs, payload }` (payload = the JSON text Socket.io sends, so remote
  sockets get identical bytes; no tokens, no request data) to the MongoDB **capped collection
  `dev_events`** (16 MB / 50000 docs, created capped at first use; standalone mongod 4.4+, no replica
  set, no change streams). Every instance tails it with a tailable awaitData cursor and pushes other
  origins' events to its own sockets (`events.receive`, same `isNearby` + techs rule). Resume point
  is a **server-filled BSON Timestamp `ts`** (second field; never ObjectId order or instance
  clocks): an instance inserts a start marker and delivers only later events (no replay); a dead cursor
  re-opens from the last `ts` minus 5 s (deduped by `_id`); "capped position lost" jumps to a new
  marker; bounded backoff 100 ms to 5 s, one warn line per failure, never crashes or spins. Publishes go
  through one FIFO per instance (ordered `insertMany`, one batch at a time), so per-account order
  holds; a failed insert logs one warn line (no payload) and never fails the request (clients
  reconcile on their next search). A non-capped `dev_events` logs an error and leaves that instance
  local-only. `createServer()` starts tailing on `listening` and `context.close()` (called on server
  `close`, or by the graceful shutdown after `bus.idle()`) stops it, bounded at 2 s even with MongoDB down. Each bus document is handled on its own
  (a bad one is skipped and counted, logged at most once a minute); a document's own `ts` never
  moves the resume point past the server's "now" (estimated from the last marker), and one dated
  more than 2 s past it (hand-written, or written before a mongod clock step back) is skipped, never
  delivered; re-opens overlap 5 s (dedupe 10 s / 20000 ids, never re-starting at or before an id the
  cap evicted); an uncapped `dev_events` holding only bus documents (an insert
  after a drop) is re-created capped, any other is left alone. Multi-instance deployments need **websocket-only clients** (mobile sets
  `transports: ['websocket']`; the server still accepts polling for old builds on one instance;
  its `allowRequest` accepts the app's own-origin WebSocket, see BUG-006 below).
  `scripts/legacy-devs.js` publishes nothing.
  Running more than one instance: `dev/docs/07-deploy-guide.md`.
- `GET /devs` and `GET /search` are behind `requireAuth` (auth is checked before query params, so
  anonymous calls get 401, not 400).
- `GET /search` (`SearchController.index`) — Mongo `$near` geo query on the `Dev.location`
  `2dsphere` index (`dev/backend/src/models/Dev.js`), `$maxDistance: NEARBY_RADIUS_METERS`, filtered by
  `techs: { $in: techsArray }`. Query params are validated (400 on missing/invalid).
- `dev/backend/src/websocket.js`: an `io.use` middleware authenticates and validates every
  handshake. The token is read **only** from `socket.handshake.auth.token` (never the query
  string); lat/long/techs come from the handshake query. Any refusal is a `connect_error` with
  `err.data = { code, details }` (`token_missing`, `token_expired`, `token_invalid`,
  `subscription_invalid`, `internal_error`) — this replaced the old `subscription-error` event.
  A refused socket never reaches `connection`, so it is never added to the in-memory
  `connections` array (id, coordinates, techs); entries are removed on `disconnect`
  (BUG-010/011). The token is checked on connect only (Q6), `connectTimeout` is 10 s, and
  CORS `allowRequest` runs before the middleware. Matching uses `isNearby()`.
  **The "nearby" radius lives in one place, `dev/backend/src/utils/nearby.js`**
  (`NEARBY_RADIUS_METERS`, `isNearby`), used by both `/search` and the websocket. `isNearby`
  mirrors MongoDB's `$maxDistance` exactly: inclusive (`<=`), and `calculateDistance` uses
  MongoDB's 2dsphere Earth radius (6378.1 km, not 6371). Keep it that way, or the live push
  and the search disagree at the edge (BUG-002, fixed; guarded by `qa/backend-tests/features/radius.feature`).
- `techs` arrives everywhere as a comma-separated string and is normalized via
  `parseStringAsArray` (trims each entry, drops empty ones) — the same function is reused in the controller and
  the websocket handshake parsing; keep them consistent if you change the format.

### Client responsibilities
- `dev/web/` (`dev/web/src/App.jsx`): GitHub sign-in (PKCE, `services/auth.js`; token in
  localStorage `devradar.session_token`, followed across tabs via the `storage` event; callback
  route `/auth/callback`), then the profile form (no username field): "Salvar" to register, or,
  when `GET /devs/me` finds a profile, prefilled "Atualizar" plus "Excluir meu perfil" behind an
  in-page confirmation (never `window.confirm`; the tests can't drive native dialogs). Only a 404
  with `code: 'dev_not_found'` means "no profile". Plus a flat list from `/devs` — no map. Every 401 signs out. A deployed build needs an SPA fallback so
  `/auth/callback` serves `index.html` (see `dev/web/.env.example`). "Sair" is local only: tokens
  can't be revoked server-side.
- `dev/mobile/`: `SessionContext.js` gates the app — no session shows `pages/SignIn.js`
  ("Entrar com GitHub": PKCE via `expo-crypto` + `expo-web-browser` `openAuthSessionAsync`
  against the backend flow, `services/auth.js`); an unreachable backend shows
  `pages/SessionUnavailable.js`. The token lives in **`expo-secure-store`** (`services/session.js`),
  never AsyncStorage. On iOS it is in the Keychain, which outlives deleting the app, so
  `SessionContext.restore` first runs `services/installCheck.js` (BUG-019, fixed; spec
  `dev/docs/11-reinstall-sign-out-spec.md`), once per process, on both platforms: no install marker
  (`services/installMarker.js`, a file in the document directory via `expo-file-system/legacy`,
  deleted with the app; **never in the Keychain or expo-secure-store**) means a first launch after
  an install, so the stored session is wiped (`wipeStoredSession`), then the marker is written,
  before the E2E launch token, `loadToken` and `GET /auth/me`; after a wipe the store is not read
  again in that process until `saveToken` (iOS's delete never reports failure). Failures fail
  toward signed out (a refused delete: the old token is not loaded this launch, no marker, retried
  next launch), each step bounded at 3 s; every successful `saveToken` in `SessionContext` is
  followed by `confirmInstall()`, which writes a marker the check could not, or the next launch
  would wipe the new session. Tests that launch with a stored session mock the marker as present.
  The app scheme is **`com.matmss.mobile`** (must match `app.json`, `src/config.js`, the Android
  intent filter, the iOS `ios/mobile/Info.plist` `CFBundleURLSchemes` and every
  `PRODUCT_BUNDLE_IDENTIFIER` in `ios/mobile.xcodeproj/project.pbxproj`, and the backend
  `MOBILE_APP_SCHEME`; `dev/tests/mobile/config.test.js` checks this). Expo Go can't finish sign-in (`exp://` is refused);
  use a development build. Any 401 or socket auth refusal for the *current* token returns to
  sign-in; failures for a stale or null token are ignored.
- `dev/mobile/src/pages/Main.js` is the map experience: `expo-location` for device position →
  `GET /search` (Bearer token) → renders `react-native-maps` markers → opens a Socket.io connection
  scoped to the current map region (`services/socket.js`, token in the handshake `auth` payload,
  WebSocket transport only so no sticky sessions are needed, multi-instance PR2)
  to receive live `new-dev`, `dev-updated` and `dev-deleted` pushes (merged by `services/devList.js`:
  replace by `_id`, then `github_id`, then (legacy only) case-insensitive login, add if new, remove on delete). It only connects if still mounted and the token the search
  used is still the session's (QA-AUTH4-1). A location permission denied with `canAskAgain: false`
  shows "Abrir configurações" (`Linking.openSettings()`); while a denied message is up, returning to
  the foreground re-reads the permission with `getForegroundPermissionsAsync` (never a prompt: the
  system dialog itself toggles `AppState`), one check at a time. While locating it shows a busy
  state (`location-loading`, no buttons, never blank), and a position that doesn't come within
  `LOCATION_TIMEOUT_MS` (15 s; expo-location has no timeout) is "unavailable" with a working retry;
  if that read still answers and no newer check started (a per-check counter), it shows the map.
  Its "Ver lista" / "Ver mapa" toggle (`nearby-list-toggle`, spec `dev/docs/12-nearby-list-spec.md`)
  shows the same `devs` as a list (`components/NearbyList.js`, `services/nearbyList.js`): nearest
  first from the last successful search's centre, ties by name; a per-row "Ver perfil" button
  (`nearby-item-profile-<_id>`) is the only way to open a profile from it, never for a stale or
  invalid login. The `MapView` stays mounted under the list (hidden from screen readers), so
  toggling never searches, reconnects or moves the region; a search announces its result count.
  Large text, keyboard and empty search (spec `dev/docs/16-map-screen-usability-spec.md`): font
  scaling stays on; only the search field, toggle, search error and banner (2.0) and the header's
  title, buttons and username (1.5, `services/textScale.js`) set `maxFontSizeMultiplier`, never the
  rows. The search form, toggle, map-view error and list are one column over the map
  (`map-overlay`, `pointerEvents="box-none"`), no fixed `top` offsets; the banner is at most 40% of
  the screen's laid-out height (scrolls inside, `profile-banner-scroll`); from font scale 1.5 a row
  stacks "Ver perfil" below its details; above 1.3 the header (`routes.js`, custom title
  `map-header-title`) hides `signed-in-username`, whose maximum width below that leaves the title
  and buttons their room (`headerUsernameMaxWidth`). `search-button` and the keyboard's search key
  both call `Keyboard.dismiss()` first; a field with no tech after `splitTechs` sends nothing and
  shows "Digite pelo menos uma tech para buscar. Ex.: ReactJS" in `search-error`. In tests,
  react-native's Jest preset reports `fontScale` 2: set it with `Dimensions.set` where it matters.
  Capped text (`maxFontSizeMultiplier`) is keyed by `textScaleKey(name, fontScale)` (a name unique
  among its siblings, QA-MS-7) so it mounts again after a live change: iOS keeps its old, clipped
  box otherwise (QA-MS-6); never key the map, the
  search field or a state holder.
  On Android a font size change while the app is open re-creates the activity (the search and list
  are lost, the text is drawn right); `fontScale` stays out of MainActivity's `configChanges`: handled
  in place, React Native 0.86 did not re-measure the text on screen (user decision 2026-12-26).
  `dev/mobile/src/pages/Profile.js` is just a `WebView` pointed at the dev's GitHub profile URL
  (only for a valid GitHub login, `services/githubLogin.js`) — other devs have no native profile screen.
- `dev/mobile/src/pages/MyProfile.js` (route `MyProfile`, spec `dev/docs/14-mobile-profile-spec.md`)
  registers, edits or deletes the user's own profile, opened by "Meu perfil" (`my-profile-button`)
  in the map's header; the map stays mounted under it. On open `GET /devs/me` picks the form (200
  "Atualizar", 404 `dev_not_found` "Salvar" plus a device read, anything else an error with retry);
  saves send only `techs`/`latitude`/`longitude` (`services/profile.js`, pt-BR messages, never the
  server's text). Techs are chips (`components/TechChips.js`, `services/techChips.js`: split on
  commas when added, exact duplicates refused, the backend's 30 x 50 code points); the location is
  the device's (the map's rules, `services/location.js`) or the map's centre (`ProfileContext.js`,
  reset per session), sent as read. 401 ends the session as elsewhere; the 409 "Sair" is
  `signOut`. "Excluir meu perfil" (edit mode) asks in-screen first; 204 or 404 `dev_not_found` is
  registration mode. Every state (loading, load error, form) shows "Conectado como <login>" (`profile-signed-in-as`, spec 16 R9). `ProfileContext.js` reads `GET /devs/me` once per session for the map's
  no-profile banner (`components/ProfileBanner.js`, below the map and list, never over them;
  "Agora não" until the next launch or sign-in) and carries each write's outcome to `Main.js`, also
  after leaving the screen: a save shows my values on my entry and silently re-runs the last
  successful search (same centre and techs, no reconnect or announcement), a delete removes my entry.
- Brand colours (spec `dev/docs/15-palette-spec.md`) live only in `dev/mobile/src/theme.js` and the `:root` of `dev/web/src/Global.css` (plus the web `theme-color`/`theme_color` literals in `index.html` and `manifest.json`, which can't read it): filled = primary (green), text/outline = secondary (blue), destructive = the existing red; the guard tests (`dev/web/src/palette.test.js`, `dev/tests/mobile/theme.test.js`) reject token values or the old purples written anywhere else.
- Both web and mobile read their backend URL from an env var with a `localhost:3333`
  fallback: `VITE_API_URL` (web, `import.meta.env`, Vite's convention; `REACT_APP_API_URL` is no
  longer read) / `EXPO_PUBLIC_API_URL` (mobile, Expo's native convention). Both are inlined at
  build time — restart the dev server/bundler after changing them.

### QA workspace structure
`qa/` mirrors the three app layers 1:1, each suite matched to that layer's actual stack
rather than a single cross-language framework:

- `qa/backend-tests/` — Cucumber.js `.feature` + step definitions, driving the real Express
  `app` in-process via `supertest` against a real ephemeral MongoDB (`mongodb-memory-server`
  — needed because `2dsphere` geo queries can't be faithfully mocked). `nock` stubs
  GitHub's OAuth token exchange and `GET /user` (`support/github-mock.js`); nothing stubs
  `/users/*`, so any registration-time GitHub lookup fails the scenario.
- `qa/web-tests/` — Playwright + `playwright-bdd`. `playwright.config.js` boots a **real**
  backend + real ephemeral Mongo via `features/support/global-setup.js` (see
  `INTEGRATION_BACKEND_PORT`) and the real Vite dev server (`npm start`, `VITE_API_URL` set to the
  harness backend) — deliberately no `page.route`
  mocking; only GitHub and browser geolocation (`context.setGeolocation`) are faked: nock for
  GitHub's server-side OAuth API, `context.route` for the authorize page and avatar images, and
  a hook (`support/github-network.js`) fails any scenario whose browser reaches real GitHub.
  Runs with `workers: 1` (scenarios share one backend); `step_definitions/isolation.hooks.js` empties
  it before **every** scenario (BUG-014), so seed whatever a scenario needs in its own steps.
  Run `bddgen` before `playwright test` (or use the `pretest`/`test:*` npm scripts, which do
  it automatically) — it compiles `.feature` files into Playwright test files.
- **Test servers bind `127.0.0.1` only, and clients use `127.0.0.1`, never `localhost`** (BUG-013):
  a server listening on `::` lets another macOS process bind `127.0.0.1` on the same port and steal
  the traffic (foreign 404/400 bodies, flaky scenarios). Backend tests go through
  `support/loopback.js`; the web harness backend uses `127.0.0.1:3334` and the Vite dev server `127.0.0.1:3000`
  (`dev/web/vite.config.js`, `strictPort`).
  Cucumber runs with `forceExit`.
- **Second backend instance** (multi-instance work): `startTestInstance(world)` in
  `qa/backend-tests/features/support/testApp.js` starts another `createServer()` in-process on
  127.0.0.1, sharing the MongoMemoryServer and the nock GitHub mock (closed by `hooks.js`). Each
  scenario's own instance is `this.app`/`this.server`/`this.context`. `multi-instance.feature`
  (`@multi-instance @regression`): since PR1 two instances share states, one-time codes and
  rate-limit counters (details in `shared-auth.feature`, store-level checks in
  `shared-stores.feature`), since PR2 live pushes (details in `push-bus.feature`: payload identity,
  order, no replay, failure handling, cursor death, fell-behind, close), and since PR3 one account's
  writes (a write on B waits for the same account's write held on A; details in
  `account-lease.feature`: busy 503, takeover of expired/broken leases, renew, lost lease, cross-instance
  displacement and login swap without deadlock, event order on a third instance, publish wait cap,
  close, Mongo error 500; QA's `mi-pr3-review.feature`: order on the next holder's own instance,
  budget from arrival, far-future expiry clamp, answer not delayed by the bus, no starvation, short
  sign-in wait), but not sockets or the local queues. A released lease stays stored (owner null) as
  the watermark until the TTL index removes it: "no account lease should be stored" checks none is held.
  `startTestInstance(world, { eventBus: { collectionName }, accountLeases: { leaseMs, renewMs, acquireTimeoutMs, publishWaitMs, ... } })`
  awaits the instance's bus start marker; scratch bus collections are dropped by push-bus.steps.js.
  `hooks.js` empties every collection before each scenario, `auth_one_time`, `rate_limits` and
  `account_leases` included (plus `context.rateLimits.reset()` / `signInStores.clear()`, which clear them for every
  instance), but **never `dev_events`** (no model; never dropped or emptied under live cursors): each
  instance only delivers events after its own start marker, and the After hook awaits every
  instance's `context.close()` (stops its tailer, drains its queued bus writes, releases its leases),
  so no event or lease crosses scenarios. Those expire by MongoDB's clock, so `N seconds pass`
  (auth.steps.js) also moves their stored expiry back, leases included (`support/shared-state.js`
  `ageSharedState`). The web harness `/__test__/reset`
  empties devs only, as before (its limits are 100000).
  `graceful-shutdown.feature` (`@graceful-shutdown`, PR6) drives `createShutdown` in process (signals
  from an emitter, an `exit` stub that snapshots the instance, short bounds, a stand-in mongoose: the
  suite's connection must stay open) and the real `index.js` as a child process (`@backend-process`:
  `startup-retry.steps.js`'s steps and hooks, real signals, default timings); QA's
  `graceful-shutdown-review.feature` (`@graceful-shutdown-review`) adds pipelining, a client that hung
  up, and a signal during a first-connection attempt.
- `qa/mobile-tests/` — Detox + `jest-cucumber` is the primary suite (`.detoxrc.js` targets
  `Pixel_6a_API_34` emulator / `iPhone 17` simulator, `DETOX_IOS_DEVICE` overrides it); BUG-009
  (launch timeout) is fixed. Last runs 2026-12-23: Android (Pixel 6a API 34 emulator) 9 passed,
  4 `@markers` scenarios skipped (BUG-017, open: Google Maps markers are no views); iOS 26.3
  simulator 13/13, markers included; the six `@nearby-list` scenarios (not `@markers`) run on both.
  `large-text.feature` (spec 16, `@large-text`) sets the device text size before the launch (Android
  `font_scale` 2.0, iOS `content_size` AX5) and restores it in `afterAll` (`e2e/support/app.js`).
  On this 8 GB Mac, timeouts under heavy load (load average ~100) are the host, not the app: rerun
  on a quiet machine. The steps change emulator-wide settings and restore them
  after the feature. `maestro/*.yaml` are black-box flows that need no Detox toolchain and match
  by visible text/testID (9/9 on Android and on iOS, 2026-12-23, flow `08` included, with no
  `clearKeychain` step since BUG-019's fix). Both start the app signed in
  (E2E build, above) against `e2e/support/e2e-backend.js`: the web harness's
  `backend-server.js` + `auth-fixtures.js` reused on `127.0.0.1:3335` (app: `10.0.2.2:3335` on the
  Android emulator, `127.0.0.1:3335` on the iOS simulator) with a per-run JWT secret and a
  harness-only `POST /__test__/session`.
- Backend/web `.feature` files carry `@smoke` / `@regression` / `@edge` / `@P1`/`@P2` tags
  (see `qa/docs/04-qa-process.md` for the full convention) — use `--tags`/`--grep` to filter,
  as shown above.
- `qa/docs/01` through `07` are the requirements → scenarios → test cases → process → bug
  tracker → framework rationale → live report chain, in that reading order; `01-requirements.md`
  was reverse-engineered from the code (there's no separate product spec), so treat it as
  descriptive, not aspirational.
- Known **open** issues worth checking before you "fix" related behavior yourself:
  BUG-016 (Android map needs `GOOGLE_MAPS_API_KEY`; markers not seen with the placeholder key) and
  BUG-017 (Android markers invisible to Detox/Maestro; mitigated by the list view, still open), above. BUG-019 (iOS: the Keychain session
  survived uninstalling the app) is fixed by the first-launch check above. BUG-006 (auth + CORS) is fixed: browser origins must be in
  `CORS_ORIGINS` (`dev/backend/src/config/cors.js`, used by Express and Socket.io; requests with
  no `Origin`, like the native app's HTTP requests, are unaffected), so add any new web client origin there.
  The native app's WebSocket sends the backend's own origin (React Native sets it to the URL it
  dials, QA-MI2-1): the Socket.io `allowRequest` also accepts an `Origin` whose host:port equals the
  host Express reports as `req.host` (`Host`, or the first `X-Forwarded-Host` when the app's
  `trust proxy fn` trusts the peer; the scheme only picks the default port, so an `http://` Origin
  matches a TLS request to the same host);
  Express's CORS doesn't. Full detail and status in
  `qa/docs/05-bug-tracker.md`.
