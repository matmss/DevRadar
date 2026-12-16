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
// the one mongod's clock and counter, unique and increasing within a mongod process, so instances
// never compare their own clocks or ObjectIds (whose order across hosts means nothing).
// - Every (re-)open first inserts a `marker` and reads its `ts` back: the server's "now". The
//   first marker is the start point: only events with a larger `ts` are delivered, so nothing
//   published before the instance started is replayed. Markers also keep the collection non-empty
//   (a tailable cursor on an empty capped collection dies at once, e.g. after a drop).
// - The cursor delivers in `$natural` (insertion) order. What a delivered document contributes to
//   the resume point is its `ts`, but never more than the server's "now" as estimated from the
//   last marker plus the monotonic time since (QA-MI2-3): a document written with a `ts` of its
//   own (a client may store any non-empty Timestamp) cannot move the resume point ahead.
// - Re-open after a dead cursor or an error: from the resume point minus OVERLAP_SECONDS (never
//   below the start marker), skipping documents already delivered (by `_id`, remembered for
//   DEDUPE_SECONDS and at most DEDUPE_MAX entries). mongod assigns `ts` before the insert takes its
//   place in the collection, so concurrent inserts sit out of `ts` order (QA measured up to 1 s
//   under 8 writers). Residual risk: an event whose insert commits more than OVERLAP_SECONDS after
//   it got its `ts`, while this instance re-opens in between, is missed.
// - A document dated more than AHEAD_SECONDS past that "now" is skipped, never delivered
//   (QA-MI2-7): mongod cannot have dated it so, so it was written with its own ts, or before
//   mongod restarted with its clock stepped back. Such documents sit before the start marker in
//   the collection but match `ts > marker`; without this, an instance started after the step back
//   would replay all of them, and a re-open would deliver them again once they left the dedupe
//   memory. Before skipping, the estimate is refreshed with a new marker (at most once per
//   CLOCK_REFRESH_MS), so a drifted estimate never hides a real event. Residual: when the new
//   clock catches up with such a document, it can be delivered once (within AHEAD_SECONDS of
//   "now", or in a re-open's overlap).
// - A marker older than the resume point means the server's clock went back (mongod restarted
//   with an earlier clock): the resume point restarts at that marker (logged).
// - The dedupe memory evicts its oldest entries beyond DEDUPE_MAX; a re-open then never starts at
//   or before the newest evicted mark (QA-MI2-8), so evicted documents are not delivered again
//   (and their re-delivery cannot evict the next ones, a cascade over the whole window).
// - Fell behind ("capped position lost": the collection wrapped past the reader): the events in
//   between are gone; it logs and continues from a new marker (the latest point).
// - Each document is handled on its own: one that cannot be read, delivered or keyed (QA-MI2-2) is
//   skipped and counted, never stopping the ones after it. Skipped documents are logged rate
//   limited: the first at once, then one line with the count at most every WARN_INTERVAL_MS.
// Every re-open waits a bounded backoff (BACKOFF_MIN_MS doubling to BACKOFF_MAX_MS) and logs one
// warning line (error name and code only): it never crashes the process and never spins.
//
// Publishing: publish() is synchronous and never throws. Events go out in one FIFO per instance
// (batched with an ordered insertMany, one batch at a time), so they reach the bus in the order
// this instance announced them, and announce() is called inside the per-account write lock in
// database order: per-account order holds on every instance. A failed insert logs one warning
// line (no payload, no keys) and drops that batch: the write already happened and the local
// sockets got the push; remote clients catch up on their next search. publish() settles with the
// bus document's `_id` once written (null if dropped): the account lease (utils/accountLeases.js,
// PR3) stores the last one as its watermark.
//
// Pushed marks (PR3): after an event document from another instance has been handled (pushed to
// this instance's sockets, or skipped), its key is remembered for DEDUPE_SECONDS (at most
// DEDUPE_MAX keys). whenPushed(id, ms) resolves once the document with that `_id` has been handled
// here: the next lease holder of an account waits on it before pushing its own events to its
// local sockets, so they never overtake the previous holder's.
//
// Collection: created capped (CAPPED_SIZE_BYTES, CAPPED_MAX_DOCS) when missing. An insert cannot
// stop MongoDB from creating a missing collection, so a drop just before a publish leaves an
// uncapped one (QA-MI2-4): an uncapped collection that holds nothing but bus documents (or
// nothing) is the bus's own, and is created capped again (its events are stale anyway). Any other
// uncapped collection with that name is never touched: the instance logs an error and runs without
// the bus (local pushes only) instead of crashing.
//
// Lifecycle: start() begins tailing once mongoose is connected (app.js starts it when the HTTP
// server listens: no socket can connect before). stop() closes the cursor, ends the loop and
// waits for queued publishes, all within STOP_TIMEOUT_MS even with MongoDB unreachable
// (QA-MI2-5); app.js calls it when the server closes.
const { performance } = require('perf_hooks');
const mongoose = require('mongoose');

