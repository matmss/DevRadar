// QA review of multi-instance PR2 (QA-MI2-5): how long the push bus's stop() (context.close())
// takes. dev/docs/00-architecture.md "Closing": close() "closes the cursor, ends the loop and
// waits up to 2 s for queued publishes"; devEventBus.js stop(): "waits (at most
// STOP_FLUSH_TIMEOUT_MS) for queued publishes". The 2 s bound only covers the publish queue:
// stop() first awaits cursor.close() and the tail loop, which with MongoDB unreachable wait for
// the driver's server selection (30 s by default). The harness After hook (hooks.js) and the web
// harness stopBackend await it, so a MongoDB outage turns every close into a ~30 s hang.
//
// The measurement runs in a child process (fixtures/busStopProbe.js) with its own mongod and
// mongoose connection: inside Jest's sandbox the MongoDB driver refuses to connect.
const path = require('path');
const { execFile } = require('child_process');

jest.setTimeout(150000);

const STOP_BOUND_MS = 2000;
const SLACK_MS = 1000;
const PROBE = path.join(__dirname, 'fixtures', 'busStopProbe.js');

/** @param {'up' | 'down'} mode @returns {Promise<{ mode: string, stopMs?: number, error?: string }>} */
function probe(mode) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [PROBE, mode], { timeout: 140000 }, (err, stdout) => {
      const line = String(stdout).trim().split('\n').pop();
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(err || new Error(`no result from the probe: ${stdout}`));
      }
    });
  });
}

describe('push bus stop() (QA-MI2-5)', () => {
  it('control: with MongoDB up, stop() settles within the documented 2 s', async () => {
    const result = await probe('up');
    expect(result.error).toBeUndefined();
    expect(result.stopMs).toBeLessThanOrEqual(STOP_BOUND_MS + SLACK_MS);
  });

  it('with MongoDB unreachable, stop() still settles within the documented 2 s (plus 1 s slack)', async () => {
    const result = await probe('down');
    expect(result.error).toBeUndefined();
    expect(result.stopMs).toBeLessThanOrEqual(STOP_BOUND_MS + SLACK_MS);
  });
});
