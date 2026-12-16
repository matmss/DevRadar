// GET /healthz (liveness) and GET /readyz (readiness) for load balancers and orchestrators
// (multi-instance PR5, spec dev/docs/08-health-endpoint-spec.md). Public: no token, no rate
// limiter (the MongoDB-backed limiters fail closed with 500 when MongoDB is down, and would add a
// MongoDB round trip to every probe). HEAD gets the same status with no body (Express answers HEAD
// with the GET route).
//
// The bodies are fixed: no version, uptime, host name, instance id, collection name, count, error
// text or stack. A 503 is the same for every cause; the cause is logged (services/health.js) when
// readiness changes, never per probe.

const OK_BODY = Object.freeze({ status: 'ok' });
const NOT_READY_BODY = Object.freeze({ error: 'service is not ready', code: 'not_ready', details: Object.freeze([]) });

/**
 * Writes the JSON answer with res.end, not res.json/res.send: those add Express's weak ETag and
 * answer 304 to a matching (or "*") If-None-Match, which a `no-store` probe answer must never be.
 * The app-wide ETag setting is left alone. On HEAD, Node sends the headers only.
 * @param {import('express').Response} res
 * @param {number} status
 * @param {object} body
 */
function send(res, status, body) {
  const json = JSON.stringify(body);
  res.status(status);
  res.set({
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(json)),
  });
  res.end(json);
}

/**
 * @param {import('../services/health').Health} health - the instance's (serverContext.js)
 * @returns {{ live: import('express').RequestHandler, ready: import('express').RequestHandler }}
 */
function createHealthController(health) {
  return {
    /** 200 whenever the event loop answers: never MongoDB, the bus or draining. */
    live(req, res) {
      send(res, 200, OK_BODY);
    },

    /** 200 when this instance should get traffic, else 503 not_ready. Never 500, never hangs. */
    async ready(req, res) {
      let ready = false;
      try {
        ({ ready } = await health.readiness());
      } catch {
        // readiness() does not throw; if it ever did, this instance is not ready (never 500).
        ready = false;
      }
      if (ready) send(res, 200, OK_BODY);
      else send(res, 503, NOT_READY_BODY);
    },
  };
}

module.exports = { createHealthController, OK_BODY, NOT_READY_BODY };
