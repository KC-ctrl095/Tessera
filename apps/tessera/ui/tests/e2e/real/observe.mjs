// Injected into the device UI only. Never inspect the host tab's DOM. A cached
// picture can be drawn many times: read its tiny strip only once per source.
export function observe(clockOffset = 0, checkBars = false) {
  const log = window.rig = { draws: [], inputs: [], arrivals: [], steps: [], sent: [], phase: 'setup' };
  const now = () => performance.timeOrigin + performance.now();
  const stringify = JSON.stringify;
  JSON.stringify = function (m, ...args) {
    if (m?.method === 'browser_attach') (log.meteredHints ??= []).push(m.params.metered ?? null);
    const e = m?.method === 'browser_input' && m.params?.event;
    if (e && m.params.input_seq !== undefined) log.sent.push({ t: now(), phase: log.phase, seq: m.params.input_seq });
    if (e && (e.type === 'touch_settle' || e.type === 'scroll_step')) {
      log.steps.push({ t: now(), phase: log.phase, ...e });
    }
    return stringify.call(this, m, ...args);
  };
  const parse = JSON.parse;
  JSON.parse = function (...args) {
    const m = parse.apply(this, args), f = m?.event;
    if (f?.type === 'browser_frame') log.arrivals.push({ t: now(), frame: f.frame, inputSeq: f.input_seq, mime: f.mime, w: f.width, h: f.height, scrollY: f.scroll_y, pageW: f.page_w, pageH: f.page_h,
      bytes: f.data.length * 3 / 4 - (f.data.endsWith('==') ? 2 : f.data.endsWith('=') ? 1 : 0), phase: log.phase });
    return m;
  };
  const sources = new WeakMap(), frameFor = new WeakMap();
  const bitmap = window.createImageBitmap;
  window.createImageBitmap = async function (src, ...args) {
    // A still may also be JPEG. Match the blob actually decoded to an arrival,
    // not simply the most recent arrival at draw time (there may be skips).
    const f = src instanceof Blob && log.arrivals.slice(-8).findLast(f => f.bytes === src.size && f.mime === src.type);
    const b = await bitmap.call(this, src, ...args);
    if (f) frameFor.set(b, f);
    return b;
  };
  const videoFor = new Map();
  if (window.EncodedVideoChunk) {
    // The UI uses its picture sequence as the decoder timestamp. Match the
    // actual chunk, not the most recent arrival, as frames can be delayed.
    const Chunk = window.EncodedVideoChunk;
    window.EncodedVideoChunk = class extends Chunk {
      constructor(init) {
        super(init);
        const f = log.arrivals.slice(-12).findLast(f => f.mime === 'video/vp8' && f.bytes === this.byteLength);
        if (f) videoFor.set(this.timestamp, f);
      }
    };
  }
  const sample = document.createElement('canvas'); sample.width = 336; sample.height = 42;
  const ctx = sample.getContext('2d', { willReadFrequently: true });
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  log.bars = [];
  const strip = document.createElement('canvas'); strip.width = 2;
  const barCtx = strip.getContext('2d', { willReadFrequently: true });
  function readBar(canvas, shift, {vh, vw, scroll}, t) {
    // Read after both body and fixed overlays, not the incoming bitmap. The
    // magenta band spans CSS rows 54–65 of the real page's fixed header.
    const sx = canvas.width / vw, sy = canvas.height / vh;
    if (strip.height !== vh) strip.height = vh;
    draw.call(barCtx, canvas, 6*sx, 0, sx, canvas.height, 0, 0, 1, vh);
    draw.call(barCtx, canvas, 32*sx, 0, sx, canvas.height, 1, 0, 1, vh);
    const px = barCtx.getImageData(0,0,2,vh).data;
    const header = [], body = [];
    for (let y=0; y<vh; y++) {
      const i=8*y;
      if (px[i]>130 && px[i+1]<85 && px[i+2]>90) header.push(y);
      if (px[i+4]<58 && px[i+5]>95 && px[i+6]>190) {
        const last = body.at(-1);
        if (last && y-last.end<=1) last.end = y+1; // One row can fall below threshold in a compressed stripe.
        else body.push({start:y,end:y+1});
      }
    }
    // Require a visible body stripe at the translated position, not just a
    // fixed header. Pick a stripe away from clipping at either viewport edge.
    // Intersect the viewport with the translated source. Avoid both the
    // source's header area and the viewport edges, not twice the shift.
    const lo = Math.max(12, 85+shift), hi = Math.min(vh-12, vh-12+shift);
    const first = 140 + 193*Math.max(0,Math.ceil((scroll-shift+lo-140)/193));
    const expected = first - scroll + shift;
    const bodyOK = expected+12 < hi && body.some(b=>Math.abs(b.start-expected)<=3 && Math.abs(b.end-expected-12)<=4);
    log.bars.push({t, shift, top:header[0] ?? null, bottom:header.at(-1) ?? null, rows:header.length, expected, body, bodyOK});
  }
  let serial = 0, painted = 0;
  CanvasRenderingContext2D.prototype.drawImage = function (src, ...a) {
    const ret = draw.call(this, src, ...a);
    if (!this.canvas.classList.contains('wv-canvas') || a.length !== 4) return ret;
    const drawNumber = ++painted;
    const t = now(); let p = sources.get(src);
    if (!p) {
      const w = src.displayWidth || src.width, h = src.displayHeight || src.height;
      const f = frameFor.get(src) ?? videoFor.get(src.timestamp), viewport = f || log.arrivals.at(-1);
      const scale = w / (viewport?.w || this.canvas.clientWidth);
      draw.call(ctx, src, 0, 0, 336 * scale, 42 * scale, 0, 0, 336, 42);
      const rgba = ctx.getImageData(0, 0, 336, 42).data;
      const rows = [0, 0, 0].map((_, r) => {
        let n = 0;
        for (let b = 0; b < 24; b++) n = 2*n + Number(rgba[((7+r*14)*336 + 7+b*14)*4] < 128);
        return n;
      });
      p = { id: ++serial, video: typeof VideoFrame !== 'undefined' && src instanceof VideoFrame, frame: f?.frame, w, h, stamp: rows[0], keys: rows[1] >>> 16, scroll: rows[1] & 65535, marker: rows[2], vh: viewport?.h, vw: viewport?.w, scrollY: f?.scrollY };
      sources.set(src, p);
    }
    const dest = a.length === 8 ? a.slice(4) : a;
    const shift = dest[1] * (p.vh || this.canvas.clientHeight) / (dest[3] || p.h);
    // The bar wraps every 2^24 ms. Decode the nearest signed difference so a
    // sub-ms clock error does not turn a fresh picture into a four-hour-old one.
    const delta = Math.floor(t - clockOffset) - p.stamp;
    log.draws.push({ ...p, t, shift, age: ((delta + 0x800000) & 0xffffff) - 0x800000, phase: log.phase });
    if (checkBars && log.phase === 'bars' && p.marker === 0x5a9bc1 && p.vw && p.vh) queueMicrotask(() => {
      // Another complete repaint in this task can replace the canvas before
      // its pixels are sampled. Do not attribute that image to this draw.
      if (drawNumber === painted) readBar(this.canvas, shift, p, t);
    });
    return ret;
  };
  for (const type of ['pointerdown','pointermove','pointerup','pointercancel','wheel','keydown']) addEventListener(type, e => {
    if (!e.target.closest?.('.wv-canvas,.wv-keys')) return;
    log.inputs.push({ t: now(), type, y: e.clientY, dy: e.deltaY, phase: log.phase });
  }, { capture: true, passive: true });
}
