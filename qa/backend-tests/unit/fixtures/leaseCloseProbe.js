// Child process for unit/accountLeasesClose.test.js (multi-instance PR3): runs outside Jest's
// module sandbox, where the MongoDB driver refuses to connect. Starts its own mongod, builds a
// server context (dev/backend/src/serverContext.js, as createServer does, not listening), takes an
// account lease with a task that never finishes (its renew timer running), then calls
// context.close() and disconnects. Prints one JSON line: { closeMs, leasesLeft, timersLeft }.
// It never calls process.exit on success: the parent checks that the process exits on its own,
// i.e. that close() left no timer (or other handle) of the lease behind.
//   node leaseCloseProbe.js
const mongoose = require('../../../../dev/backend/node_modules/mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createServerContext } = require('../../../../dev/backend/src/serverContext');
const AccountLease = require('../../../../dev/backend/src/models/AccountLease');

console.warn = () => {};

(async () => {
  const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongod.getUri());
  const context = createServerContext({ accountLeases: { leaseMs: 300, renewMs: 50 } });
  let started;
  const taskStarted = new Promise((resolve) => { started = resolve; });
  context.accountLeases.hold(['github_id:1'], () => { started(); return new Promise(() => {}); }).result.catch(() => {});
  await taskStarted;
  await new Promise((resolve) => setTimeout(resolve, 200)); // a few renewals
  const t0 = Date.now();
  await context.close();
  const closeMs = Date.now() - t0;
  // Held leases (a released one stays stored, free: owner null, as the account's watermark).
  const leasesLeft = await AccountLease.collection.countDocuments({ owner: { $type: 'string' } });
  await mongoose.disconnect();
  await mongod.stop();
  const timersLeft = process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  process.stdout.write(`${JSON.stringify({ closeMs, leasesLeft, timersLeft })}\n`);
})().catch((err) => {
  process.stdout.write(`${JSON.stringify({ error: String(err && err.name) })}\n`);
  process.exit(1);
});
