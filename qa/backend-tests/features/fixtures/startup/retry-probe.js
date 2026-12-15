// Runs dev/backend/src/utils/connectWithRetry.js with the real mongoose and MongoDB driver, as
// index.js does, but with a short backoff (injected; there is no setting for it) so that many
// failed attempts fit in a few seconds: spec 10, AC-10 (no MaxListenersExceededWarning, no
// unhandled rejection, no handle left open after many failed attempts) and rule 8 (an index build
// started before the first attempt runs once connected).
//
// Usage: node retry-probe.js <closed uri> <reachable uri> <failures>
// The first <failures> attempts connect to <closed uri> (nothing listens there); the next one to
// <reachable uri>. Prints the Dev index names, drops the probe database, disconnects and must
// then exit by itself (exit code 0).
const path = require('path');

const BACKEND = path.resolve(__dirname, '../../../../../dev/backend');
const mongoose = require(path.join(BACKEND, 'node_modules/mongoose'));
const { connectWithRetry } = require(path.join(BACKEND, 'src/utils/connectWithRetry'));
const Dev = require(path.join(BACKEND, 'src/models/Dev'));

const [closedUri, reachableUri, failuresArg] = process.argv.slice(2);
const failures = Number(failuresArg);

async function main() {
  // Started before any attempt, as in index.js: it must wait across the failed attempts.
  const indexes = Dev.init();
  let calls = 0;
  await connectWithRetry({
    uri: closedUri,
    connect: (uri) => {
      calls += 1;
      return mongoose.connect(calls > failures ? reachableUri : uri);
    },
    backoff: { initialMs: 10, maxMs: 40 },
  });
  await indexes;
  const names = (await Dev.collection.indexes()).map((index) => index.name).sort();
  console.log(`Dev indexes: ${names.join(',')}`);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(`probe failed: ${err && err.name}`);
  process.exitCode = 1;
});
