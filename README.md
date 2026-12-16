# DevRadar

DevRadar lets developers register their location and tech stack — pulled from their
GitHub profile — so nearby developers can discover each other on a map, in real time.
Three client layers share one backend API, grouped under `dev/`, plus a `qa/` folder
that owns all testing — the two top-level folders mirror each other: `dev/` is the app,
`qa/` is everything that verifies it.

## Architecture

| Layer | Path | Stack | Role |
|---|---|---|---|
| Backend | [`dev/backend/`](dev/backend/) | Node.js, Express 5, Mongoose 9 (MongoDB), Socket.io 4 | REST API, geospatial search, real-time push of new devs |
| Web | [`dev/web/`](dev/web/) | React 18 (Vite) | Browser UI to register a developer and view the full list |
| Mobile | [`dev/mobile/`](dev/mobile/) | React Native / Expo SDK 57, `react-native-maps` | Map UI to search nearby devs by tech, view profiles, receive live updates |
| QA | [`qa/`](qa/) | Cucumber.js, Playwright + BDD, Detox/Maestro | Docs, automated tests, and a unified test runner for all three layers above |

Cross-cutting integration: **GitHub sign-in** (OAuth with PKCE). The backend calls GitHub only
while someone signs in, to read their account id, login and public profile (`name`,
`avatar_url`, `bio`). Registration makes no GitHub call.

## How the pieces connect

[`dev/backend/src/index.js`](dev/backend/src/index.js) boots Express on top of a raw
`http.Server` (so Socket.io can share the port) and connects to MongoDB via `MONGO_URI`. The
routes are in [`routes.js`](dev/backend/src/routes.js):

- **Sign-in** (`/auth/*`, public): GitHub OAuth with PKCE ends in a 7-day session token. Every
  other route, and the Socket.io handshake, requires it, except the two health checks.
- **Health checks** (`GET /healthz`, `GET /readyz`, public, for load balancers): liveness and
  readiness, see [`dev/docs/07-deploy-guide.md`](dev/docs/07-deploy-guide.md) section 9.
- **`POST /devs`** ([`DevController.js`](dev/backend/src/controllers/DevController.js)) registers
  the signed-in developer. The identity and profile come from the token, and the location is
  stored as a GeoJSON `Point`. **`GET`/`PUT`/`DELETE /devs/me`** read, update and delete your
  own profile. **`GET /devs`** lists everyone.
- **`GET /search`** ([`SearchController.js`](dev/backend/src/controllers/SearchController.js)) is a
  geospatial query (`$near` on a `2dsphere` index) filtered by tech.
- **Live pushes:** after a write, [`websocket.js`](dev/backend/src/websocket.js) sends `new-dev`,
  `dev-updated` or `dev-deleted` to the connected sockets whose position and techs match. A
  MongoDB-backed bus carries the push to every backend instance.

Details: [`CLAUDE.md`](CLAUDE.md) and [`dev/docs/00-architecture.md`](dev/docs/00-architecture.md).

**Web** ([`App.jsx`](dev/web/src/App.jsx)) is GitHub sign-in, your own profile form (register,
update, delete) and a flat list of `/devs`. It has no map.

**Mobile** ([`Main.js`](dev/mobile/src/pages/Main.js)) is the map experience, after GitHub
sign-in. It reads the device location via `expo-location`, calls `/search`, opens a Socket.io
connection scoped to the visible region, and renders dev pins with a profile callout. Its backend URL is
environment-configurable via `EXPO_PUBLIC_API_URL` (see [`mobile/.env.example`](dev/mobile/.env.example)),
falling back to `localhost:3333`; web uses the equivalent `VITE_API_URL` (Vite) convention.

## Dev docs

[`dev/docs/`](dev/docs/) holds the dev-facing docs: the architecture
([`00-architecture.md`](dev/docs/00-architecture.md), what the system is today), conventions, the
feature specs (`03`-`06`, `08`, `09`), and the operator guide for running several backend instances
([`07-deploy-guide.md`](dev/docs/07-deploy-guide.md): configuration, reverse proxy, rolling
deploys, logs, known limits).

## QA workspace

[`qa/`](qa/) is a self-contained SDET scaffold that sits alongside `dev/`: docs, one
automated test suite per layer, and a unified runner — kept separate from application code.

**Docs** ([`qa/docs/`](qa/docs/)), meant to be read in order:

1. [`01-requirements.md`](qa/docs/01-requirements.md) — requirements reverse-engineered from
   the actual code (there's no separate product spec)
2. [`02-test-scenarios.md`](qa/docs/02-test-scenarios.md) — Gherkin scenarios, the human-readable
   source of truth
3. [`03-test-cases.md`](qa/docs/03-test-cases.md) — granular test cases, traceable to
   requirement IDs
4. [`04-qa-process.md`](qa/docs/04-qa-process.md) — test levels (unit/functional/integration/
   regression/exploratory), the BDD workflow, and tagging conventions (`@smoke`, `@regression`,
   `@P1`, `@edge`)
5. [`05-bug-tracker.md`](qa/docs/05-bug-tracker.md) — lightweight bug template/log until this
   migrates to GitHub Issues or a dedicated tracker
6. [`06-framework-selection.md`](qa/docs/06-framework-selection.md) — the rationale behind every
   tool choice below
7. [`07-test-runner-report.md`](qa/docs/07-test-runner-report.md) — link to a published, merged
   HTML test report

**Automation**, one suite per layer, each matched to that layer's stack:

- **Backend** ([`qa/backend-tests/`](qa/backend-tests/)) — Cucumber.js `.feature` files and
  step definitions, driving the real Express app in-process via `supertest`, against a real
  ephemeral MongoDB (`mongodb-memory-server`, needed since the app's `2dsphere` geospatial
  logic can't be faithfully mocked). `nock` stubs the GitHub API. Plain Jest covers pure-function
  unit tests (`calculateDistance`, `parseStringAsArray`).
- **Web** ([`qa/web-tests/`](qa/web-tests/)) — Playwright + `playwright-bdd`, running against the
  real Express + MongoDB backend; only GitHub's API and browser geolocation are mocked.
- **Mobile** ([`qa/mobile-tests/`](qa/mobile-tests/)) — Detox + `jest-cucumber` as the primary
  approach, with Maestro YAML flows as a fallback that doesn't require Detox's simulator setup.

**Unified runner**: `qa/run-all-tests.sh` (== `npm run test:all` from inside `qa/`) runs all
three suites and calls `qa/merge-report.js` to combine their JSON output into one
`qa/reports/index.html`.

## Getting started

```bash
# Backend
cd dev/backend && cp .env.example .env   # fill in MONGO_URI
npm ci && npm run dev

# Web
cd dev/web && cp .env.example .env
npm ci && npm start

# Mobile
cd dev/mobile && cp .env.example .env    # set EXPO_PUBLIC_API_URL if not on localhost
npm ci && npm start

# QA — run everything against a running backend
cd qa && npm ci
npm run test:backend   # or test:web, or test:all
```

See [`qa/docs/04-qa-process.md`](qa/docs/04-qa-process.md) for when each test level runs
(every commit, every PR, nightly, before release).
