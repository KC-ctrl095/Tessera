// A real VP8 decoder draws in the tile. A bad chunk returns the tile to pictures.
import { MOCK, check, device, finish, mock, run, signIn, wsClient } from "./cdp.mjs";

run(async () => {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const probe = await wsClient("probe");
  const p = await device();
  await p.viewport(1100, 800);
  await signIn(p, "Desktop");
  await p.eval(`__mod('lib/backend.ts').then(({backend}) => {
    Object.defineProperty(navigator, 'connection', {value: Object.assign(new EventTarget(), { effectiveType: '2g' })});
    window.tesseraNetworkCost = { postMessage() {} };
    window.hints = [];
    const call = backend.call.bind(backend);
    backend.call = (req, ...args) => {
      if (req.method === 'browser_attach') hints.push('metered' in req.params ? req.params.metered : 'absent');
      return call(req, ...args);
    };
  })`);
  const sid = "ses_7d3a91e5c4b2";
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${sid}', { pane: m.workspace.focused() }))`);
  await p.click(".topbar .tb-new-more");
  await p.clickText(".menu-item", "Web view");
  await p.waitFor(`document.activeElement?.matches('.wv-input')`, 4000);
  await p.type("example.com");
  await p.key("Enter", "Enter");
  await p.waitFor(`document.querySelector('.wv-canvas.shown')`, 8000);
  const board = (await probe.rpc("list_boards", { session_id: sid })).result.find(b => b.content.type === "url");
  check(await p.eval(`hints.length > 0 && hints.every(h => h === 'absent')`), "slow speed alone says nothing about cost");
  async function change(js, expected, label) {
    const n = await p.eval(`hints.length`);
    await p.eval(js);
    await p.waitFor(`hints.length > ${n} && hints.at(-1) === ${JSON.stringify(expected)}`, 3000);
    check(await p.eval(`!!document.querySelector('.wv-canvas.shown')`), label);
  }
  const radio = (type) => `Object.assign(navigator.connection,{type:'${type}'}).dispatchEvent(new Event('change'))`;
  await change(radio('cellular'), true, 'a live view on cellular requests less data');
  await change(radio('wifi'), 'absent', 'Wi-Fi clears the hint without a reload');
  await change(`tesseraNetworkCost.onmessage({data:'true'})`, true, 'Android recognizes metered Wi-Fi');
  await change(`tesseraNetworkCost.onmessage({data:'false'})`, 'absent', 'Android can clear the hint');
  await change(`Object.assign(navigator.connection,{saveData:true}).dispatchEvent(new Event('change'))`, true, 'data saver also requests less data');
  const frames = await p.eval(`(async () => {
    const canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 48;
    const ctx = canvas.getContext('2d');
    const paint = color => {ctx.fillStyle=color; ctx.fillRect(0,0,64,48);};
    const pack = (mime,data,key) => ({mime,data,key,width:64,height:48});
    paint('#ffffff');
    const jpeg = pack('image/jpeg',canvas.toDataURL('image/jpeg').split(',')[1],false);
    const frame = [];
    const enc = new VideoEncoder({output(chunk) {
      const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes);
      frame.push(pack('video/vp8',btoa(String.fromCharCode(...bytes)),chunk.type==='key'));
    },error(err) { throw err; }});
    enc.configure({codec:'vp8',width:64,height:48,bitrate:300000,latencyMode:'realtime'});
    for (const [i,col] of ['#00ff00','#ff00ff'].entries()) {
      paint(col); const f=new VideoFrame(canvas,{timestamp:33333*i}); enc.encode(f,{keyFrame:i===0}); f.close();
    }
    await enc.flush(); enc.close();
    paint('#ff4500');
    const still = pack('image/webp',canvas.toDataURL('image/webp').split(',')[1],false);
    return {frame, still, jpeg};
  })()`);
  const set = async (frames) => {
    const r = await fetch(`${MOCK}/__mock/browser/frames?board=${board.id}`, {method:"POST",body:JSON.stringify(frames)});
    check(r.ok, "the mock accepted the next pictures");
  };
  // The tile fits short frames to its width. Sample within the picture,
  // not in the blank area below it on a tall tile.
  const pixel = `(() => { const c=document.querySelector('.wv-canvas');
    return Array.from(c.getContext('2d').getImageData(c.width>>1,Math.min(c.width,c.height)>>2,1,1).data); })()`;
  const original = await p.eval(pixel);
  const expect = async (test, label) => {
    const drawn = `((p) => ${test})(${pixel})`;
    await p.waitFor(drawn, 6000).catch(async (err) => {
      throw new Error(`${label}. Canvas pixel ${await p.eval(pixel)}. ${err.message}`);
    });
    check(await p.eval(drawn), label);
  };
  check(frames.frame[0].key && !frames.frame[1].key, "the fixture contains a VP8 key and delta");
  await set(frames.frame);
  await expect("p[0]>200 && p[1]<50 && p[2]>200", "the tile draws the VP8 delta");
  await set([frames.still]);
  await expect("p[0]>200 && p[1]>30 && p[1]<100 && p[2]<50", "the WebP still replaces the video picture");
  await set([frames.jpeg]);
  await expect("p[0]>240 && p[1]>240 && p[2]>240", "the tile still draws JPEG");
  await set([frames.frame[0]]);
  await expect("p[0]<50 && p[1]>200 && p[2]<50", "a VP8 key starts the picture again");
  await set([{ ...frames.frame[0], data: "AA==" }]);
  await p.waitFor(`__mod('lib/browserPicture.ts').then(m => m.takesVideo().then(takes => !takes))`, 7000);
  await expect(`p.join(',') === '${original.join(',')}'`, "a failed decoder re-attaches and draws the original fallback picture");
  check(await p.eval(`hints.at(-1) === true`), 'decoder fallback keeps the hint');
  finish();
});
