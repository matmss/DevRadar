// Steps of startup-retry-review.feature (QA review of spec 10). The backend process steps are
// startup-retry.steps.js's; these add a fake MongoDB (support/fake-mongod.js).
const { After, Given, Then } = require('@cucumber/cucumber');
const { expect } = require('chai');
const { startFakeMongod, helloDoc } = require('../support/fake-mongod');

After({ tags: '@startup-retry' }, async function () {
  for (const fake of this.fakeMongods || []) await fake.close();
  this.fakeMongods = [];
});

Given("a MongoDB that drops while the backend's first connection is being set up", async function () {
  const fake = await startFakeMongod((connection, request) => {
    // Connection 1 is the driver's monitor: its handshake is answered, its next heartbeat finds
    // the server gone. Connection 2 is the connect-time checkout of the pool: answered late.
    if (connection === 1) return request === 1 ? { doc: helloDoc() } : 'close';
    if (connection === 2) return { doc: helloDoc(), delayMs: 1500 };
    return 'close';
  });
  this.fakeMongods = [...(this.fakeMongods || []), fake];
  this.mongoUri = `mongodb://127.0.0.1:${fake.port}/devradar_retry?heartbeatFrequencyMS=500&serverSelectionTimeoutMS=3000`;
});

Then('the first retry line should be {string}', function (expected) {
  const handle = this.backendProcesses[this.backendProcesses.length - 1];
  const line = handle.lines.find((entry) => /^MongoDB connection attempt \d+ failed /.test(entry.text));
  expect(line, `Output:\n${handle.text()}`).to.not.equal(undefined);
  const pattern = new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('<s>', '\\d+\\.\\d')}$`);
  expect(line.text).to.match(pattern);
});