const { ObjectId, Timestamp } = mongoose.mongo;
// EJSON lives on the driver's BSON export (mongoose.mongo.EJSON is undefined).
const { EJSON } = mongoose.mongo.BSON;

const DEFAULT_COLLECTION = 'dev_events';
const CAPPED_SIZE_BYTES = 16 * 1024 * 1024;
const CAPPED_MAX_DOCS = 50000;
const KIND = Object.freeze({ EVENT: 'event', MARKER: 'marker' });
const BACKOFF_MIN_MS = 100;
const BACKOFF_MAX_MS = 5000;
const OVERLAP_SECONDS = 5;
const DEDUPE_SECONDS = 2 * OVERLAP_SECONDS;
const DEDUPE_MAX = 20000;
// A document dated more than this past the server's "now" (as estimated from the last marker)
// cannot have been written by mongod for us: it is skipped, never delivered (QA-MI2-7).
const AHEAD_SECONDS = 2;
// At most one marker per this long to re-check the server's "now" for a document that looks ahead.
const CLOCK_REFRESH_MS = 1000;
const MAX_BATCH = 100;
// Publishes waiting while MongoDB is slow or down; beyond this the oldest are dropped (logged).
const MAX_PENDING = 1000;
const STOP_TIMEOUT_MS = 2000;
const WARN_INTERVAL_MS = 60000;
const CAPPED_POSITION_LOST = 136;
const NAMESPACE_EXISTS = 48;
const NAMESPACE_NOT_FOUND = 26;
const CONNECTED = 1;
// A document of the bus's own shape (what publish() and insertMarker() write).
const BUS_SHAPED = {
  kind: { $in: Object.values(KIND) },
  origin: { $type: 'string' },
  ts: { $type: 'timestamp' },
};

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

/** @returns {number} monotonic seconds (not the wall clock) */
function monotonicSeconds() {
  return performance.now() / 1000;
}

/**
 * The dedupe key of a bus document: its `_id` as extended JSON (type included), or, if that
 * cannot be computed, its `ts`. Never throws.
 * @param {object} doc
 * @returns {string | null}
 */
function documentKey(doc) {
  try {
    return `id:${EJSON.stringify(doc._id, { relaxed: false })}`;
  } catch {
    try {
      return `ts:${doc.ts.toString()}`;
    } catch {
      return null;
    }
  }
}

/**
 * A warning logged at once the first time, then at most once per `intervalMs` with how many were
 * not logged in between.
 * @param {string} message
 * @param {number} intervalMs
 * @returns {() => void}
 */
function rateLimitedWarning(message, intervalMs) {
  let lastAt = -Infinity;
  let unlogged = 0;
  return function warn() {
    const now = performance.now();
    if (now - lastAt < intervalMs) {
      unlogged += 1;
      return;
    }
    const more = unlogged > 0 ? ` (and ${unlogged} more since the last warning)` : '';
    console.warn(`${message}${more}`);
    lastAt = now;
    unlogged = 0;
  };
}

