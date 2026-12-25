// Outbound sockets from one test device. Neither end accepts a destination from the wire.
import net from 'node:net';
import fs from 'node:fs';
import { once } from 'node:events';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function credential(path) {
  const token = fs.readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('Expected a private token from openssl rand -hex 32');
  return Buffer.from(token + '\n');
}
function bridge(a, b) {
  a.on('error', () => b.destroy()); b.on('error', () => a.destroy());
  a.once('close', () => b.destroy()); b.once('close', () => a.destroy());
  a.pipe(b); b.pipe(a);
}
export async function relay(bind, peer, tokenFile) {
  const line = credential(tokenFile), idle = new Set();
  if (!net.isIPv4(bind) || !net.isIPv4(peer) || bind === '0.0.0.0') throw Error('Specify the two LAN IPv4 addresses');
  const incoming = net.createServer(s => {
    if (s.remoteAddress !== peer) return s.destroy();
    s.setNoDelay(); s.on('error', () => {}); s.setTimeout(1500, () => s.destroy());
    function auth() {
      const got = s.read(line.length);
      if (!got) return;
      if (!timingSafeEqual(got, line) || idle.size >= 8) return s.destroy();
      s.removeListener('readable', auth); s.setTimeout(0); idle.add(s);
      s.once('close', () => idle.delete(s));
    }
    s.on('readable', auth);
  });
  // Even another process on the rig host must not be able to drive this browser.
  // Strip a per-trial capability path from the driver's HTTP GET or WS upgrade.
  const key = randomBytes(32).toString('hex'), prefix = Buffer.from(`GET /${key}`);
  const local = net.createServer(s => {
    s.on('error', () => {}); s.setNoDelay(); s.setTimeout(1500, () => s.destroy());
    function accept() {
      const buf = s.read(prefix.length + 1);
      if (!buf) return;
      const pc = idle.values().next().value;
      if (!pc || buf.at(-1) !== 47 || !timingSafeEqual(buf.subarray(0,-1), prefix)) return s.destroy();
      idle.delete(pc); s.removeListener('readable', accept); s.setTimeout(0);
      pc.write('GET /'); bridge(s, pc);
    }
    s.on('readable', accept);
  });
  try {
    await Promise.all([once(incoming.listen(18540, bind), 'listening'), once(local.listen(18541, '127.0.0.1'), 'listening')]);
  } catch (e) { incoming.close(); local.close(); throw e; }
  return { debug: `http://127.0.0.1:18541/${key}`, close: () => {
    incoming.close(); local.close(); for (const s of idle) s.destroy();
  } };
}

// Keep four sockets ready. Only open CDP when the driver sends its first bytes.
function device(host, file) {
  if (!net.isIPv4(host)) throw Error('Expected the rig host LAN address');
  const line = credential(file);
  function standby() {
    const s = net.connect(18540, host); let used = false;
    s.setNoDelay(); s.on('error', () => {});
    s.once('connect', () => s.write(line));
    s.once('close', () => { if (!used) setTimeout(standby, 350); });
    s.once('data', first => {
      used = true; s.pause(); standby();
      const c = net.connect(9447, '127.0.0.1'); c.setNoDelay();
      c.write(first); bridge(s, c);
    });
  }
  for (let i = 0; i < 4; i++) standby();
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) device(process.argv[2], process.argv[3]);
