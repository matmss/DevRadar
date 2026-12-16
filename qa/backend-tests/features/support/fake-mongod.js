// A minimal fake "mongod" on 127.0.0.1 for startup-retry-review.feature (QA review of spec 10):
// it answers the driver's handshake (OP_QUERY `ismaster`, or OP_MSG) with a document chosen per
// connection, so a scenario can reproduce what a real mongod only does by bad luck, such as going
// away between the driver's monitor handshake and the connection pool's own handshake. It speaks
// just enough of the wire protocol for the handshake; nothing else.
const net = require('net');
const BSON = require('../../../../dev/backend/node_modules/bson');

const LOOPBACK = '127.0.0.1';

function header(length, requestId, opCode) {
  const buf = Buffer.alloc(16);
  buf.writeInt32LE(length, 0);
  buf.writeInt32LE(1, 4); // our request id
  buf.writeInt32LE(requestId, 8); // responseTo
  buf.writeInt32LE(opCode, 12);
  return buf;
}

function opReply(requestId, doc) {
  const body = BSON.serialize(doc);
  const fields = Buffer.alloc(20); // flags, cursorId, startingFrom, numberReturned
  fields.writeInt32LE(1, 16);
  return Buffer.concat([header(36 + body.length, requestId, 1), fields, body]);
}

function opMsg(requestId, doc) {
  const body = BSON.serialize(doc);
  const fields = Buffer.alloc(5); // flagBits, section kind 0
  return Buffer.concat([header(21 + body.length, requestId, 2013), fields, body]);
}

/** The handshake answer of a standalone mongod 7.0 (wire version 21). */
function helloDoc(extra = {}) {
  return {
    ismaster: true,
    isWritablePrimary: true,
    helloOk: true,
    maxBsonObjectSize: 16777216,
    maxMessageSizeBytes: 48000000,
    maxWriteBatchSize: 100000,
    localTime: new Date(),
    logicalSessionTimeoutMinutes: 30,
    connectionId: 1,
    minWireVersion: 0,
    maxWireVersion: 21,
    readOnly: false,
    ok: 1,
    ...extra,
  };
}

/**
 * @param {(connection: number, request: number) => ({ doc: object, delayMs?: number } | 'close')} answer
 *   called for every command on every connection (both 1-based, in arrival order)
 * @returns {Promise<{ port: number, connections: () => number, close: () => Promise<void> }>}
 */
function startFakeMongod(answer) {
  return new Promise((resolve, reject) => {
    let connections = 0;
    const sockets = new Set();
    const timers = new Set();
    const server = net.createServer((socket) => {
      connections += 1;
      const connection = connections;
      let requests = 0;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      let pending = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 4 && pending.length >= pending.readInt32LE(0)) {
          const message = pending.subarray(0, pending.readInt32LE(0));
          pending = pending.subarray(message.length);
          const requestId = message.readInt32LE(4);
          const opCode = message.readInt32LE(12);
          if (opCode !== 2004 && opCode !== 2013) { socket.destroy(); return; }
          requests += 1;
          const result = answer(connection, requests);
          if (result === 'close') { socket.destroy(); return; }
          const bytes = opCode === 2004 ? opReply(requestId, result.doc) : opMsg(requestId, result.doc);
          if (!result.delayMs) { socket.write(bytes); continue; }
          const timer = setTimeout(() => {
            timers.delete(timer);
            if (!socket.destroyed) socket.write(bytes);
          }, result.delayMs);
          timers.add(timer);
        }
      });
    });
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => {
      resolve({
        port: server.address().port,
        connections: () => connections,
        close: () => new Promise((done) => {
          for (const timer of timers) clearTimeout(timer);
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

module.exports = { startFakeMongod, helloDoc };
