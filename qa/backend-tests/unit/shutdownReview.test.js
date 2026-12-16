// QA review of multi-instance PR6 (graceful shutdown, dev/docs/09-graceful-shutdown-spec.md):
// config/shutdown.js and shutdown.js at the edges of the accepted values.
//
// QA-S-2. Each SHUTDOWN_* value is accepted up to 2147483647 ms (setTimeout's maximum), but the
// ceiling is then raised to the SUM of the bounds, which can exceed that maximum. Node runs a
// setTimeout longer than 2^31 - 1 ms after 1 ms (TimeoutOverflowWarning), so the ceiling fires at
// once: the first SIGTERM exits with code 1 a millisecond later, with no drain delay, no request
// wait and nothing released ("Shutdown: not done after 2147496647 ms (SHUTDOWN_TIMEOUT_MS)").
const http = require('http');
const { shutdownTimings, MAX_TIMER_MS } = require('../../../dev/backend/src/config/shutdown');
const { createShutdown } = require('../../../dev/backend/src/shutdown');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('QA-S-2: the raised ceiling stays a usable timer', () => {
  test.each([
    ['SHUTDOWN_REQUEST_WAIT_MS', '2147483647'],
    ['SHUTDOWN_DRAIN_DELAY_MS', '2147483647'],
    ['SHUTDOWN_DRAIN_DELAY_MS', '2147480000'],
  ])('%s=%s never yields a ceiling above setTimeout\'s maximum', (variable, value) => {
    const { timings } = shutdownTimings({ [variable]: value });
    expect(timings.timeoutMs).toBeLessThanOrEqual(MAX_TIMER_MS);
  });

  test('a SIGTERM with the largest accepted request wait does not exit at once', async () => {
    const { timings, warnings } = shutdownTimings({ SHUTDOWN_REQUEST_WAIT_MS: '2147483647', SHUTDOWN_DRAIN_DELAY_MS: '1000' });
    expect(warnings).toHaveLength(1); // only "raised to the sum"
    const server = http.createServer((req, res) => res.end());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const exits = [];
    const lines = [];
    const context = {
      realtime: { ownsRequest: () => false, close: async () => {} },
      writesByAccount: { size: () => 0 },
      beginShutdown() {},
      bus: { idle: async () => {} },
      accountLeases: { idle: async () => {} },
      close: async () => {},
    };
    const shutdown = createShutdown({
      server,
      context,
      mongoose: { connection: { close: async () => {} } },
      exit: (code) => exits.push(code),
      log: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
      timings,
    });
    const warn = jest.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      shutdown.begin('SIGTERM');
      await sleep(300);
      // Still in its 1 s drain delay: nothing may have exited yet.
      expect({ exits, lines, step: shutdown.status().step }).toEqual({
        exits: [],
        lines: ['Shutting down (SIGTERM)'],
        step: 'drain delay',
      });
    } finally {
      warn.mockRestore();
      if (exits.length === 0) shutdown.begin('SIGINT'); // second signal: ends every wait
      shutdown.dispose();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
