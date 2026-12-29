import net from 'node:net';

// Serialize all sockets against the same bandwidth clock in each direction. Let
// bytes in flight propagate concurrently, rather than paying half an RTT per read.
export function link(rtt, down, up, port = 18510, peer) {
  const bytes = { down: 0, up: 0 }, busy = { down: 0, up: 0 };
  function pipe(src, dst, dir, mbit) {
    const rate = mbit * 125; // bytes per millisecond
    let paused, sending, ended = false;
    const queue = [];
    function deliver() {
      sending = null;
      while (queue.length && !dst.destroyed) {
        const [at, chunk] = queue[0], left = at - performance.now();
        if (left > 0) { sending = setTimeout(deliver, Math.ceil(left)); break; }
        queue.shift(); dst.write(chunk); bytes[dir] += chunk.length;
      }
      if (ended && !queue.length) dst.end();
    }
    function pump() {
      if (paused || src.destroyed || dst.destroyed || dst.writableNeedDrain) return;
      while (src.readableLength) {
        const now = performance.now(), room = Math.floor((250 - Math.max(0, busy[dir] - now)) * rate);
        if (room < Math.min(8192, src.readableLength)) {
          paused = setTimeout(() => { paused = null; pump(); }, Math.max(1, 8192 / rate));
          return;
        }
        const chunk = src.read(Math.min(8192, src.readableLength));
        busy[dir] = Math.max(now, busy[dir]) + chunk.length / rate;
        queue.push([busy[dir] + rtt / 2, chunk]);
        if (!sending) deliver();
      }
      // A readable socket signals EOF on the next read, even if the last
      // chunk drained readableLength exactly.
      src.read(0);
    }
    src.on('readable', pump); dst.on('drain', pump);
    src.on('end', () => { ended = true; if (!queue.length) dst.end(); });
  }
  const server = net.createServer({ allowHalfOpen: true }, client => {
    if (peer && client.remoteAddress !== peer) return client.destroy();
    const host = net.connect({ host: '127.0.0.1', port: peer ? port + 3 : port, allowHalfOpen: true });
    for (const s of [host, client]) { s.setNoDelay(); s.on('error', () => { client.destroy(); host.destroy(); }); }
    host.on('connect', () => { pipe(client, host, 'up', up); pipe(host, client, 'down', down); });
  });
  return { server, bytes };
}
