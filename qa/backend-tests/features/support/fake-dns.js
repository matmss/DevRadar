// A fake DNS server (UDP, 127.0.0.1) for startup-retry.feature: every query gets the same kind of
// answer, so a scenario can show what the backend does when the SRV lookup of a mongodb+srv://
// URI fails (spec 10, rule 1: DNS errors are retried). Derived from QA's review probe. A process
// uses it through fixtures/startup/dns-preload.js.
const dgram = require('dgram');

const RCODES = { refused: 5, servfail: 2, nxdomain: 3, nodata: 0 };

/**
 * @param {'silent' | 'refused' | 'servfail' | 'nxdomain' | 'nodata'} mode - `silent` never
 *   answers (c-ares ETIMEOUT); the others answer with that response code and no record
 * @returns {Promise<{ address: string, queries: () => number, close: () => Promise<void> }>}
 */
function startFakeDns(mode) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let queries = 0;
    socket.on('message', (msg, rinfo) => {
      queries += 1;
      if (mode === 'silent') return;
      const reply = Buffer.from(msg);
      reply[2] = 0x80 | (msg[2] & 0x01); // QR, RD copied
      reply[3] = 0x80 | RCODES[mode]; // RA, response code
      reply.writeUInt16BE(0, 6); // no answer, authority or additional record
      reply.writeUInt16BE(0, 8);
      reply.writeUInt16BE(0, 10);
      let end = 12; // keep the question only
      while (msg[end] !== 0) end += msg[end] + 1;
      end += 1 + 4;
      socket.send(reply.subarray(0, end), rinfo.port, rinfo.address);
    });
    socket.bind(0, '127.0.0.1', () => {
      resolve({
        address: `127.0.0.1:${socket.address().port}`,
        queries: () => queries,
        close: () => new Promise((done) => socket.close(() => done())),
      });
    });
  });
}

module.exports = { startFakeDns };
