// The cross-instance live push bus (multi-instance PR2): a MongoDB capped collection (`dev_events`)
// that every backend instance appends its live events to and reads with a tailable awaitData
// cursor. Works on a standalone mongod 4.4+ (no replica set, no change streams, nothing but
// MongoDB). Each instance still matches its own sockets (services/devEvents.js, isNearby + techs):
// the bus carries only what is needed for that and what sockets already receive.
//
// A bus document:
//   { _id: ObjectId, ts: Timestamp, kind: 'event' | 'marker', origin: <instance id>,
//     event: 'new-dev' | 'dev-updated' | 'dev-deleted',          (events only)
//     position: { latitude, longitude }, techs: [String],          (the match key, events only)
//     payload: '<JSON>' }                                         (exactly what sockets get, events only)
// No tokens, no request data, nothing beyond the pushed payload. `payload` is the JSON text
// Socket.io itself would send for the local push (JSON.stringify of the same value), so a remote
// socket receives byte-for-byte the same payload as a local one (ObjectId, Date and a stored
// non-ObjectId `_id` included).
//
// Resume point: `ts`, a BSON Timestamp the SERVER fills in. An empty Timestamp in one of a
// document's first two fields is replaced by mongod on insert (4.4: first two top-level fields,
// 5.0+: any top-level field; `_id` itself is never replaced, hence `ts` second). It comes from
// the one mongod's clock and counter, unique and increasing across every client, so instances
// never compare their own clocks or ObjectIds (whose order across hosts means nothing).
// - Start: an instance inserts a `marker` document and delivers only events with a larger `ts`,
//   so nothing published before it started is replayed. The marker also means the collection is
//   never empty (a tailable cursor on an empty capped collection dies at once).
// - Re-open after a dead cursor or an error: from the last delivered `ts` minus OVERLAP_SECONDS
//   (never below the start marker), skipping documents already delivered (by `_id`): two inserts
//   from different instances may commit in a slightly different order than their `ts`. A cursor
//   that ended without an error found the collection empty (dropped and created again): a new
//   marker keeps it non-empty, and the resume point stays.
// - Fell behind ("capped position lost": the collection wrapped past the reader): the events in
//   between are gone; it logs, inserts a new marker and continues from there (the latest point).
// Every re-open waits a bounded backoff (BACKOFF_MIN_MS doubling to BACKOFF_MAX_MS) and logs one
// warning line (error name and code only): it never crashes the process and never spins.
//
// Publishing: publish() is synchronous and never throws. Events go out in one FIFO per instance
// (batched with an ordered insertMany, one batch at a time), so they reach the bus in the order
// this instance announced them, and announce() is called inside the per-account write queue in
// database order: per-account order holds on every instance. A failed insert logs one warning
// line (no payload, no keys) and drops that batch: the write already happened and the local
// sockets got the push; remote clients catch up on their next search.
//
// Collection: created capped (CAPPED_SIZE_BYTES, CAPPED_MAX_DOCS) when missing. If a collection
// with that name exists but is not capped, the instance logs an error and runs without the bus
// (local pushes only) instead of crashing.
//
// Lifecycle: start() begins tailing once mongoose is connected (app.js starts it when the HTTP
// server listens: no socket can connect before). stop() closes the cursor, ends the loop and
// waits (bounded) for queued publishes; app.js calls it when the server closes.
const mongoose = require('mongoose');

const { ObjectId, Timestamp } = mongoose.mongo;

const DEFAULT_COLLECTION = 'dev_events';
const CAPPED_SIZE_BYTES = 16 * 1024 * 1024;
const CAPPED_MAX_DOCS = 50000;
const KIND = Object.freeze({ EVENT: 'event', MARKER: 'marker' });
const BACKOFF_MIN_MS = 100;
const BACKOFF_MAX_MS = 5000;
const OVERLAP_SECONDS = 1;
const MAX_BATCH = 100;
// Publishes waiting while MongoDB is slow or down; beyond this the oldest are dropped (logged).
const MAX_PENDING = 1000;
const STOP_FLUSH_TIMEOUT_MS = 2000;
const CAPPED_POSITION_LOST = 136;
const NAMESPACE_EXISTS = 48;
const CONNECTED = 1;

