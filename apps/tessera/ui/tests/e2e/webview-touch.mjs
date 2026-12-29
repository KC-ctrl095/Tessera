// Drive the real tile against a delayed pretend page. Read what was drawn,
// including the frame's own scroll position, rather than a requested offset.
import fs from "node:fs";
import { MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const CHAT = "ses_7d3a91e5c4b2";
const PAGE = "https://example.com/scroll?scroll-demo=150";
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const touch = (p, type, ...xy) => p.send("Input.dispatchTouchEvent", { type, touchPoints: xy.map(([x, y], id) => ({ x, y, id })) });
const wheel = (p, x, y, dx, dy) => p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: dx, deltaY: dy });
const stats = async () => (await fetch(`${MOCK}/__mock/browser`)).json();
const resetLog = () => mock("/__mock/browser/reset");
const median = (ns) => [...ns].sort((a, b) => a - b)[Math.floor(ns.length / 2)];

async function setup(w, h, mobile) {
  await mock("/__mock/reset");
  await mock("/__mock/mosaics/reset");
  const p = await device();
  await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
  await signIn(p, `Scroll ${w}`);
  await ws(p, `m.openSession('${CHAT}', { pane: m.workspace.focused() })`);
  const board = await mock("/__mock/board", { session_id: CHAT, kind: "url", content: { type: "url", url: PAGE }, ask: false });
  // (On a phone it stays in the chat until somebody opens it.)
  if (Math.min(w, h) < 500) await sleep(600), await ws(p, `m.openBoard('${board.id}')`);
  await p.waitFor(`__mod('lib/workspace.ts').then(m => m.paneShowingBoard('${board.id}'))`, 8000);
  await ws(p, `const target = m.paneShowingBoard('${board.id}'); m.focusPane(target); for (const id of m.workspace.order()) if (id !== target) m.closePane(id)`);
  await p.waitFor(`document.querySelector('.wv-canvas.shown')`, 8000);
  await sleep(350);
  const r = await p.eval(`(() => {
    const c = document.querySelector('.wv-canvas.shown'), r = c.getBoundingClientRect();
    const sample = document.createElement('canvas'); sample.width = sample.height = 1;
    const ctx = sample.getContext('2d', { willReadFrequently: true });
    const trace = window.scrollTrace = { frames: [], events: [], bars: [] };
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    const positions = new WeakMap();
    CanvasRenderingContext2D.prototype.drawImage = function(source, x, y, w, h) {
      const result = draw.apply(this, arguments);
      if (this.canvas !== c) return result;
      if (arguments.length === 9) {
        const [, , srcY, , srcH, , dstY, , dstH] = arguments;
        trace.bars.push({ top: dstY === 0, before: srcY === 0 ? 0 : c.height - dstH, dstY, dstH, srcH, shift: trace.frames.at(-1)?.sy });
        return result;
      }
      if (arguments.length !== 5) return result;
      let pos = positions.get(source);
      if (!pos) {
        draw.call(ctx, source, 0, 0, 1, 1, 0, 0, 1, 1);
        const [px, low, high] = ctx.getImageData(0, 0, 1, 1).data;
        positions.set(source, pos = { x: px, y: low + high * 256 });
      }
      const t = performance.now();
      const sx = x * c.clientWidth / w, sy = y * c.clientHeight / h;
      trace.frames.push({ t, x: pos.x - sx, y: pos.y - sy, hostY: pos.y, sy });
      return result;
    };
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) c.addEventListener(type, e => {
      const t = performance.now();
      if (trace.strip && type === 'pointermove' && !trace.events.some(e => e.type === 'pointermove')) {
        for (const [i, dt] of [0, 45, 95, 155, 225, 290].entries()) setTimeout(() => {
          const ctx2 = trace.strip.getContext('2d');
          draw.call(ctx2, c, i * 160, 20, 156, 310);
          ctx2.fillText(Math.round(performance.now() - t) + ' ms', i * 160 + 5, 14);
        }, dt);
      }
      trace.events.push({ type, t, x: e.clientX, y: e.clientY, dy: e.deltaY, sy: trace.frames.at(-1)?.sy ?? 0 });
    }, true);
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  const point = (x, y) => [Math.round(r.x + r.w * x), Math.round(r.y + r.h * y)];
  const reset = () => p.eval(`scrollTrace.events = []; scrollTrace.frames = []; scrollTrace.bars = []; true`);
  const read = () => p.eval(`({ events: scrollTrace.events, frames: scrollTrace.frames, bars: scrollTrace.bars })`);
  const reload = async (url = PAGE) => {
    await p.eval(`__mod('lib/browserView.ts').then(m => m.nav('${board.id}', { type: 'go', url: '${url}' }))`);
    await sleep(440);
  };
  return { p, r, board, point, reset, read, reload };
}

// CDP can defer or combine rapid touch events on a busy runner. For the timed
// cases, dispatch the exact sequence in the page, keeping real CDP touches for
// the steady drag, taps, pinch, hold and edge swipe.
function timedDrag(p, x, y, n, step, pause) {
  return p.eval(`new Promise(resolve => {
    const canvas = document.querySelector('.wv-canvas.shown');
    const send = (type, y) => canvas.dispatchEvent(new PointerEvent(type, {
      pointerId: 101, pointerType: 'touch', isPrimary: true, clientX: ${x}, clientY: y,
      bubbles: true, cancelable: true,
    }));
    canvas.setPointerCapture = () => {};
    send('pointerdown', ${y});
    delete canvas.setPointerCapture;
    let i = 0;
    const move = () => {
      send('pointermove', ${y} - ++i * ${step});
      if (i < ${n}) setTimeout(move, ${pause});
      else { send('pointerup', ${y} - i * ${step}); resolve(true); }
    };
    setTimeout(move, ${pause});
  })`);
}

async function drag(p, x, y, n, step, pause) {
  await touch(p, "touchStart", [x, y]);
  for (let i = 1; i <= n; i++) {
    await touch(p, "touchMove", [x, y - i * step]);
    if (i < n) await sleep(pause);
  }
}

run(async () => {
  for (const [name, w, h] of [["phone", 412, 915], ["cover", 344, 882], ["fold", 840, 900]]) {
    const { p, r, board, point, reset, read, reload } = await setup(w, h, true);
    const [x, y] = point(0.42, 0.72);
    if (name === "phone") await p.eval(`scrollTrace.strip = Object.assign(document.createElement('canvas'), { width: 960, height: 332 }); true`);
    await drag(p, x, y, 26, 9, 16);
    // End the steady drag without speed; this also checks eventual rest.
    await sleep(120);
    await touch(p, "touchEnd");
    await sleep(550);
    const steady = await read();
    const moves = steady.events.filter(e => e.type === "pointermove");
    const first = steady.frames.find(f => f.t >= moves[0].t && f.y > 1);
    const delay = first ? first.t - moves[0].t : Infinity;
    const trails = steady.frames.filter(f => f.t >= moves[0].t && f.t <= moves.at(-1).t).map(f => {
      const move = moves.findLast(e => e.t <= f.t);
      return Math.abs(y - move.y - f.y);
    });
    const jumps = steady.frames.slice(1).map((f, i) => Math.abs(f.y - steady.frames[i].y));
    const steadySummary = { ms: Math.round(delay), median: median(trails), maxJump: Math.max(...jumps), final: steady.frames.at(-1)?.y };
    console.log(name, "steady drag", steadySummary);
    if (name === "phone") {
      const strip = await p.eval(`(() => { const url = scrollTrace.strip.toDataURL(); delete scrollTrace.strip; return url.split(',')[1]; })()`);
      fs.mkdirSync(SHOTS, { recursive: true });
      fs.writeFileSync(`${SHOTS}/scroll-strip.png`, Buffer.from(strip, "base64"));
    }
    if (process.env.TOUCH_CAPTURE_ONLY) { await p.close(); break; }
    check(delay < 40 && first.hostY === 0, `${name}: the first move draws before the host answers`, steadySummary);
    check(median(trails) <= 18 && Math.max(...jumps) <= 25 && Math.abs(steadySummary.final - 234) <= 1, `${name}: the finger leads by only a little and pictures settle without a jump`, steadySummary);

    await reset();
    await resetLog();
    // Lift before the first drag picture can arrive (150 ms).
    await timedDrag(p, x, y, 5, 19, 18);
    await sleep(920);
    const flick = await read();
    const end = flick.events.find(e => e.type === "pointerup").t;
    const release = flick.frames.findLast(f => f.t <= end)?.y ?? flick.frames[0]?.y;
    const after = flick.frames.filter(f => f.t > end);
    const top = Math.max(...flick.frames.map(f => f.y));
    const jump = Math.max(...after.slice(1).map((f, i) => Math.abs(f.y - after[i].y)));
    check(flick.frames.findLast(f => f.t <= end)?.hostY === 234, `${name}: this flick lifts before a new drag picture arrives`);
    check(after.some(f => f.t <= end + 125 && f.y - release > 24) && Math.abs(top - 420) <= 1 && Math.abs(after.at(-1)?.y - 420) <= 1 && jump <= 25,
      `${name}: a flick glides after release and stops at the page end`, { release, top, last: after.at(-1), jump });
    const wire = (await stats()).log.filter(l => l.board_id === board.id).map(l => l.event);
    const settled = wire.find(e => e?.type === "touch_settle");
    const step = wire.findLast(e => e?.type === "scroll_step");
    check(settled && step?.gesture === settled.gesture && step.position === 420 && after.at(-1)?.hostY === 420,
      `${name}: only the device drives the trusted quick flick and both stop at the same pixel`, { settled, step });
    await reset();
    await drag(p, x, y, 4, 30, 15);
    await touch(p, "touchEnd");
    await sleep(350);
    check(!(await read()).frames.some(f => Math.abs(f.y - 420) > 1), `${name}: pushing past the end doesn't move the picture`);

    if (name === "phone") {
      await reload();
      const [mx, my] = point(0.84, 0.69);
      const miss = async () => {
        await reset();
        await timedDrag(p, mx, my, 11, 14, 18);
        await sleep(400);
        const { frames, events } = await read();
        const first = frames.findIndex(f => f.y > 1);
        const rest = first >= 0 ? frames.slice(first + 1).find(f => f.y <= 1) : undefined;
        return { max: Math.max(0, ...frames.map(f => f.y)), restMs: rest?.t - events.find(e => e.type === "pointermove")?.t, rest: frames.at(-1)?.y ?? 0 };
      };
      const wrong = await miss();
      const again = await miss();
      check(wrong.max >= 4 && wrong.max <= 57 && wrong.rest < 1 && wrong.restMs <= 410, "a wrong guess nudges and returns quietly", wrong);
      const missWire = (await stats()).log.filter(l => l.board_id === board.id).map(l => l.event);
      check(missWire.at(-1)?.type === "touch" && missWire.at(-1)?.kind === "end", "an unconfirmed drag still sends the ordinary touch end");
      check(again.max <= 1, "the same spot does not guess again", again);
      await reload(PAGE + "&new=1");
      check((await miss()).max > 4, "navigation clears the remembered spot");

      // Scroll the document once, then touch the nested list. Its pictures
      // echo the moves but leave the document at the trained position.
      await reload(PAGE + "&list=1");
      await drag(p, x, y, 6, 8, 24);
      await sleep(130);
      await touch(p, "touchEnd");
      await sleep(320);
      const hostBefore = (await read()).frames.at(-1)?.hostY;
      await resetLog();
      await reset();
      await timedDrag(p, mx, my, 5, 19, 18);
      await sleep(650);
      const nested = await read();
      const speculative = (await stats()).log.filter(l => l.board_id === board.id).map(l => l.event);
      check(speculative.some(e => e?.type === 'touch_settle') && !speculative.some(e => e?.type === 'scroll_step') &&
        nested.frames.some(f => f.y > hostBefore + 20) && nested.frames.at(-1)?.y === hostBefore &&
        nested.frames.every(f => f.hostY === hostBefore), "a trusted list flick is rolled back without moving the host document");
      await resetLog();
      await reset();
      await timedDrag(p, mx, my, 5, 19, 18);
      await sleep(370);
      const retry = (await stats()).log.filter(l => l.board_id === board.id).map(l => l.event);
      check(retry.at(-1)?.type === 'touch' && retry.at(-1)?.kind === 'end' && (await read()).frames.every(f => f.y === hostBefore),
        "the next flick at the missed spot is left to the page");

      await reload(PAGE + "&tap=1");
      await resetLog();
      await reset();
      await p.eval(`(() => {
        const c = document.querySelector('.wv-canvas.shown');
        c.dispatchEvent(new WheelEvent('wheel', { clientX: ${x}, clientY: ${y}, deltaY: 96, bubbles: true, cancelable: true }));
      })()`);
      await p.waitFor(`scrollTrace.frames.some(f => f.sy < -3)`, 2000);
      await touch(p, "touchStart", [x, y]);
      await touch(p, "touchEnd");
      const mark = await p.eval(`!!document.querySelector('.wv-tap-mark')`);
      await sleep(310);
      const hit = (await stats()).log.find(l => l.board_id === board.id && l.event?.kind === "start")?.event.points[0];
      check(mark && !(await p.eval(`!!document.querySelector('.wv-tap-mark')`)), "touch taps leave a very short mark");
      const shifted = (await read()).events.find(e => e.type === "pointerdown")?.sy;
      check(hit && shifted < -2 && Math.abs(hit.y - (y - r.y - shifted)) <= 2, "a tap uses the shifted picture's point", { hit, shifted, y: y - r.y });

      await resetLog();
      await touch(p, "touchStart", [x, y], [x + 55, y]);
      await touch(p, "touchMove", [x - 38, y], [x + 100, y]);
      await touch(p, "touchEnd");
      await sleep(320);
      check((await stats()).log.some(l => l.nav?.type === "zoom" && l.nav.factor > 1.2), "a second finger cancels the scroll and zooms the page");
      await touch(p, "touchStart", [x, y]);
      await sleep(650);
      await touch(p, "touchEnd");
      check((await stats()).log.some(l => l.page?.type === "context" && l.page.select_word), "a long press still selects a word");
      await p.key("Escape");
      const [ex, ey] = point(0.02, 0.55);
      await touch(p, "touchStart", [ex, ey]);
      await touch(p, "touchMove", [ex + 26, ey]);
      await touch(p, "touchMove", [ex + 110, ey]);
      await touch(p, "touchEnd");
      await sleep(450);
      check((await stats()).log.some(l => l.nav?.type === "back"), "the left-edge swipe still goes Back");
    }
    check(!p.errors.length, `${name}: no script errors`, p.errors);
    await p.close();
  }

  if (!process.env.TOUCH_CAPTURE_ONLY) {
    const { p, point, read, reset, reload, board } = await setup(1280, 800, false);
    const [x, y] = point(0.45, 0.65);
    await wheel(p, x, y, 0, 90);
    await sleep(360);
    let trace = await read();
    const first = trace.frames.find(f => f.y > 1);
    check(first && first.hostY === 0 && first.t - trace.events.find(e => e.type === "wheel").t < 40 && Math.abs(trace.frames.at(-1)?.y - 90) <= 1,
      "desktop: the wheel moves at once and settles to the host", { first, event: trace.events[0], last: trace.frames.at(-1) });
    await reset();
    await wheel(p, x, y, 100, 0);
    await sleep(380);
    trace = await read();
    check(trace.frames.some(f => f.x > 1 && f.t - trace.events.find(e => e.type === "wheel").t < 40) && Math.abs(trace.frames.at(-1)?.x - 100) <= 1, "desktop: a clearly sideways wheel moves at once too");
    await resetLog();
    // Hold animation frames and send a burst. The first input must leave in
    // this turn; the last move must leave ahead of the release.
    const wire = await p.eval(`Promise.all([__mod('lib/browserView.ts'), __mod('lib/backend.ts')]).then(([view,{backend}]) => {
      const call = backend.call.bind(backend), raf = window.requestAnimationFrame;
      const sent = [];
      window.requestAnimationFrame = () => 0;
      backend.call = req => { if (req.method === 'browser_input') sent.push(req.params.event); return call(req); };
      const w = { type: 'mouse', kind: 'wheel', x: 125, y: 225, dx: 0, dy: 1, button: 'none', clicks: 0, modifiers: 0 };
      for (let i = 0; i < 24; i++) view.input('${board.id}', w);
      const first = sent.length;
      view.input('${board.id}', { ...w, dy: 0, kind: 'up', button: 'left' });
      window.requestAnimationFrame = raf;
      backend.call = call;
      return { first, kinds: sent.map(e => e.kind), deltas: sent.map(e => e.dy) };
    })`);
    await sleep(100);
    const received = (await stats()).log.filter(l => l.event).map(l => l.event.kind);
    check(wire.first === 1 && wire.deltas.join(',') === '1,23,0' && received.join(',') === 'wheel,wheel,up',
      "the first input leaves without an animation frame and repeats fold before release", { wire, received });
    await p.mouse(x, y);
    check(!(await p.eval(`!!document.querySelector('.wv-tap-mark')`)), "mouse clicks do not show the tap mark");
    await reload(PAGE + "&fixed-bars=1");
    await reset();
    await p.eval(`new Promise(resolve => {
      const c = document.querySelector('.wv-canvas.shown');
      let n = 0;
      const wheel = () => {
        c.dispatchEvent(new WheelEvent('wheel', {clientX: ${x}, clientY: ${y}, deltaY: 16, bubbles: true, cancelable: true}));
        if (++n < 17) setTimeout(wheel, 28); else resolve(true);
      };
      wheel();
    })`);
    await sleep(500);
    trace = await read();
    check(trace.frames.some(f => f.sy < -3) && trace.frames.at(-1)?.hostY === 272 && !trace.bars.length,
      "desktop: the whole picture moves without pinning or cropping either bar", { bars: trace.bars.length, last: trace.frames.at(-1) });
    await reload(PAGE + "&fresh=1");
    await reset();
    await wheel(p, x, y, 28, 0);
    await sleep(300);
    check(!(await read()).bars.length, "navigation forgets the fixed bars");
    // The right-hand pane consumes the wheel. Report a viewport-sized
    // document, as on a map or a page with its own inner scrolling list.
    await p.eval(`__mod('lib/backend.ts').then(({backend}) => {
      const emit = backend.events.emit.bind(backend.events);
      backend.events.emit = e => emit(e.type === 'browser_frame' && e.board_id === '${board.id}'
        ? {...e, page_w:e.width, page_h:e.height} : e);
    })`);
    await reload(PAGE + "&inner=1");
    await reset();
    await wheel(p, ...point(0.86, 0.65), 0, 90);
    await sleep(400);
    trace = await read();
    check(trace.events.some(e => e.type === 'wheel') && trace.frames.length > 0 &&
      trace.frames.every(f => f.hostY === 0 && f.sy === 0) && !trace.bars.length,
      "desktop: no picture shifts on a document that cannot scroll", trace);
    check(!p.errors.length, "desktop: no script errors", p.errors);
    await p.close();
  }
  finish();
});
