// A minimal TCP load balancer for graceful-shutdown.feature (AC-7): it listens on 127.0.0.1
// (BUG-013) and sends each new connection to the first upstream port that accepts it, in order, so
// a client that reconnects after its instance stopped listening lands on the next one, as behind a
// real proxy. Bytes are piped both ways untouched (WebSocket upgrades included); when either side
// ends, the other is ended too. `connections` counts what reached each upstream.
const net = require('net');
const { LOOPBACK } = require('./loopback');

/**
 * @param {number[]} upstreamPorts - tried in this order for every new connection
 * @returns {Promise<{ port: number, url: string, connections: Map<number, number>, close: () => Promise<void> }>}
 */
async function startTcpBalancer(upstreamPorts) {
  /** @type {Set<net.Socket>} */
  const sockets = new Set();
  const connections = new Map(upstreamPorts.map((port) => [port, 0]));

  /** @param {net.Socket} socket */
  function track(socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  }

  /**
   * @param {number} index
   * @param {net.Socket} client
   */
  function dial(index, client) {
    if (index >= upstreamPorts.length || client.destroyed) {
      client.destroy();
      return;
    }
    const port = upstreamPorts[index];
    const upstream = net.connect({ host: LOOPBACK, port });
    track(upstream);
    let connected = false;
    upstream.once('connect', () => {
      connected = true;
      connections.set(port, connections.get(port) + 1);
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
    upstream.once('error', () => {
      if (!connected) dial(index + 1, client); // refused: the next upstream
      else client.destroy();
    });
    upstream.once('close', () => { if (connected) client.end(); });
    client.once('close', () => upstream.end());
  }

  const server = net.createServer({ pauseOnConnect: true }, (client) => {
    track(client);
    client.on('error', () => {});
    dial(0, client);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, resolve);
  });
  const { port } = server.address();
  return {
    port,
    url: `http://${LOOPBACK}:${port}`,
    connections,
    close: () => new Promise((resolve) => {
      sockets.forEach((socket) => socket.destroy());
      server.close(() => resolve());
    }),
  };
}

module.exports = { startTcpBalancer };