/** @returns {Timestamp} an empty Timestamp, filled in by mongod on insert */
function emptyTimestamp() {
  return new Timestamp({ t: 0, i: 0 });
}

/** @param {unknown} err @returns {string} the error's name and code, never its message */
function errorLabel(err) {
  if (!err || typeof err !== 'object') return 'unknown error';
  const name = typeof err.name === 'string' ? err.name : 'Error';
  return err.code === undefined ? name : `${name} ${err.codeName || err.code}`;
}

/**
 * @typedef {{
 *   origin: string,
 *   publish: (event: string, position: { latitude: number, longitude: number }, techs: string[], payloadJson: string) => Promise<void>,
 *   start: () => void,
 *   stop: () => Promise<void>,
 *   ready: () => Promise<void>,
 *   idle: () => Promise<void>,
 *   status: () => { state: string, tailing: boolean, cursorsOpened: number, pending: number },
 *   collection: () => import('mongodb').Collection | null,
 * }} DevEventBus
 */

/**
 * One instance's view of the bus.
 * @param {{
 *   onEvent: (doc: object) => (void | Promise<void>),
 *   collectionName?: string,
 *   connection?: import('mongoose').Connection,
 * }} options - `onEvent` gets every event document another instance published after this one
 *   started (awaited, one at a time, in bus order)
 * @returns {DevEventBus}
 */
