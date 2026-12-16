// Steps for health-review.feature (QA review of multi-instance PR5, feat/health-endpoints).
// Reuses health.steps.js (instances with a MongoDB check I control: world.checks[name].pings),
// push-bus.steps.js ("{int} ms pass") and claim-guard.steps.js (log recording).
const { When } = require('@cucumber/cucumber');
const request = require('supertest');
const { instanceNamed } = require('../support/instances');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

When(
  'a GET {string} call on instance {string} is waiting for its MongoDB ping',
  async function (path, name) {
    const control = this.checks && this.checks[name];
    if (!control) throw new Error(`Instance "${name}" has no MongoDB check under the scenario's control`);
    const pingsBefore = control.pings;
    // Started now (a supertest Test only sends once then() is called), answered later.
    this.waitingCall = request(instanceNamed(this, name).url).get(path).timeout({ deadline: 10000 }).then((r) => r);
    const deadline = Date.now() + 3000;
    while (control.pings === pingsBefore && Date.now() < deadline) await sleep(5);
    if (control.pings === pingsBefore) throw new Error(`GET ${path} on instance "${name}" sent no MongoDB ping`);
    // The call has passed the draining and bus checks and now waits for the ping.
  }
);

When('the GET call that was waiting answers', async function () {
  this.response = await this.waitingCall;
});
