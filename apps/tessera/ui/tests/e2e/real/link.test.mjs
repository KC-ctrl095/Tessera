// Run in a fresh network namespace, like the benchmark itself.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import test from 'node:test';
import { link } from './link.mjs';

test('a full queue preserves byte order and drains before EOF', async () => {
  const body = Buffer.alloc(2**18);
  for(let i=0;i<body.length;i++) body[i]=(i^(i>>8)^(i>>16))&255;
  const upstream = net.createServer(s=>s.once('data',()=>s.end(body)));
  const {server,bytes}=link(100,2,1);
  upstream.listen(18510,'127.0.0.1'); server.listen(18511,'127.0.0.1');
  try {
    await Promise.all([once(server,'listening'),once(upstream,'listening')]);
    const socket=net.connect(18511,'127.0.0.1'), out=[];
    const t0=performance.now(); socket.write('GET');
    for await (const chunk of socket) out.push(chunk);
    const ms=performance.now()-t0;
    assert.deepEqual(Buffer.concat(out),body); assert.deepEqual(bytes,{up:3,down:body.length});
    assert.ok(ms>=100+body.length/250-10, `only ${ms} ms for 2 Mbit/s and 100 ms RTT`);
  } finally { server.close(); upstream.close(); }
});
