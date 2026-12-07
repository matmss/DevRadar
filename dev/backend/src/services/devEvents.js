// Live dev events (Socket.io, websocket.js), pushed to the subscribers whose position and techs
// match a dev (findConnections: the same isNearby + techs rule as GET /search).
//
// The announcer is per server instance (serverContext.js). Since multi-instance PR2 a push is
// shared by every instance: announce() first delivers to the sockets connected to this instance,
// exactly as before (same payload, same moment, so a single instance behaves and performs as it
// always did), then publishes the event to the cross-instance bus (services/devEventBus.js, a
// MongoDB capped collection). Every other instance receives it from the bus (receive()) and
// matches it against its own sockets with the same rule. The bus carries the event name, the
// match key (position and techs) and the payload as the JSON text Socket.io sends, so a remote
// socket receives exactly what a local one does.
//
// Ordering: announce() is called inside the per-account write lock, in database order, and the
// bus keeps one FIFO per instance, so one account's events reach every instance in the order its
// writes happened on the instance that made them. Across instances (multi-instance PR3) the lock is
// an account lease (utils/accountLeases.js) that is released only once the bus publishes made
// under it settled (`onPublish` hands each one to the context's publish tracker,
// utils/publishTracker.js), so the next write of the account, on any instance, publishes after.
// And the next holder's OWN sockets: the previous holder's event reaches them through this
// instance's bus tailer, which may lag, so a write whose account still has such an event in flight
// gets a fence (`deliveryFence`, from the lease's watermark) and its local pushes wait for it
// (QA-MI3-1). Without a fence (the usual case) the local push happens at once, as in PR2. If the
// fence gives up (bounded), the account is marked superseded and receive() drops the older events
// that arrive late for this instance's sockets (QA-MI3-8).
//
// A failed bus write is logged (one line, no payload) and never fails the request: the database
// write is done and the local sockets got the push; remote clients catch up on their next search.

const EVENT = Object.freeze({
  NEW_DEV: 'new-dev',
  DEV_UPDATED: 'dev-updated',
  DEV_DELETED: 'dev-deleted',
});
const EVENT_NAMES = new Set(Object.values(EVENT));

/**
 * The position and techs a stored dev is matched by, or null if it has none usable (a malformed
 * legacy record cannot match any subscriber).
 * @param {{ location?: { coordinates?: unknown }, techs?: unknown } | null} dev
 * @returns {{ position: { latitude: number, longitude: number }, techs: string[] } | null}
 */
function matchKeyOf(dev) {
  const coordinates = dev && dev.location && dev.location.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2 || !Array.isArray(dev.techs)) return null;
  const [longitude, latitude] = coordinates;
  return { position: { latitude, longitude }, techs: [...dev.techs] };
}

/**
 * The event of a bus document from another instance, if it is one this instance can match and
 * push; null otherwise (a hand-written or foreign document).
 * @param {object} doc
 * @returns {{ event: string, position: { latitude: number, longitude: number }, techs: string[],
 *   payload: unknown } | null}
 */
function busEventOf(doc) {
  if (!doc || !EVENT_NAMES.has(doc.event) || typeof doc.payload !== 'string') return null;
  const { position, techs } = doc;
  if (!position || !Number.isFinite(position.latitude) || !Number.isFinite(position.longitude)) return null;
  if (!Array.isArray(techs) || !techs.every((tech) => typeof tech === 'string')) return null;
  let payload;
  try {
    payload = JSON.parse(doc.payload);
  } catch {
    return null;
  }
  return { event: doc.event, position: { latitude: position.latitude, longitude: position.longitude }, techs, payload };
}

/**
 * @typedef {{
 *   announce: (event: string, position: { latitude: number, longitude: number }, techs: string[], payload: object) => void,
 *   announceStored: (event: string, dev: object, payload?: object) => void,
 *   receive: (doc: object) => boolean,
 * }} DevEvents
 */