/**
 * @typedef {{
 *   origin: string,
 *   publish: (event: string, position: { latitude: number, longitude: number }, techs: string[], payloadJson: string) => Promise<import('mongodb').ObjectId | null>,
 *   isPushed: (id: unknown) => boolean,
 *   whenPushed: (id: unknown, timeoutMs: number) => Promise<'pushed' | 'timeout' | 'off'>,
 *   positionOf: (id: unknown) => Promise<import('mongodb').Timestamp | null>,
 *   start: () => void,
 *   stop: () => Promise<void>,
 *   ready: () => Promise<void>,
 *   idle: () => Promise<void>,
 *   status: () => { state: string, tailing: boolean, cursorsOpened: number, pending: number, remembered: number },
 *   collection: () => import('mongodb').Collection | null,
 * }} DevEventBus
 */

/**
 * One instance's view of the bus.
 * @param {{
 *   onEvent: (doc: object) => (boolean | void | Promise<boolean | void>),
 *   collectionName?: string,
 *   connection?: import('mongoose').Connection,
 * }} options - `onEvent` gets every event document another instance published after this one
 *   started (awaited, one at a time, in bus order); it returns false for a document it could
 *   not push (counted with the skipped ones)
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
  /** @type {Map<string, import('mongodb').Timestamp>} key -> resume mark of recently delivered documents */
  const delivered = new Map();
  /** @type {Map<string, number>} key -> monotonic seconds when it was handled (pushed or skipped) */
  const pushed = new Map();
  /** @type {Map<string, Set<(outcome: string) => void>>} whenPushed waiters by key */
  const pushWaiters = new Map();
  const warnSkipped = rateLimitedWarning(
    'Live event bus: skipped an event document this instance cannot read or push',
    WARN_INTERVAL_MS
  );
  const warnAhead = rateLimitedWarning(
    'Live event bus: skipped an event document dated ahead of the server clock '
    + '(written before MongoDB restarted with an earlier clock, or by hand)',
    WARN_INTERVAL_MS
  );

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
   * The bus collection, created capped if missing (or re-created capped if an insert after a drop
   * created it uncapped); null if stopped or if a foreign uncapped collection holds the name (then
   * the bus is disabled for good, logged once). Concurrent calls share one check.
   * @returns {Promise<import('mongodb').Collection | null>}
   */
  function ensureCollection() {
    if (!ensuring) {
      ensuring = checkCollection().finally(() => { ensuring = null; });
    }
    return ensuring;
  }

  /** @param {import('mongodb').Db} db @returns {Promise<object | undefined>} */
  async function collectionInfo(db) {
    const [info] = await db.listCollections({ name: collectionName }).toArray();
    return info;
  }

  /** @param {import('mongodb').Db} db */
  async function createCapped(db) {
    try {
      await db.createCollection(collectionName, { capped: true, size: CAPPED_SIZE_BYTES, max: CAPPED_MAX_DOCS });
    } catch (err) {
      // Another instance created it meanwhile: fine, checked by the caller.
      if (err.code !== NAMESPACE_EXISTS) throw err;
    }
  }

  /** @returns {Promise<import('mongodb').Collection | null>} */
  async function checkCollection() {
    if (disabled || !(await connected())) return null;
    const { db } = connection;
    let info = await collectionInfo(db);
    if (!info) {
      await createCapped(db);
      info = await collectionInfo(db);
    }
    if (info && !(info.options && info.options.capped)) {
      // Uncapped. If it holds nothing but bus documents, an insert re-created it after a drop.
      const foreign = await db.collection(collectionName).findOne({ $nor: [BUS_SHAPED] }, { projection: { _id: 1 } });
      if (!foreign) {
        console.warn('Live event bus: the bus collection was created uncapped by a write after a drop; creating it capped again');
        await db.dropCollection(collectionName).catch((err) => {
          if (err.code !== NAMESPACE_NOT_FOUND) throw err;
        });
        await createCapped(db);
        info = await collectionInfo(db);
      }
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
   * @returns {Promise<import('mongodb').ObjectId | null>} settles (never rejects) once its batch
   *   was written (with the document's `_id`) or dropped (null)
   */
  function publish(event, position, techs, payloadJson) {
    if (stopped || disabled) return Promise.resolve(null);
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
      dropped.forEach(({ done }) => done(null));
      console.warn(`Live event bus: dropped ${dropped.length} unpublished event(s), MongoDB is not keeping up`);
    }
    if (!flushing) flushing = flush();
    return settled;
  }

  /**
   * Writes the queue to the bus, one ordered batch at a time, until it is empty. The collection is
   * checked once (then known); a failed check fails only the batch it was made for.
   */
  async function flush() {
    try {
      while (pending.length > 0) {
        const batch = pending.splice(0, MAX_BATCH);
        let written = false;
        try {
          const target = coll || await ensureCollection();
          // No target: stopped before MongoDB connected, or disabled (logged once).
          if (target) {
            await target.insertMany(batch.map(({ doc }) => doc), { ordered: true });
            written = true;
          }
        } catch (err) {
          console.warn(
            `Live event bus: could not publish ${batch.length} event(s); other instances miss them `
            + `until their clients search again (${errorLabel(err)})`
          );
        }
        batch.forEach(({ doc, done }) => done(written ? doc._id : null));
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
   * Checks that `doc` is an event document this instance can hand to onEvent.
   * @param {object} doc
   * @returns {boolean}
   */
  function wellFormed(doc) {
    return Boolean(doc) && typeof doc.event === 'string' && typeof doc.payload === 'string';
  }

  // --- Pushed marks (account lease watermarks, PR3) ------------------------------------------

  /** @param {unknown} id @returns {string | null} the dedupe key of a bus document with this `_id` */
  function idKey(id) {
    return documentKey({ _id: id });
  }

  /** @param {string | null} key - a document this instance has just handled */
  function markPushed(key) {
    if (key === null) return;
    const now = monotonicSeconds();
    pushed.delete(key);
    pushed.set(key, now);
    for (const [oldKey, at] of pushed) {
      if (pushed.size <= DEDUPE_MAX && at >= now - DEDUPE_SECONDS) break;
      pushed.delete(oldKey);
    }
    const waiters = pushWaiters.get(key);
    if (waiters) [...waiters].forEach((settle) => settle('pushed'));
  }

  /**
   * @param {unknown} id - a bus document's `_id`
   * @returns {boolean} true if this instance handled that document within DEDUPE_SECONDS
   */
  function isPushed(id) {
    const key = idKey(id);
    return key !== null && pushed.has(key);
  }

  /**
   * Waits until this instance has handled the bus document `id` (another instance's event).
   * @param {unknown} id
   * @param {number} timeoutMs
   * @returns {Promise<'pushed' | 'timeout' | 'off'>} `off`: not tailing (not started, disabled or
   *   stopped), nothing to wait for
   */
  function whenPushed(id, timeoutMs) {
    const key = idKey(id);
    if (key === null || state !== 'tailing' || stopped) return Promise.resolve('off');
    if (pushed.has(key)) return Promise.resolve('pushed');
    return new Promise((resolve) => {
      let waiters = pushWaiters.get(key);
      if (!waiters) {
        waiters = new Set();
        pushWaiters.set(key, waiters);
      }
      const timer = setTimeout(() => settle('timeout'), timeoutMs);
      function settle(outcome) {
        clearTimeout(timer);
        waiters.delete(settle);
        if (waiters.size === 0 && pushWaiters.get(key) === waiters) pushWaiters.delete(key);
        resolve(outcome);
      }
      waiters.add(settle);
    });
  }

  /**
   * The bus position (server `ts`) of the document with this `_id`, read once (the account lease
   * records it when a watermark wait gives up, QA-MI3-8).
   * @param {unknown} id
   * @returns {Promise<import('mongodb').Timestamp | null>} null: unknown (no collection yet, gone)
   */
  async function positionOf(id) {
    const target = coll;
    if (!target) return null;
    const doc = await target.findOne({ _id: id }, { projection: { ts: 1 } });
    return doc && doc.ts instanceof Timestamp && !doc.ts.isZero() ? doc.ts : null;
  }

  async function tail() {
    /** @type {Timestamp | null} the start (or latest re-seed) marker: never deliver at or below it */
    let floor = null;
    /** @type {number | null} resume point, seconds of server time (never ahead of serverNow()) */
    let resumeAt = null;
    /**
     * @type {Timestamp | null} the newest mark pushed out of the dedupe memory by its size cap:
     *   a re-open never starts at or before it, or it would deliver those again (QA-MI2-8)
     */
    let evictedUpTo = null;
    /** the last marker's server seconds and the monotonic time it was read at */
    let clock = { t: 0, at: 0, readAt: -Infinity };
    let backoff = BACKOFF_MIN_MS;

    // The server's current second as far as this instance can tell, never ahead of it (rounded
    // down: a legitimate ts this second may be counted a second early, which only widens the
    // overlap; and a later marker is never older than a resume point taken from this).
    const serverNow = () => clock.t + Math.floor(monotonicSeconds() - clock.at);

    /** @param {Timestamp} marker - a marker's ts, just read back */
    function setClock(marker) {
      clock = { t: marker.t, at: monotonicSeconds(), readAt: performance.now() };
    }

    /**
     * Whether `doc` is dated more than AHEAD_SECONDS past the server's "now": then mongod did not
     * date it for this instance (a hand-written ts, or a document written before mongod restarted
     * with its clock stepped back). Before saying so, the estimate is refreshed with a new marker
     * (at most once per CLOCK_REFRESH_MS): inserted after `doc` was read, so a long-running
     * estimate that drifted never hides a real event.
     * @param {import('mongodb').Collection} target
     * @param {object} doc
     * @returns {Promise<boolean>}
     */
    async function datedAhead(target, doc) {
      if (doc.ts.t <= serverNow() + AHEAD_SECONDS) return false;
      if (performance.now() - clock.readAt >= CLOCK_REFRESH_MS) setClock(await insertMarker(target));
      return doc.ts.t > serverNow() + AHEAD_SECONDS;
    }

    function remember(key, doc) {
      const now = serverNow();
      // Never ahead of the server's "now": a document's own ts cannot move the resume point past it.
      const mark = doc.ts.t <= now ? doc.ts : new Timestamp({ t: now, i: 0 });
      if (key !== null) delivered.set(key, mark);
      if (resumeAt === null || mark.t > resumeAt) resumeAt = mark.t;
      for (const [oldKey, oldMark] of delivered) {
        const full = delivered.size > DEDUPE_MAX;
        if (!full && oldMark.t >= resumeAt - DEDUPE_SECONDS) break;
        if (full && (!evictedUpTo || oldMark.greaterThan(evictedUpTo))) evictedUpTo = oldMark;
        delivered.delete(oldKey);
      }
    }

    /**
     * Handles one document; never throws.
     * @param {import('mongodb').Collection} target
     * @param {object} doc
     */
    async function handle(target, doc) {
      try {
        const key = documentKey(doc);
        if (key !== null && delivered.has(key)) return;
        if (await datedAhead(target, doc)) {
          warnAhead();
          return;
        }
        remember(key, doc);
        if (!wellFormed(doc)) {
          warnSkipped();
          return;
        }
        if ((await onEvent(doc)) === false) warnSkipped();
      } catch {
        warnSkipped();
      }
    }

    while (!stopped) {
      let openedAt = performance.now();
      try {
        const target = await ensureCollection();
        if (!target) break; // stopped, or disabled (logged)
        const marker = await insertMarker(target);
        setClock(marker);
        if (stopped) break;
        if (floor && resumeAt !== null && marker.t < resumeAt) {
          console.warn('Live event bus: the server clock went back (MongoDB restarted?); continuing from the latest event');
          floor = null;
        }
        if (!floor) {
          floor = marker;
          resumeAt = null;
          evictedUpTo = null;
          delivered.clear();
          state = 'tailing';
          markReady();
        }
        let from = floor;
        if (resumeAt !== null) {
          const overlap = new Timestamp({ t: Math.max(resumeAt - OVERLAP_SECONDS, 0), i: 0 });
          if (overlap.greaterThan(from)) from = overlap;
        }
        if (evictedUpTo && evictedUpTo.greaterThan(from)) from = evictedUpTo;
        openedAt = performance.now();
        cursor = target.find(
          { ts: { $gt: from }, kind: KIND.EVENT, origin: { $ne: origin } },
          { tailable: true, awaitData: true }
        );
        cursorsOpened += 1;
        for await (const doc of cursor) {
          if (stopped) break;
          await handle(target, doc);
          markPushed(documentKey(doc));
        }
        if (stopped) break;
        // A tailable cursor ends without an error when it found the collection empty (dropped
        // and created again meanwhile). The next open inserts a marker; the resume point stays.
        console.warn('Live event bus: the tailing cursor ended, re-opening');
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
      if (performance.now() - openedAt >= BACKOFF_MAX_MS) backoff = BACKOFF_MIN_MS;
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
      // The tailer is gone: say so in status() (readiness, PR5, and whenPushed read it).
      if (state !== 'disabled') state = 'stopped';
      console.error(`Live event bus: tailing stopped (${errorLabel(err)})`);
    });
  }

  /**
   * Stops tailing and waits for queued publishes, all within STOP_TIMEOUT_MS (a cursor close or
   * an insert waiting for an unreachable MongoDB is left to finish on its own). Idempotent.
   * @returns {Promise<void>}
   */
  function stop() {
    if (stopping) return stopping;
    stopped = true;
    if (state !== 'disabled') state = 'stopped';
    [...wakers].forEach((done) => done());
    const open = cursor;
    const work = (async () => {
      if (open) await open.close().catch(() => {});
      if (loop) await loop;
      while (flushing) await flushing;
    })();
    let timer;
    stopping = Promise.race([
      work,
      new Promise((resolve) => { timer = setTimeout(resolve, STOP_TIMEOUT_MS); }),
    ]).then(() => {
      clearTimeout(timer);
      pending.splice(0).forEach(({ done }) => done(null));
      for (const waiters of pushWaiters.values()) [...waiters].forEach((settle) => settle('off'));
      markReady();
    });
    return stopping;
  }

  return {
    origin,
    publish,
    isPushed,
    whenPushed,
    positionOf,
    start,
    stop,
    /** @returns {Promise<void>} once tailing has its start point (or the bus is disabled/stopped) */
    ready: () => readyPromise,
    /** @returns {Promise<void>} once every queued publish settled */
    async idle() {
      while (flushing) await flushing;
    },
    /**
     * @returns {{ state: string, tailing: boolean, cursorsOpened: number, pending: number,
     *   remembered: number }} `remembered`: documents in the re-open dedupe memory
     */
    status: () => ({
      state,
      tailing: cursor !== null,
      cursorsOpened,
      pending: pending.length,
      remembered: delivered.size,
    }),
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
  OVERLAP_SECONDS,
  DEDUPE_SECONDS,
  DEDUPE_MAX,
  AHEAD_SECONDS,
};
