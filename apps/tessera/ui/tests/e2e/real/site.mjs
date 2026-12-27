import http from 'node:http';

// Same words, seeded generator, layout and two coded rows as browser_perf::article.
const words = 'the a server browser frame tile phone tunnel latency pixel quality scroll page render picture network sharp text image video window budget motion still decode canvas device user agent model tool'.split(' ');
let seed = 7n;
function rnd(n) {
  seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1442695040888963407n);
  return Number(seed >> 33n) % n;
}
const word = () => words[rnd(words.length)];
let article = '';
for (let i = 0; i < 60; i++) {
  if (i % 6 === 0) article += `<h2>Section ${i / 6 + 1}: ${word()} ${word()}</h2>`;
  if (i % 9 === 4) article += `<div class=pic style="background:linear-gradient(${rnd(360)}deg,hsl(${rnd(360)},70%,55%),hsl(${rnd(360)},60%,35%))">Figure ${i}</div>`;
  article += `<p>${Array.from({ length: 50 + rnd(60) }, word).join(' ')}. <a href='#'>A link</a> and <b>bold words</b> in a line.</p>`;
}
const page = (kind, bars) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${kind}</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;margin:0;padding:56px 18px 40px;color:#1d1d1f;background:#fff;max-width:760px}
h2{font-size:21px;margin-top:28px}a{color:#0a66c2}.pic{height:180px;border-radius:10px;display:flex;align-items:end;padding:10px;color:#fff;font-weight:600}
#bar{position:fixed;left:0;top:0;display:grid;grid-template-columns:repeat(24,12px);grid-auto-rows:12px;gap:2px;padding:1px;background:#888;z-index:9}
#bar i{background:white}#bar i.k{background:black}#spin{position:fixed;right:12px;top:6px;width:120px;height:16px;background:#eee;overflow:hidden}#spin b{display:block;height:100%;width:30px;background:#0a66c2}
#tap{position:fixed;top:48px;left:16px;background:white}main,footer{position:fixed;inset:80px 0 40px;overflow:auto}footer{inset:auto 0 0;height:40px}.map{touch-action:none;background:#d7e7d9}.marker{position:absolute;top:40%;left:45%}
.bars header{position:fixed;inset:0 0 auto;height:66px;background:#dedede}.landmark{position:absolute;left:24px;width:22px;height:12px;background:#0d87e9}.bars header b{position:absolute;inset:auto 0 0;height:12px;background:repeating-linear-gradient(90deg,#d020a0 0 19px,#632454 19px 38px)}.bars main{inset:80px 0 20px 65%;background:#faf4ec;overscroll-behavior:contain}
</style>${bars ? Array.from({length:96},(_,i)=>`<i class=landmark style="top:${140+i*193}px"></i>`).join('') + '<header><b></b></header>' : ''}<div id=bar></div><div id=spin><b></b></div><a id=tap href='#read'>A link</a><input aria-label='Test field' style='position:fixed;left:90px;top:48px;width:100px'>
${kind === 'app' ? `<main>${article}</main><footer>List footer</footer>` : kind === 'map' ? '<main class=map><b class=marker>Here</b></main>' : '<h1>A long article</h1>' + article + (bars ? `<main>${article}</main>` : '')}
<script>
const bars = ${bars};
if(bars) document.body.className='bars';
const cells = [], list = document.querySelector('main'), marker = document.querySelector('.marker');
for(let i=0;i<72;i++)cells.push(bar.appendChild(document.createElement('i')));
let keys=0; const put=(r,v)=>{for(let b=0;b<24;b++) cells[24*r+b].className=(v>>(23-b))&1?'k':''};
const paint=()=>{put(0,Date.now() & 0xffffff);put(1,(((bars ? Math.round(list.scrollTop/4) : keys) & 255)<<16)|(Math.round((!bars && list ? list.scrollTop : scrollY))&65535));put(2,${{ article: 0x5a9ba1, app: 0x5a9ba2, map: 0x5a9ba3 }[kind]} + (location.hash==='#read'?8:0) + (location.search.includes('clock')?16:0) + (bars?32:0))};
addEventListener('keydown',()=>{keys++;paint()},true); addEventListener('scroll',paint,true); addEventListener('hashchange',paint);
if(marker) for(const type of ['touchstart','touchmove','touchend','wheel']) list.addEventListener(type,e=>{e.preventDefault();marker.style.top=(40+(performance.now()/20)%30)+'%';paint()},{passive:false});
const loop=t=>{paint();spin.firstChild.style.transform='translateX('+((t/8)%120-30)+'px)';requestAnimationFrame(loop)};
if(location.search.includes('clock')) requestAnimationFrame(loop);else paint();
${kind !== 'article' ? `// The first paint can coincide with the old page's idle screencast restart.
// Change only the marker timestamp, before the driver starts input on this page.
setTimeout(paint, 125); setTimeout(paint, 250);` : ''}
</script>`;
export const site = http.createServer((req, res) => {
  const kind = req.url.split('?')[0].slice(1);
  if (!['app', 'map', 'article'].includes(kind)) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(page(kind, kind === 'article' && req.url === '/article?bars'));
});