/**
 * @param {Pick<import('../websocket').Realtime, 'findConnections' | 'sendMessage'>} realtime - the
 *   server instance's hub
 * @param {Pick<import('./devEventBus').DevEventBus, 'publish'> | null} [bus] - the instance's view
 *   of the cross-instance bus; none: local pushes only
 * @param {{ onPublish?: ((published: Promise<unknown>) => void) | null,
 *   deliveryFence?: (() => Promise<void> | null) | null }} [options] - `onPublish` gets the
 *   promise of every bus publish (settles once written or dropped); `deliveryFence` returns what
 *   this instance's local pushes of the running write must wait for, or null (serverContext.js:
 *   both from the publish tracker the account lock uses); `superseded(githubId, doc)` tells
 *   whether an event from the bus is older than a local push already made for that account
 *   (utils/accountLeases.js isSuperseded, QA-MI3-8)
 * @returns {DevEvents}
 */
function createDevEvents(realtime, bus = null, { onPublish = null, deliveryFence = null, superseded = null } = {}) {
  /**
   * Pushes to this instance's sockets that match.
   * @param {string} event
   * @param {{ latitude: number, longitude: number }} position
   * @param {string[]} techs
   * @param {unknown} payload
   */
  function deliver(event, position, techs, payload) {
    realtime.sendMessage(realtime.findConnections(position, techs), event, payload);
  }

  /**
   * Pushes `event` to the connected sockets, on this instance and (through the bus) on every
   * other one, whose subscription (position and techs) matches a dev at `latitude`/`longitude`
   * with `techs`. Synchronous and never throws because of the bus.
   * @param {string} event
   * @param {{ latitude: number, longitude: number }} position
   * @param {string[]} techs
   * @param {object} payload
   */
  function announce(event, position, techs, payload) {
    const fence = deliveryFence ? deliveryFence() : null;
    if (fence) {
      // Bounded by the lease (accountLeases.js watermarkWaitMs). Pushed in announce order: promise
      // reactions on one fence run in registration order.
      fence.then(() => deliver(event, position, techs, payload)).catch((err) => {
        console.warn(`Live events: could not push a deferred ${event} event (${err && err.name})`);
      });
    } else {
      deliver(event, position, techs, payload);
    }
    if (!bus) return;
    // A malformed legacy position matches no socket here, nor anywhere else.
    if (!Number.isFinite(position.latitude) || !Number.isFinite(position.longitude)) return;
    let json;
    try {
      // What Socket.io sends for `payload` (it JSON-encodes packets without binary data; a
      // document's toJSON turns ObjectIds into hex and Dates into ISO strings).
      json = JSON.stringify(payload);
    } catch (err) {
      console.warn(`Live event bus: could not encode a ${event} event (${err.name})`);
      return;
    }
    if (typeof json !== 'string') return;
    const published = bus.publish(event, position, techs, json);
    if (onPublish) onPublish(published);
  }

  /**
   * Announces a stored dev as `event` at its own position and techs (if it has usable ones).
   * @param {string} event
   * @param {object} dev - a Dev document
   * @param {object} [payload] - default: the dev
   */
  function announceStored(event, dev, payload = dev) {
    const key = matchKeyOf(dev);
    if (key) announce(event, key.position, key.techs, payload);
  }

  /**
   * An event another instance published (a bus document): pushed to this instance's matching
   * sockets with the payload that instance's own sockets got. Never published again.
   * @param {object} doc
   * @returns {boolean} false for a document this instance cannot push (the bus counts and logs
   *   those, rate limited)
   */
  function receive(doc) {
    const received = busEventOf(doc);
    if (!received) return false;
    // Older than what this instance already pushed for the account (its next write ran here while
    // the tailer lagged): pushing it now would show a stale or deleted dev. Handled, not pushed.
    const { payload } = received;
    if (superseded && payload && typeof payload === 'object' && superseded(payload.github_id, doc)) return true;
    deliver(received.event, received.position, received.techs, received.payload);
    return true;
  }

  return { announce, announceStored, receive };
}

module.exports = { EVENT, createDevEvents };
