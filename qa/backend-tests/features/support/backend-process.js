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
// Writes a marker file once the backend's SIGTERM handler is registered (handle.signalHandlersInstalled).
const SIGNAL_MARKER_PRELOAD = path.resolve(__dirname, '../fixtures/startup/signal-marker-preload.js');
const DNS_PRELOAD = path.resolve(__dirname, '../fixtures/startup/dns-preload.js');
const LOOPBACK = '127.0.0.1';

// Ports are chosen here and bound seconds later (a MongoDB started late, a backend that listens
// only once connected). Ports the OS hands out for listen(0) and outgoing connections come from
// the ephemeral range (49152-65535 on macOS, 32768-60999 on Linux), so another process could take
// one in between. Picking from below both ranges makes that unlikely.
// MongoDB's usual ports (27017-27019, and around them) are skipped: a scenario whose MongoDB "is
// not running yet" must never find a developer's own mongod there.
const PORT_RANGE = { from: 20000, to: 30000 };
const SKIPPED_PORTS = { from: 27000, to: 28999 };

/** @param {number} port @returns {Promise<boolean>} whether 127.0.0.1:<port> can be bound now */
function canBind(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, LOOPBACK, () => probe.close(() => resolve(true)));
  });
}

/**
 * A TCP port free on 127.0.0.1 right now, outside the ephemeral range and MongoDB's ports. Binding
 * 127.0.0.1 alone is not enough: on macOS it succeeds next to a wildcard (0.0.0.0 / [::]) listener
 * on the same port, e.g. Docker or a mongod with --bind_ip_all, which would then answer
 * 127.0.0.1. So a connection to 127.0.0.1:<port> must also be refused.
 * @returns {Promise<number>}
 */
async function freePort() {
  for (let tries = 0; tries < 50; tries += 1) {
    const port = PORT_RANGE.from + Math.floor(Math.random() * (PORT_RANGE.to - PORT_RANGE.from));
    if (port >= SKIPPED_PORTS.from && port <= SKIPPED_PORTS.to) continue;
    if (await canBind(port) && await tcpProbe(port) === 'refused') return port;
  }
  throw new Error(`No free port in ${PORT_RANGE.from}-${PORT_RANGE.to} after 50 tries`);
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
 * @param {{ mongoUri: string, jwtSecret: string, port?: number | string, env?: object, preloads?: string[] }} options
 *   `port`: the PORT value (default: a free port); `env`: more variables; `preloads`: more `-r` files
 * @returns {Promise<object>} the handle: { child, port, lines, exit, text(), waitForLines(), closed }
 */
async function startBackendProcess(world, { mongoUri, jwtSecret, port, env = {}, preloads = [] }) {
  const chosenPort = port === undefined ? await freePort() : port;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'devradar-startup-'));
  world.backendTempDirs.push(cwd);
  const signalMarker = path.join(cwd, 'signal-handlers-installed');
  const child = spawn(process.execPath, ['-r', PRELOAD, '-r', SIGNAL_MARKER_PRELOAD, ...preloads.flatMap((file) => ['-r', file]), INDEX], {
    cwd,
    env: {
      PATH: process.env.PATH,
      PORT: String(chosenPort),
      MONGO_URI: mongoUri,
      JWT_SECRET: jwtSecret,
      DOTENV_CONFIG_QUIET: 'true',
      DEVRADAR_TEST_SIGNAL_MARKER: signalMarker,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const handle = {
    child,
    port: chosenPort,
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
  // True once the backend registered its SIGTERM handler (signal-marker-preload.js).
  handle.signalHandlersInstalled = () => fs.existsSync(signalMarker);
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
  DNS_PRELOAD,
  freePort,
  tcpProbe,
  startBackendProcess,
  runRetryProbe,
  stopBackendProcesses,
};
