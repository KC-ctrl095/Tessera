import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tlsDoor } from './tls-door.mjs';

test('TLS endpoint preserves Origin, sets its own proxy headers, and forwards only /web/', async () => {
  const dir = mkdtempSync(join(tmpdir(),'tls-door-')), cert = join(dir,'cert'), key = join(dir,'key');
  const authority = '127.0.0.1:18511';
  const upstream = http.createServer((req,res)=>res.end(JSON.stringify(req.headers)));
  let close;
  try {
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-days','1',
      '-subj','/CN=fixture','-addext','subjectAltName=IP:127.0.0.1','-out',cert,'-keyout',key],{stdio:'ignore'});
    await once(upstream.listen(18510,'127.0.0.1'),'listening');
    close = await tlsDoor(authority,cert,key);
    const get = path => new Promise((resolve,reject)=>{
      https.get({hostname:'127.0.0.1',port:18513,path,ca:readFileSync(cert),headers:{host:authority,origin:'https://'+authority,
        'x-forwarded-proto':'http','x-forwarded-host':'ignored.invalid'}},res=>{
        let body=''; res.on('data',s=>body+=s); res.on('end',()=>resolve([res.statusCode,body]));
      }).on('error',reject);
    });
    const [code,body] = await get('/web/'), h = JSON.parse(body);
    assert.equal(code,200); assert.equal(h.origin,'https://'+authority); assert.equal(h['x-forwarded-proto'],'https');
    assert.equal(h['x-forwarded-host'],undefined);
    assert.equal((await get('/api/health'))[0],404); assert.equal((await get('/web/../api/health'))[0],404);
  } finally { close?.(); upstream.close(); rmSync(dir,{recursive:true}); }
});
