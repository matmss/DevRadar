---
name: mongo-hang-testing
description: Driver 7 ignored op-level timeoutMS on admin ping to a paused mongod (~90 s); SIGSTOP on a scratch MongoMemoryServer gives a real "connection open, nothing answers" case
metadata:
  type: project
---

Found in multi-instance PR5 (health endpoints, 2026-12-16):

- `connection.db.admin().ping({ timeoutMS: 1000 })` (mongodb driver 7.9, mongoose 9.13) sent to a mongod paused with SIGSTOP failed only after about 90 s with MongoServerSelectionError. Operation-level CSOT did not bound it. Any "answer within N s" over MongoDB needs its own timer (services/health.js races a timer and reuses the in-flight ping).
- A real "hung" MongoDB for tests: `process.kill(mongod.instanceInfo.instance.mongodProcess.pid, 'SIGSTOP')` on a scratch MongoMemoryServer (never the suite's shared one); readyState stays 1. Always SIGCONT in an After hook before `stop()`, or stop waits for its kill timeout. A graceful `stop({ doCleanup: false })` instead drops readyState to 0 at once; `start(true)` brings it back on the same port, and the driver reconnects in about 4 s.
- Point only the check under test at the scratch server through a seam (e.g. `createServer({ health: { connection } })` with `mongoose.createConnection(uri)`), so the app's models stay on the shared connection.

**Why:** the timeoutMS assumption would have made readiness hang for 90 s; stopping the shared MongoMemoryServer breaks every other scenario.

**How to apply:** when adding a time bound or a MongoDB-failure test, use a timer, and a scratch mongod with SIGSTOP or stop/start. See [[jest-mongodb-driver-handshake]] (Jest cannot connect: do this in Cucumber or a scratch node script).
