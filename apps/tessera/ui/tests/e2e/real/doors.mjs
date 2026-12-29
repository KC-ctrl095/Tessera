// Both ends of the network that scripts/link.sh makes. The page asks `localhost`, as a browser on the server's own
// computer would, and every connection crosses the link under TLS, as through a tunnel: its handshakes cost what
// they cost outside.
//   node doors.mjs PORT CERT KEY     the far end: TLS on PORT+1, passed on to the server at 127.0.0.1:PORT
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

function join(a, b) {
  for (const s of [a, b]) { s.setNoDelay(true); s.on('error', () => { a.destroy(); b.destroy(); }); }
  a.pipe(b); b.pipe(a);
}

export function far(port, cert, key) {
  return tls.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key), allowHalfOpen: true }, socket => {
    join(socket, net.connect({ host: '127.0.0.1', port, allowHalfOpen: true }));
  }).listen(port + 1, '0.0.0.0');
}

/** The near end. `page`: the app's own files come through the cable (an app has them on the device), only the chat's connection crosses the link. */
export function near(port, page) {
  const open = host => tls.connect({ host, port: port + 1, rejectUnauthorized: false, allowHalfOpen: true });
  return net.createServer({ allowHalfOpen: true }, client => {
    if (!page) return join(client, open('10.9.0.2'));
    client.once('data', first => {
      client.pause();
      const chat = first.toString('latin1').startsWith('GET /web/api/secure');
      const host = open(chat ? '10.9.0.2' : '10.9.1.2');
      host.write(first);
      join(client, host);
    });
  }).listen(port, '127.0.0.1');
}

/** Bytes that crossed the link so far, everything counted: TLS, TCP and IP too. */
export function crossed() {
  const line = fs.readFileSync('/proc/self/net/dev', 'utf8').split('\n').find(l => l.trim().startsWith('near0:'));
  const n = line.split(':')[1].trim().split(/\s+/).map(Number);
  return { down: n[0], up: n[8] };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) far(Number(process.argv[2]), process.argv[3], process.argv[4]);
