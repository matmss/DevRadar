// The real backend as a separate process (`node dev/backend/src/index.js`), for the startup
// scenarios (startup-retry.feature, spec dev/docs/10-startup-mongo-retry-spec.md): what index.js
// does before and after the first MongoDB connection cannot be seen through createServer(), which
// the in-process harness uses.
//
// The process listens on 127.0.0.1 only (fixtures/startup/loopback-preload.js, BUG-013), gets a
// minimal environment (no inherited variables but PATH) and runs in an empty temporary directory,
// so no dev/backend/.env is read. Every process and temporary directory is registered on the
// scenario's world and removed by stopBackendProcesses() (an After hook), whatever happened.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const BACKEND_DIR = path.resolve(__dirname, '../../../../dev/backend');
const INDEX = path.join(BACKEND_DIR, 'src/index.js');
const PRELOAD = path.resolve(__dirname, '../fixtures/startup/loopback-preload.js');
const PROBE = path.resolve(__dirname, '../fixtures/startup/retry-probe.js');
const LOOPBACK = '127.0.0.1';

/** @returns {Promise<number>} a TCP port free on 127.0.0.1 right now */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, LOOPBACK, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * @param {number} port
 * @returns {Promise<'refused' | 'open' | string>} what a TCP connection to 127.0.0.1:<port> gets
 */
function tcpProbe(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: LOOPBACK, port });
    socket.setTimeout(2000);
    socket.once('connect', () => { socket.destroy(); resolve('open'); });
    socket.once('timeout', () => { socket.destroy(); resolve('timeout'); });
    socket.once('error', (err) => { socket.destroy(); resolve(err.code === 'ECONNREFUSED' ? 'refused' : err.code); });
  });
}

/**
 * Starts the backend.
 * @param {object} world - the scenario's world; the process is added to world.backendProcesses
 * @param {{ mongoUri: string, jwtSecret: string }} options
 * @returns {Promise<object>} the handle: { child, port, lines, exit, text(), waitForLine(), exited() }
 */
async function startBackendProcess(world, { mongoUri, jwtSecret }) {
  const port = await freePort();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'devradar-startup-'));
  world.backendTempDirs.push(cwd);
  const child = spawn(process.execPath, ['-r', PRELOAD, INDEX], {
    cwd,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      MONGO_URI: mongoUri,
      JWT_SECRET: jwtSecret,
      DOTENV_CONFIG_QUIET: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const handle = {
    child,
    port,
    startedAt: Date.now(),
    lines: [], // { stream: 'stdout' | 'stderr', text, at (ms since start) }
    exit: null, // { code, signal, at } once ended
    waiters: new Set(),
  };
  const collect = (stream) => {
    let rest = '';
    child[stream].setEncoding('utf8');
    child[stream].on('data', (chunk) => {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop();
      for (const text of parts) handle.lines.push({ stream, text, at: Date.now() - handle.startedAt });
      for (const check of handle.waiters) check();
    });
    child[stream].on('end', () => {
      if (rest !== '') handle.lines.push({ stream, text: rest, at: Date.now() - handle.startedAt });
      rest = '';
    });
  };
  collect('stdout');
  collect('stderr');
  handle.closed = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      handle.exit = { code, signal, at: Date.now() - handle.startedAt };
      for (const check of handle.waiters) check();
      resolve(handle.exit);
    });
  });
  handle.text = () => handle.lines.map((line) => line.text).join('\n');
  handle.matching = (pattern) => handle.lines.filter((line) => pattern.test(line.text));
  /**
   * Resolves once `count` lines match `pattern`; rejects after `timeoutMs` or if the process
   * ends first. The rejection quotes the output (it carries no secret: AC-6).
   */
  handle.waitForLines = (pattern, count, timeoutMs) => new Promise((resolve, reject) => {
    let timer;
    const check = () => {
      const found = handle.matching(pattern);
      if (found.length >= count) {
        clearTimeout(timer);
        handle.waiters.delete(check);
        resolve(found);
      } else if (handle.exit) {
        clearTimeout(timer);
        handle.waiters.delete(check);
        reject(new Error(`The backend ended (${JSON.stringify(handle.exit)}) before logging ${count} line(s) matching ${pattern}. Output:\n${handle.text()}`));
      }
    };
    timer = setTimeout(() => {
      handle.waiters.delete(check);
      reject(new Error(`No ${count} line(s) matching ${pattern} within ${timeoutMs} ms. Output:\n${handle.text()}`));
    }, timeoutMs);
    handle.waiters.add(check);
    check();
  });
  world.backendProcesses.push(handle);
  return handle;
}

/**
 * Runs fixtures/startup/retry-probe.js to the end.
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string }>}
 */
function runRetryProbe(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [PROBE, ...args],
      { cwd: os.tmpdir(), env: { PATH: process.env.PATH }, timeout: timeoutMs, encoding: 'utf8', killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
        resolve({ code, signal: err ? err.signal || null : null, stdout, stderr });
      }
    );
  });
}

/**
 * Kills every backend process the scenario started, waits for them to end (bounded) and removes
 * their temporary directories.
 * @param {object} world
 * @returns {Promise<void>}
 */
async function stopBackendProcesses(world) {
  const running = world.backendProcesses.filter((handle) => !handle.exit);
  for (const handle of running) handle.child.kill('SIGKILL');
  await Promise.all(running.map((handle) => Promise.race([
    handle.closed,
    new Promise((resolve) => { setTimeout(resolve, 5000).unref(); }),
  ])));
  for (const dir of world.backendTempDirs) fs.rmSync(dir, { recursive: true, force: true });
  world.backendProcesses = [];
  world.backendTempDirs = [];
}

module.exports = {
  LOOPBACK,
  freePort,
  tcpProbe,
  startBackendProcess,
  runRetryProbe,
  stopBackendProcesses,
};