function createDevEventBus({ onEvent, collectionName = DEFAULT_COLLECTION, connection = mongoose.connection }) {
  const origin = new ObjectId().toHexString();
  /** 'idle' | 'starting' | 'tailing' | 'disabled' | 'stopped' */
  let state = 'idle';
  let stopped = false;
  let disabled = false;
  /** @type {import('mongodb').Collection | null} */
  let coll = null;
  /** @type {import('mongodb').FindCursor | null} */
  let cursor = null;
  /** @type {Promise<void> | null} */
  let loop = null;
  /** @type {Promise<void> | null} */
  let stopping = null;
  let cursorsOpened = 0;
  /** @type {Set<() => void>} wake the backoff sleep and the waits for the connection (stop) */
  const wakers = new Set();
  /** @type {Promise<import('mongodb').Collection | null> | null} the ensureCollection in flight */
  let ensuring = null;

  let markReady;
  const readyPromise = new Promise((resolve) => { markReady = resolve; });

  /** @type {{ doc: object, done: () => void }[]} */
  const pending = [];
  /** @type {Promise<void> | null} */
  let flushing = null;

  // --- Connection and collection --------------------------------------------------------------

  /** @returns {Promise<boolean>} true once connected, false if stopped first */
  async function connected() {
    while (!stopped && connection.readyState !== CONNECTED) {
      await new Promise((resolve) => {
        const done = () => {
          connection.removeListener('connected', done);
          wakers.delete(done);
          resolve();
        };
        wakers.add(done);
        connection.once('connected', done);
      });
    }
    return !stopped;
  }

  /**
   * The bus collection, created capped if missing; null if stopped or if a non-capped
   * collection holds the name (then the bus is disabled for good, logged once). Concurrent calls
   * (the first publish and the tailer) share one check.
   * @returns {Promise<import('mongodb').Collection | null>}
   */
  function ensureCollection() {
    if (!ensuring) {
      ensuring = checkCollection().finally(() => { ensuring = null; });
    }
    return ensuring;
  }

  /** @returns {Promise<import('mongodb').Collection | null>} */
  async function checkCollection() {
    if (disabled || !(await connected())) return null;
    const { db } = connection;
    let [info] = await db.listCollections({ name: collectionName }).toArray();
    if (!info) {
      try {
        await db.createCollection(collectionName, { capped: true, size: CAPPED_SIZE_BYTES, max: CAPPED_MAX_DOCS });
      } catch (err) {
        // Another instance created it meanwhile: fine, checked below.
        if (err.code !== NAMESPACE_EXISTS) throw err;
      }
      [info] = await db.listCollections({ name: collectionName }).toArray();
    }
    if (!info || !info.options || !info.options.capped) {
      disabled = true;
      state = 'disabled';
      console.error(
        `Live event bus disabled: the MongoDB collection "${collectionName}" exists but is not capped. `
        + 'Live pushes reach only the sockets of the instance that made the write. Drop the '
        + 'collection (it only holds live events) or convert it with convertToCapped, then restart.'
      );
      markReady();
      return null;
    }
    if (!coll) coll = db.collection(collectionName);
    return coll;
  }

  // --- Publishing ------------------------------------------------------------------------------

  /**
   * Queues one event for the bus. Synchronous, never throws.
   * @param {string} event
   * @param {{ latitude: number, longitude: number }} position
   * @param {string[]} techs
   * @param {string} payloadJson - JSON.stringify of what the local sockets got
   * @returns {Promise<void>} settles (never rejects) once its batch was written or dropped
   */
  function publish(event, position, techs, payloadJson) {
    if (stopped || disabled) return Promise.resolve();
    const doc = {
      _id: new ObjectId(),
      ts: emptyTimestamp(), // second field: filled in by mongod (see the header)
      kind: KIND.EVENT,
      origin,
      event,
      position: { latitude: position.latitude, longitude: position.longitude },
      techs: [...techs],
      payload: payloadJson,
    };
    const settled = new Promise((done) => pending.push({ doc, done }));
    if (pending.length > MAX_PENDING) {
      const dropped = pending.splice(0, pending.length - MAX_PENDING);
      dropped.forEach(({ done }) => done());
      console.warn(`Live event bus: dropped ${dropped.length} unpublished event(s), MongoDB is not keeping up`);
    }
    if (!flushing) flushing = flush();
    return settled;
  }

  /** Writes the queue to the bus, one ordered batch at a time, until it is empty. */
  async function flush() {
    try {
      let target = null;
      let failure = null;
      try {
        target = await ensureCollection();
      } catch (err) {
        failure = err;
      }
      while (pending.length > 0) {
        const batch = pending.splice(0, MAX_BATCH);
        // No target and no failure: stopped before MongoDB connected, or disabled (logged once).
        if (target || failure) {
          try {
            if (failure) throw failure;
            await target.insertMany(batch.map(({ doc }) => doc), { ordered: true });
          } catch (err) {
            console.warn(
              `Live event bus: could not publish ${batch.length} event(s); other instances miss them `
              + `until their clients search again (${errorLabel(err)})`
            );
          }
        }
        batch.forEach(({ done }) => done());
      }
    } finally {
      // Reached synchronously after the last pending check: a publish after this starts a new flush.
      flushing = null;
    }
  }

  // --- Tailing ---------------------------------------------------------------------------------

  /** @param {number} ms @returns {Promise<void>} resolves early when stopped */
  function sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wakers.delete(done);
        resolve();
      }
      wakers.add(done);
    });
  }

  /**
   * Inserts a marker and returns its server-filled `ts`: "now" on the bus.
   * @param {import('mongodb').Collection} target
   * @returns {Promise<Timestamp>}
   */
  async function insertMarker(target) {
    const _id = new ObjectId();
    await target.insertOne({ _id, ts: emptyTimestamp(), kind: KIND.MARKER, origin });
    const marker = await target.findOne({ _id }, { projection: { ts: 1 } });
    if (!marker || !(marker.ts instanceof Timestamp) || marker.ts.isZero()) {
      throw new Error('the bus marker has no server timestamp');
    }
    return marker.ts;
  }

  /**
   * Checks that `doc` is an event document this instance can deliver.
   * @param {object} doc
   * @returns {boolean}
   */
  function wellFormed(doc) {
    return doc && doc.ts instanceof Timestamp && typeof doc.event === 'string'
      && typeof doc.payload === 'string';
  }

  async function tail() {
    /** @type {Timestamp | null} the start (or latest re-seed) marker: never deliver at or below it */
    let floor = null;
    /** @type {Timestamp | null} the last delivered event */
    let last = null;
    /** @type {Map<string, number>} _id -> ts seconds of recently delivered events (re-open overlap) */
    const delivered = new Map();
    let backoff = BACKOFF_MIN_MS;

    while (!stopped) {
      let openedAt = Date.now();
      try {
        const target = await ensureCollection();
        if (!target) break; // stopped, or disabled (logged)
        if (!floor) {
          floor = await insertMarker(target);
          last = null;
          delivered.clear();
          state = 'tailing';
          markReady();
        }
        if (stopped) break;
        let from = floor;
        if (last) {
          const overlap = new Timestamp({ t: Math.max(last.t - OVERLAP_SECONDS, 0), i: 0 });
          if (overlap.greaterThan(from)) from = overlap;
        }
        openedAt = Date.now();
        cursor = target.find(
          { ts: { $gt: from }, kind: KIND.EVENT, origin: { $ne: origin } },
          { tailable: true, awaitData: true }
        );
        cursorsOpened += 1;
        for await (const doc of cursor) {
          if (stopped) break;
          if (!wellFormed(doc)) {
            console.warn('Live event bus: skipped a malformed event document');
            continue;
          }
          const id = String(doc._id);
          if (delivered.has(id)) continue;
          if (!last || doc.ts.greaterThan(last)) last = doc.ts;
          delivered.set(id, doc.ts.t);
          for (const [oldId, t] of delivered) {
            if (t >= last.t - OVERLAP_SECONDS - 1) break;
            delivered.delete(oldId);
          }
          backoff = BACKOFF_MIN_MS;
          try {
            await onEvent(doc);
          } catch (err) {
            console.warn(`Live event bus: could not deliver an event (${errorLabel(err)})`);
          }
        }
        if (stopped) break;
        // A tailable cursor ends without an error when it found the collection empty (dropped
        // and created again meanwhile): a marker keeps it non-empty. The resume point stays, so
        // events published since the last one delivered still arrive.
        console.warn('Live event bus: the tailing cursor ended, re-opening');
        await insertMarker(target);
      } catch (err) {
        if (stopped) break;
        if (err && err.code === CAPPED_POSITION_LOST) {
          // Fell behind: what was between is gone. Continue from the latest point.
          floor = null;
          console.warn(
            'Live event bus: this instance fell behind and missed events (capped position lost); '
            + 'its clients catch up on their next search. Continuing from the latest event.'
          );
        } else {
          console.warn(`Live event bus: tailing failed, re-opening (${errorLabel(err)})`);
        }
      } finally {
        const open = cursor;
        cursor = null;
        if (open && !open.closed) await open.close().catch(() => {});
      }
      if (stopped) break;
      if (Date.now() - openedAt >= BACKOFF_MAX_MS) backoff = BACKOFF_MIN_MS;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
    if (state !== 'disabled') state = 'stopped';
    markReady();
  }

  // --- Lifecycle -------------------------------------------------------------------------------

  /** Starts tailing (once). */
  function start() {
    if (loop || stopped) return;
    state = 'starting';
    loop = tail().catch((err) => {
      // tail() handles its own errors; this is a last resort so nothing can crash the process.
      console.error(`Live event bus: tailing stopped (${errorLabel(err)})`);
    });
  }

  /**
   * Stops tailing and waits (at most STOP_FLUSH_TIMEOUT_MS) for queued publishes. Idempotent.
   * @returns {Promise<void>}
   */
  function stop() {
    if (stopping) return stopping;
    stopped = true;
    if (state !== 'disabled') state = 'stopped';
    [...wakers].forEach((done) => done());
    const open = cursor;
    stopping = (async () => {
      if (open) await open.close().catch(() => {});
      if (loop) await loop;
      if (flushing) {
        let timer;
        await Promise.race([
          flushing,
          new Promise((resolve) => { timer = setTimeout(resolve, STOP_FLUSH_TIMEOUT_MS); }),
        ]);
        clearTimeout(timer);
      }
      pending.splice(0).forEach(({ done }) => done());
      markReady();
    })();
    return stopping;
  }

  return {
    origin,
    publish,
    start,
    stop,
    /** @returns {Promise<void>} once tailing has its start point (or the bus is disabled/stopped) */
    ready: () => readyPromise,
    /** @returns {Promise<void>} once every queued publish settled */
    async idle() {
      while (flushing) await flushing;
    },
    /** @returns {{ state: string, tailing: boolean, cursorsOpened: number, pending: number }} */
    status: () => ({ state, tailing: cursor !== null, cursorsOpened, pending: pending.length }),
    /** @returns {import('mongodb').Collection | null} the bus collection once known (for tests) */
    collection: () => coll,
  };
}

module.exports = {
  createDevEventBus,
  DEFAULT_COLLECTION,
  CAPPED_SIZE_BYTES,
  CAPPED_MAX_DOCS,
  KIND,
  BACKOFF_MIN_MS,
  BACKOFF_MAX_MS,
};
