// The release UI intentionally refuses plain HTTP from another computer. Terminate
// real TLS *after* the shaped link, then proxy only the throwaway /web/ door.
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';

export async function tlsDoor(authority, certFile, keyFile) {
  const server = https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) });
  function upstream(req, upgrade) {
    if (req.headers.host !== authority || !/^\/web\/[\w./?=&%-]*$/.test(req.url) ||
        !new URL(req.url,'https://'+authority).pathname.startsWith('/web/')) return;
    const headers = { host:authority, 'x-forwarded-proto':'https' };
    for (const k of ['accept','accept-encoding','content-type','content-length','origin',
      'sec-websocket-key','sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions']) {
      if (req.headers[k]) headers[k] = req.headers[k];
    }
    if (upgrade) Object.assign(headers, {connection:'Upgrade', upgrade:'websocket'});
    return http.request({host:'127.0.0.1',port:18510,method:req.method,path:req.url,headers});
  }
  server.on('request',(req,res) => {
    const proxy = upstream(req,false);
    if (!proxy) return res.writeHead(404).end();
    proxy.on('error',()=>res.destroy()); res.on('close',()=>proxy.destroy());
    proxy.on('response',r=>{ res.writeHead(r.statusCode,r.headers); r.on('error',()=>res.destroy()); r.pipe(res); });
    req.pipe(proxy);
  });
  server.on('upgrade',(req,client,head) => {
    if (req.url !== '/web/api/secure' || req.headers.upgrade?.toLowerCase() !== 'websocket') return client.destroy();
    const proxy = upstream(req,true);
    if (!proxy) return client.destroy();
    client.on('error',()=>proxy.destroy()); proxy.on('error',()=>client.destroy());
    proxy.on('response',r=>{ r.resume(); client.destroy(); });
    proxy.on('upgrade',(r,host,rest)=>{
      client.write(`HTTP/1.1 101 Switching Protocols\r\n${r.rawHeaders.reduce((s,v,i)=>s+v+(i%2?'\r\n':': '),'')}\r\n`);
      if (head.length) host.write(head); if (rest.length) client.write(rest);
      host.on('error',()=>client.destroy()); host.on('close',()=>client.destroy()); client.on('close',()=>host.destroy());
      host.pipe(client); client.pipe(host);
    });
    proxy.end();
  });
  await once(server.listen(18513,'127.0.0.1'),'listening');
  return () => server.close();
}
