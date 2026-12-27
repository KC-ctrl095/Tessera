// Run in a private network namespace. A plain HTTP fixture stands in for CDP.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { relay } from './relay.mjs';

test('both sides authenticate before a driver can use the PC CDP port', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-')), token = join(dir,'token');
  writeFileSync(token, randomBytes(32).toString('hex'), { mode: 0o600 });
  const host = '127.0.0.1', got = [];
  const fixture = http.createServer((req,res) => { got.push(req.url); res.end(req.url); });
  let stop, child;
  try {
    await once(fixture.listen(9447,host),'listening');
    const { debug, close } = await relay(host,host,token); stop = close;
    const wrong = net.connect(18540,host); wrong.on('error',()=>{});
    wrong.write('0'.repeat(64)+'\n'); await once(wrong,'close');
    child = spawn(process.execPath,[fileURLToPath(new URL('./relay.mjs',import.meta.url)),host,token]);
    const get = url => fetch(url,{headers:{connection:'close'},signal:AbortSignal.timeout(2500)}).then(r=>r.text());
    let ready;
    for (let i=0;i<100 && !ready;i++) { ready = await get(debug+'/version').catch(()=>null); if (!ready) await sleep(15); }
    assert.equal(ready,'/version');
    await assert.rejects(get(new URL(debug).origin+'/'+ '0'.repeat(64) + '/version'));
    for (let i=0;i<8;i++) assert.equal(await get(debug+'/test'+i),'/test'+i);
    assert.equal(got.length,9);
  } finally {
    if (child) { const done = once(child,'close'); child.kill(); await done; }
    stop?.(); fixture.close(); rmSync(dir,{recursive:true});
  }
});
