// Origins allowed to call the API from a browser (BUG-006). Comma-separated in CORS_ORIGINS.
// Defaults cover local dev: the web dev server (Vite listens on and prints http://127.0.0.1:3000;
// http://localhost:3000 kept for older checkouts and bookmarks) and Expo web (8081).
//
// The native mobile app's HTTP requests (fetch/XHR) send no Origin. Its WebSocket does
// (QA-MI2-1): React Native's native WebSocket sends the origin of the URL it dials, i.e. the
// backend's own (Android WebSocketModule getDefaultOrigin, iOS SocketRocket). Since the app is
// WebSocket-only (multi-instance PR2) that handshake meets the Socket.io check, so the Socket.io
// check also accepts the backend's own origin (isOwnOrigin): an Origin whose host and port equal
// the request's Host header (or, with TRUST_PROXY set, its first X-Forwarded-Host). The backend
// serves no web pages, so no browser page can have that origin, and a page cannot set Host or
// X-Forwarded-Host on a WebSocket. The scheme is ignored (it only picks the default port): a
// proxy may end TLS, and an http and an https page on the API's host are equally impossible.
// Express's CORS (browser HTTP requests) is unchanged: the app's HTTP requests send no Origin.
const { trustProxySetting } = require('./proxy');

const DEFAULT_CORS_ORIGINS = 'http://localhost:3000,http://127.0.0.1:3000,http://localhost:8081';

/** @returns {string[]} */
function allowedOrigins() {
  return (process.env.CORS_ORIGINS || DEFAULT_CORS_ORIGINS)
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');
}

/**
 * Requests without an Origin header (the native mobile app's HTTP requests, curl,
 * server-to-server) are not subject to CORS and stay allowed; browser requests must come from an
 * allowed origin.
 * @param {string | undefined} origin
 * @returns {boolean}
 */
function isOriginAllowed(origin) {
  return !origin || allowedOrigins().includes(origin);
}

const HOST_PATTERN = /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/;

/**
 * @param {string} host - a Host / X-Forwarded-Host value, `name[:port]`
 * @param {string} protocol - the Origin's scheme (`http:`/`https:`), for the default port
 * @returns {{ hostname: string, port: string } | null}
 */
function parseHost(host, protocol) {
  const value = typeof host === 'string' ? host.trim() : '';
  if (!HOST_PATTERN.test(value)) return null;
  try {
    const url = new URL(`${protocol}//${value}`);
    return { hostname: url.hostname, port: url.port || defaultPort(protocol) };
  } catch {
    return null;
  }
}

/** @param {string} protocol @returns {string} */
function defaultPort(protocol) {
  return protocol === 'https:' ? '443' : '80';
}

/**
 * Whether the request's Origin is the backend's own origin: the same host and port as the Host
 * header the client sent (or, behind a trusted proxy, the first X-Forwarded-Host). See the top
 * of this file.
 * @param {import('http').IncomingMessage} req
 * @returns {boolean}
 */
function isOwnOrigin(req) {
  const { origin, host } = req.headers;
  if (typeof origin !== 'string' || origin === '') return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false; // e.g. "null"
  }
  // Only a bare scheme://host[:port]: no credentials, path, query or fragment.
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash || /[/?#]$/.test(origin)) {
    return false;
  }
  const own = { hostname: url.hostname, port: url.port || defaultPort(url.protocol) };
  const candidates = [host];
  const forwarded = req.headers['x-forwarded-host'];
  if (typeof forwarded === 'string' && trustProxySetting() !== false) candidates.push(forwarded.split(',')[0]);
  return candidates.some((candidate) => {
    const parsed = parseHost(candidate, url.protocol);
    return parsed !== null && parsed.hostname === own.hostname && parsed.port === own.port;
  });
}

/** Options for the `cors` Express middleware. */
const corsOptions = {
  origin(origin, callback) {
    callback(null, isOriginAllowed(origin));
  },
};

/**
 * Socket.io options. `cors` only covers the HTTP long-polling transport; `allowRequest` runs for
 * every new Socket.io connection (polling and WebSocket-only; engine.io skips it for the upgrade
 * of an existing polling session) and refuses disallowed browser origins. It also accepts the
 * backend's own origin, which the native app's WebSocket sends (isOwnOrigin).
 */
const socketCorsOptions = {
  cors: corsOptions,
  allowRequest(req, callback) {
    callback(null, isOriginAllowed(req.headers.origin) || isOwnOrigin(req));
  },
};

module.exports = { allowedOrigins, isOriginAllowed, isOwnOrigin, corsOptions, socketCorsOptions };
