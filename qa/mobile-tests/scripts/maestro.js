#!/usr/bin/env node
/**
 * Runs the Maestro flows against the E2E backend: starts it (e2e/support/e2e-backend.js), mints a
 * session token for the E2E test user, runs `maestro test` and stops the backend afterwards.
 *
 * The flows read, through Maestro's MAESTRO_* environment variables (never on a command line):
 *   MAESTRO_E2E_SESSION_TOKEN  the token the flows pass to the app as `launchApp: arguments`
 *   MAESTRO_E2E_BACKEND_URL    the backend as the host sees it (maestro/scripts/*.js seed through it)
 *
 * Needs an E2E build of the app installed on the device and Metro started by `npm run metro:e2e`
 * (see README.md). Maestro needs Java 17+ (JAVA_HOME).
 *
 * Usage: node scripts/maestro.js [maestro test arguments]   (default: maestro/)
 *   e.g. node scripts/maestro.js maestro/02-search-by-tech.yaml
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { startE2EBackend, stopE2EBackend, mintSessionToken } = require('../e2e/support/e2e-backend');
const { HOST_API_URL } = require('../e2e/support/e2e-config');

const MOBILE_TESTS_DIR = path.join(__dirname, '..');

/** `maestro` from PATH, or the default install location (~/.maestro/bin). */
function maestroBinary() {
  if (process.env.MAESTRO_BIN) return process.env.MAESTRO_BIN;
  const installed = path.join(os.homedir(), '.maestro/bin/maestro');
  return fs.existsSync(installed) ? installed : 'maestro';
}

async function main() {
  const args = process.argv.slice(2);
  await startE2EBackend();
  console.log(`E2E backend on ${HOST_API_URL} (session token minted, not printed)`);

  const env = {
    ...process.env,
    MAESTRO_E2E_SESSION_TOKEN: mintSessionToken(),
    MAESTRO_E2E_BACKEND_URL: HOST_API_URL,
  };
  const child = spawn(maestroBinary(), ['test', ...(args.length ? args : ['maestro/'])], {
    cwd: MOBILE_TESTS_DIR,
    stdio: 'inherit',
    env,
  });
  const forward = (signal) => child.kill(signal);
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);

  const code = await new Promise((resolve) => {
    child.on('error', (err) => {
      console.error(`Could not run Maestro (${err.message}). Install it: https://maestro.mobile.dev`);
      resolve(1);
    });
    child.on('exit', (exitCode, signal) => resolve(signal ? 1 : exitCode));
  });
  await stopE2EBackend();
  return code;
}

main().then(
  (code) => process.exit(code),
  async (err) => {
    console.error(`E2E backend failed: ${err.message}`);
    await stopE2EBackend().catch(() => {});
    process.exit(1);
  }
);
