// Multi-instance PR3: context.close() stops the account-lease renew timers and releases the held
// leases, so nothing of the lease keeps a process alive (Cucumber's forceExit must not be what
// ends a run). The check runs in a child process (fixtures/leaseCloseProbe.js) with its own
// mongod: inside Jest's sandbox the MongoDB driver refuses to connect. The child does not call
// process.exit, so it only exits if no handle is left.
const path = require('path');
const { execFile } = require('child_process');

jest.setTimeout(60000);

const PROBE = path.join(__dirname, 'fixtures', 'leaseCloseProbe.js');
const CLOSE_BOUND_MS = 2000;

/** @returns {Promise<{ exited: boolean, code: number | null, result: object | null }>} */
function probe() {
  return new Promise((resolve) => {
    execFile(process.execPath, [PROBE], { timeout: 45000, killSignal: 'SIGKILL' }, (err, stdout) => {
      const line = String(stdout).trim().split('\n').pop();
      let result = null;
      try { result = JSON.parse(line); } catch { result = null; }
      resolve({ exited: !(err && err.killed), code: err ? err.code : 0, result });
    });
  });
}

describe('server context close() and the account leases (PR3)', () => {
  it('releases the held lease, leaves no timer behind and lets the process exit on its own', async () => {
    const { exited, code, result } = await probe();
    expect(result).not.toBeNull();
    expect(result.error).toBeUndefined();
    expect(result.leasesLeft).toBe(0);
    expect(result.timersLeft).toBe(0);
    expect(result.closeMs).toBeLessThanOrEqual(CLOSE_BOUND_MS);
    expect(exited).toBe(true);
    expect(code).toBe(0);
  });
});
