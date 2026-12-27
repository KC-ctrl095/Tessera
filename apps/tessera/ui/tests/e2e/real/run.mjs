import fs from 'node:fs';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { sleep } from '../cdp.mjs';
import { attach } from './device.mjs';
import { site } from './site.mjs';
import { link } from './link.mjs';
import { observe } from './observe.mjs';
import { tlsDoor } from './tls-door.mjs';
import path from 'node:path';
import { relay } from './relay.mjs';

const { SCENARIO, TRIAL, ROOT, TESSERA_HOME, E2E_OUT, CDP_ADDRESS, CDP_PORT, REAL_PORT_BASE } = process.env;
const profiles = {
  'lan-desktop': [1280,800,1,false,2,300,300], 'desktop-large': [2200,1250,1,false,2,300,300],
  phone: [412,915,2.625,true,100,20,10], fold: [840,900,2.625,true,100,20,10], tablet: [1480,924,2,true,40,50,20],
  'phone-slow': [412,915,2.625,true,150,8,4], 'phone-home': [412,915,2.625,true,5,200,200],
};
const barCheck = process.env.REAL_BAR_CHECK;
if (barCheck && (!['pin','translate'].includes(barCheck) || SCENARIO !== 'phone-slow')) throw Error('Use REAL_BAR_CHECK=pin or translate with phone-slow');
const metered = SCENARIO.endsWith('-metered');
const profile = profiles[SCENARIO.replace(/-metered$/, '')];
const [w,h,dpr,touch,rtt,down,up] = profile;
const port = Number(REAL_PORT_BASE || 18510);
let debug = CDP_ADDRESS || `http://127.0.0.1:${CDP_PORT || 9447}`;
const bind = process.env.DEVICE_LINK_IP || '127.0.0.1', peer = process.env.DEVICE_PEER_IP;
// The fast-device relay and its HTTPS door use the default ports only.
if (peer && port !== 18510) throw new Error('A remote device needs the default REAL_PORT_BASE');
const { server, bytes } = link(rtt,down,up,port,peer);
const base = `${peer ? 'https' : 'http'}://${bind}:${port+1}`;
const fixture = `http://127.0.0.1:${port+2}`;
const started = Date.now();
let p, close, closeRelay, closeDoor;
const windows = {};
const byteSample = () => ({...bytes,t:performance.now()});
let scrollTraffic;
async function phase(name, action) {
  const bytes0 = {...bytes}, t0 = performance.now();
  const start = await p.eval(`(rig.phase=${JSON.stringify(name)}, performance.timeOrigin+performance.now())`);
  await action();
  const end = await p.eval(`(rig.phase='between', performance.timeOrigin+performance.now())`);
  const ms = performance.now()-t0;
  windows[name] = {start,end,ms,down:bytes.down-bytes0.down,up:bytes.up-bytes0.up};
}
async function wheel(ticks, spacing, dy) {
  const {cx:x,cy:y} = await rect(), start = performance.now();
  for (let i=0; i<ticks; i++) {
    await sleep(Math.max(0,start+i*spacing-performance.now()));
    await p.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:dy});
  }
}
async function point(x,y) {
  const b=await rect();
  await p[touch?'tap':'mouse'](b.x+x,b.y+y);
}
const waitMark = (marker, ms=8000) => p.waitFor(`rig.draws.at(-1)?.marker===${marker}`,ms);
async function measureClock() {
  // Device epoch minus host epoch. CDP does not go through the shaped link.
  const samples = [];
  for (let i = 0; i < 11; i++) {
    const wall = Date.now(), t0 = performance.now();
    const device = await p.eval('performance.timeOrigin + performance.now()');
    const rtt = performance.now() - t0;
    samples.push({ offset_ms: device - (wall + rtt / 2), rtt_ms: rtt });
  }
  const best = samples.reduce((a,b) => a.rtt_ms < b.rtt_ms ? a : b);
  return { ...best, uncertainty_ms: best.rtt_ms / 2 + 1, samples: samples.length };
}
async function ready(url) {
  for (let i=0; i<100; i++) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(800), headers: { connection: 'close' } })).ok) return; } catch {}
    await sleep(100);
  }
  throw Error(`Not ready: port ${new URL(url).port}`);
}
async function pair() {
  const code = [randomInt(10000), randomInt(10000)].map(n => String(n).padStart(4, '0')).join('-');
  const db = new DatabaseSync(`${TESSERA_HOME}/tessera.db`);
  db.exec('PRAGMA busy_timeout = 10000'); // (The server writes too.)
  try {
    db.prepare('INSERT INTO pairing_codes(code, expires_at) VALUES (?, ?)').run(code, Date.now()+60000);
    db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run('setup_completed','1');
  } finally { db.close(); }
  await p.goto(`${base}/web/`, 100);
  await p.waitFor(`document.querySelector('[aria-label="Pairing code"]')`, 15000);
  await p.click('[aria-label="Pairing code"]'); await p.type(code);
  await p.waitFor(`document.querySelector('.workspace')`, 15000);
}
const rect = () => p.box('.wv-canvas.shown');
async function navigate(path) {
  const url = `${fixture}/${path}`;
  // Fixture setup is untimed. On a touch viewport the address field can
  // lose a coordinate click just after the key test.
  await p.eval(`(() => { const f = [...document.querySelectorAll('.wv-input')].find(e=>e.checkVisibility());
    f.focus(); f.select(); })()`);
  await p.type(url);
  await p.waitFor(`document.activeElement?.matches('.wv-input') && document.activeElement.value === ${JSON.stringify(url)}`,1500);
  await p.key('Enter','Enter');
}
async function drag(duration, speed, lead = 0, column = 0.5) {
  const b = await rect(); const x = b.x + column*b.w, y = b.y + b.h - (duration === 550 ? 80 : 24);
  const leadDistance = Math.min(b.h * 0.4, lead * 0.2);
  const distance = Math.min(b.h - 70 - leadDistance, duration*speed/1000);
  const send = (type, dy) => p.send('Input.dispatchTouchEvent', { type, touchPoints: dy == null ? [] : [{x, y:y-dy,id:0}] });
  await send('touchStart',0); const t0 = performance.now();
  let elapsed = 0;
  while (elapsed < lead + duration) {
    await sleep(12); elapsed = performance.now() - t0;
    const dy = elapsed < lead ? elapsed / lead * leadDistance : leadDistance + Math.min(1, (elapsed - lead) / duration) * distance;
    await send('touchMove',dy);
  }
  await send('touchEnd');
}
try {
  if (peer) setTimeout(() => { console.error('Device trial exceeded 75 seconds'); process.exit(1); },75000).unref();
  if (peer) ({ debug, close: closeRelay } = await relay(bind, peer, process.env.DEVICE_RELAY_TOKEN_FILE));
  if (peer) {
    const dir = path.dirname(process.env.DEVICE_RELAY_TOKEN_FILE);
    closeDoor = await tlsDoor(`${bind}:${port+1}`,path.join(dir,'link.pem'),path.join(dir,'link.key'));
  }
  server.listen(port+1,bind); site.listen(port+2,'127.0.0.1'); await Promise.all([once(server,'listening'),once(site,'listening')]);
  await Promise.all([ready(`http://127.0.0.1:${port}/web/api/health`),ready(`${debug}/json/version`)]);
  ({p,close} = await attach(debug));
  const clock = CDP_ADDRESS ? await measureClock() : null;
  await p.viewport(w,h,touch,dpr);
  // Same shaped link and UI as usual. Change only what the device knows.
  if (metered) await p.send('Page.addScriptToEvaluateOnNewDocument', {
    source:`Object.defineProperty(navigator,'connection',{value:Object.assign(new EventTarget(),{saveData:true})})`,
  });
  await p.send('Page.addScriptToEvaluateOnNewDocument', {source:`(${observe})(${clock?.offset_ms || 0},${!!barCheck})`}); await pair();
  const device = await p.eval('({ua:navigator.userAgent,secure:isSecureContext,videoDecoder:typeof VideoDecoder!=="undefined"})');
  if (peer && !device.secure) throw Error('Device link origin is not a secure context');
  const newButton = `Array.from(document.querySelectorAll('.tb-new-more,.head-new')).find(b=>{const r=b.getBoundingClientRect();return r.width && r.left>=0 && r.right<=innerWidth+1})`;
  await p.waitFor(newButton); await p.eval(`(${newButton}).click()`);
  await p.waitFor(`document.querySelector('.menu-item')`);
  await p.eval(`Array.from(document.querySelectorAll('.menu-item')).find(b=>b.textContent.includes('Web view')).click()`);
  await p.waitFor(`document.querySelector('.wv-input')`);
  if (w>700) await p.key('f','KeyF',1,70);
  let raw;
  if (barCheck) {
    // Keep this assertion independent of unrelated setup timeouts on the
    // map, inner-list or clock fixtures at this bandwidth.
    await sleep(300); await navigate('article?bars'); await waitMark(0x5a9bc1,12000);
    await sleep(350); await drag(550,430); await sleep(1150);
    await phase('bars',async()=>{await drag(170,1550); await sleep(2200);});
    raw=await p.eval('rig');
  } else {
    await sleep(300); await navigate('article'); await waitMark(0x5a9ba1,12000);
    await sleep(1100);
    await waitMark(0x5a9ba1);
    await phase('steady',async()=>{
      const from = byteSample();
      if(touch) await drag(1200,600); else await wheel(24,50,30);
      scrollTraffic = {from,to:byteSample()};
      await sleep(1700);
      if (!await p.eval(`rig.draws.some(d=>d.phase==='steady' && d.marker===0x5a9ba1 && d.scroll>0)`)) throw Error('No article movement');
    });
    if(touch) await phase('flick',async()=>{await drag(120,2300); await sleep(1900);});
    // Warm up on the same finger before flicking, even if the first host picture is slow.
    if(touch) await phase('followed-flick',async()=>{await drag(160,980,1250); await sleep(2200);});
    await phase('wheel',async()=>{await wheel(8,55,60); await sleep(1800);});
    // A tap can miss (especially after motion). Keep the other measurements;
    // the link's changed marker, not successful input dispatch, proves a hit.
    await phase('tap',async()=>{await point(39,59); await waitMark(0x5a9ba9,2000).catch(()=>{});});
    await point(130,57);
    // A mobile field's focus notice can arrive too late to raise the virtual
    // keyboard. This phase measures hardware keys, not keyboard opening time.
    await p.eval(`document.querySelector('.wv-keys').focus({preventScroll:true})`);
    await phase('keys',async()=>{
      for(let i=1;i<=3;i++) {
        await p.key('x','KeyX',0,88);
        // Missing focus is not a latency. Stop counting keys rather than letting
        // a later key satisfy an earlier one or discarding the entire trial.
        if (!await p.waitFor(`rig.draws.at(-1)?.keys===${i}`,2500).then(()=>true,()=>false)) break;
      }
    });
    for(const [name,marker] of [['map',0x5a9ba3],['app',0x5a9ba2]]) {
      await navigate(name); await waitMark(marker); await sleep(300);
      await phase(name,async()=>{
        if(touch) await drag(550,600); else await wheel(8,55,60);
        await sleep(1400);
      });
    }
    await navigate('article?clock'); await waitMark(0x5a9bb1); await sleep(900);
    await phase('clock',()=>sleep(3000));
    if (touch) {
      await navigate('article?bars'); await waitMark(0x5a9bc1); await sleep(350);
      await drag(550,430); await sleep(1150); // Teach the device the document axis and the header.
      await phase('bars',async()=>{
        await drag(550,430); await sleep(950);
      });
      for (const name of ['trusted-list','list-again']) {
        await phase(name,async()=>{await drag(170,1100,0,0.82); await sleep(1700);});
      }
    }
    raw=await p.eval('rig');
    if (!raw.draws.some(d=>d.phase==='steady' && d.marker===0x5a9ba1 && d.scroll>0)) throw Error('No coded scroll');
    if (!raw.draws.some(d=>d.phase==='app' && d.marker===0x5a9ba2 && d.scroll>0)) throw Error('Inner list did not scroll');
    if (!raw.draws.some(d=>d.phase==='map' && d.marker===0x5a9ba3)) throw Error('Map did not repaint');
  }
  device.meteredHints = raw.meteredHints;
  const tile = await rect();
  const stills=[...fs.readFileSync(`${ROOT}/server.log`,'utf8').matchAll(/still picture #(\d+)/g)].map(m=>+m[1]);
  fs.writeFileSync(`${E2E_OUT}/${SCENARIO}-${TRIAL}.json`,JSON.stringify({scenario:SCENARIO,trial:+TRIAL,profile,seconds:(Date.now()-started)/1000,device,clock,bytes,tile,windows,scrollTraffic,stills,raw}));
  if (barCheck) {
    const release = raw.inputs.findLast(i=>i.phase==='bars' && i.type==='pointerup')?.t;
    const flick = raw.bars.filter(b=>b.t>=release && Math.abs(b.shift)>=4);
    const passed = flick.filter(b=>{
      const offset = barCheck==='pin' ? 0 : Math.round(b.shift);
      const start = Math.max(0,54+offset), end = 65+offset;
      const band = end<0 ? b.rows===0 : b.top!=null && Math.abs(b.top-start)<=2 && Math.abs(b.bottom-end)<=2 && Math.abs(b.rows-(end-start+1))<=3;
      return band && b.bodyOK;
    });
    console.log(`Real pixels after slow-phone release (${barCheck}): ${passed.length}/${flick.length} joint, ${flick.filter(b=>b.bodyOK).length} body`);
    assert.ok(flick.length>=8, 'did not observe enough shifted draws after release');
    assert.equal(passed.length,flick.length,'every shifted post-release draw must align both pixel landmarks');
  }
} catch(e) {
  console.error(e.message);
  if(p) console.error(await p.eval(`({canvas:document.querySelector('.wv-canvas')?.getBoundingClientRect().toJSON(),active:document.activeElement?.className,phase:rig.phase,input:rig.inputs.slice(-3),frames:rig.arrivals.length,lastDraw:rig.draws.at(-1),buttons:[...document.querySelectorAll('button')].filter(b=>b.checkVisibility()).map(b=>b.getAttribute('aria-label') || b.title).filter(Boolean).slice(-55)})`).catch(()=>''));
  process.exitCode=1;
} finally { close?.(); closeRelay?.(); closeDoor?.(); server.close(); site.close(); }
// The UI may leave a keep-alive socket open. Both listeners belong to this process.
process.exit(process.exitCode || 0);
