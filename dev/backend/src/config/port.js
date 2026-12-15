// The HTTP port, from PORT (default 3333). index.js checks it before the first MongoDB attempt,
// so a bad value fails at once with one line instead of after connecting (spec 10, rule 11).

const DEFAULT_PORT = 3333;

/**
 * @param {string | undefined} value - process.env.PORT
 * @returns {number} a TCP port from 1 to 65535; DEFAULT_PORT when unset or empty
 * @throws {Error} with a one-line message for anything else
 */
function parsePort(value) {
  if (value === undefined || value === '') return DEFAULT_PORT;
  const port = /^\d{1,5}$/.test(value) ? Number(value) : NaN;
  if (!(port >= 1 && port <= 65535)) {
    const shown = JSON.stringify(String(value).slice(0, 20));
    throw new Error(`Invalid PORT ${shown}: it must be a TCP port number from 1 to 65535.`);
  }
  return port;
}

module.exports = { parsePort, DEFAULT_PORT };
