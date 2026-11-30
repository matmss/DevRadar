// Child process for unit/devEventBusClose.test.js (QA-MI2-5): run outside Jest's module sandbox,
// where the MongoDB driver refuses to connect ("Missing required sub-document 'driver' in the
// client metadata document"). Starts its own mongod, a push bus on its own mongoose connection,
// publishes one event, then (mode "down") stops mongod and queues one more, and measures how long
// bus.stop() takes. Prints one JSON line: { mode, stopMs }.
//   node busStopProbe.js up|down
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createDevEventBus } = require('../../../../dev/backend/src/services/devEventBus');

const mode = process.argv[2] === 'down' ? 'down' : 'up';
const event = (n) => ['new-dev', { latitude: -23.55, longitude: -46.63 }, ['ReactJS'], JSON.stringify({ n })];

console.warn = () => {};
console.error = () => {};

(async () => {
  const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  const connection = mongoose.createConnection(mongod.getUri());
  await connection.asPromise();
  const bus = createDevEventBus({ onEvent: () => {}, connection });
  bus.start();
  await bus.ready();
  await bus.publish(...event(1));
  if (mode === 'down') {
    await mongod.stop({ doCleanup: false });
    bus.publish(...event(2));
  }
  const t0 = Date.now();
  await bus.stop();
  const stopMs = Date.now() - t0;
  process.stdout.write(`${JSON.stringify({ mode, stopMs })}\n`);
  await connection.close(true).catch(() => {});
  await mongod.stop().catch(() => {});
  process.exit(0);
})().catch((err) => {
  process.stdout.write(`${JSON.stringify({ mode, error: String(err && err.name) })}\n`);
  process.exit(1);
});
