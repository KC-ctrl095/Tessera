// Scroll away in a real streamed turn. The same paragraph must survive layout changes and the final fold.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const t = `document.querySelector('.pane.focused .transcript')`;
// The way back to the live end: one control, whatever the turn is doing.
const away = `!!document.querySelector('.pane.focused :is(.activity-jump, .jump-latest)')`;
const gap = `(${t}.scrollHeight - ${t}.clientHeight - ${t}.scrollTop)`;
const frame = p => p.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
const para = i => `Paragraph ${i}. The parts list has all the repairs in order. ` +
  'The larger drawings are kept in a separate chapter. '.repeat(6) + '\n\n';

async function reading(p, ws, tag, mobile, anchoring, id) {
  const wall = async (phase, opts = {}) => {
    const r = await ws.rpc('mock_live_wall', { phase, ...opts });
    if (r.error) throw new Error(JSON.stringify(r.error));
    return r.result;
  };
  const seeded = await wall('seed', { id, steps: 6, notes: 0, history: 20 });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${seeded.id}', { pane: m.workspace.focused() }))`);
  // Start after the running turn is on the page, not in the middle of loading the
  // chat. Reopening a reply already on the page starts at its end (follow-layout).
  await p.waitFor(`${t}?.querySelector('.turn-fold-now') && document.querySelector('.pane.focused .send-btn.stop') && ${gap} <= 1`);
  await p.eval(`${t}.style.overflowAnchor = '${anchoring}'`);
  check(await p.eval(`getComputedStyle(${t}).overflowAnchor`) === anchoring, `${tag}: native anchoring is ${anchoring}`);
  await wall('say', { text: 'Notes before the next check. '.repeat(135) });
  await wall('step', { n: 3 });
  await wall('answer', { text: Array.from({ length: 36 }, (_, i) => para(i)).join('') });
  await p.waitFor(`${t}.querySelector('.md.streaming')?.textContent.includes('Paragraph 35.')`);
  // A reply longer than its room holds its opening and offers the way to its end
  // (tests/e2e/follow-state.mjs). This suite reads from the live end: take it.
  const toEnd = async () => {
    await p.waitFor(away);
    await p.click('.pane.focused :is(.activity-jump, .jump-latest)');
    await p.waitFor(`!${away} && ${gap} <= 1`);
  };
  await toEnd();
  // Give the test a real spacer to shrink. A negative margin can change the
  // content box without reducing scrolling overflow by the same amount.
  await p.eval(`${t}.querySelector('.transcript-end').style.height = '160px'`);
  await p.waitFor(`${gap} <= 1`);
  const point = await p.eval(`(() => { const b = ${t}.getBoundingClientRect(); return { x: Math.round(b.left+b.width/2), y: Math.round(b.top+40) }; })()`);
  const wheel = dy => p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: dy });

  // A small upward move is still a request to read, not to snap back after a pause. Only the empty
  // foot is out of view then: a way back is offered once there is something to go back to.
  await wheel(-10);
  await sleep(350);
  check(await p.eval(`!${away} && ${gap} >= 8`), `${tag}: a 10px wheel move detaches and stays away`, await p.eval(gap));
  await wheel(2500);
  await p.waitFor(`!${away} && ${gap} <= 1`);
  await sleep(200);

  await p.eval(`(() => {
    const el = ${t}, top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    const w = window.__reading = { writes: [], scrolls: [], released: Infinity, samples: [] };
    Object.defineProperty(el, 'scrollTop', { get: () => top.get.call(el), set: value => {
      w.writes.push(performance.now()); top.set.call(el, value);
    } });
    el.addEventListener('scroll', () => w.scrolls.push({ at: performance.now(), top: el.scrollTop }), { passive: true });
  })()`);
  if (mobile) {
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    for (let i = 1; i <= 5; i++) {
      await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x, y: point.y + i * 32 }] });
      await sleep(8);
    }
    await p.eval('__reading.released = performance.now()');
    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await wall('answer', { text: Array.from({ length: 5 }, (_, i) => para(36 + i)).join('') });
    await sleep(1050);
    const fling = await p.eval(`(() => { const w = __reading;
      const coast = w.scrolls.filter(s => s.at > w.released);
      return { coast: coast.length, writes: w.writes.filter(at => at <= (coast.at(-1)?.at ?? w.released)).length };
    })()`);
    check(fling.coast >= 2 && !fling.writes, `${tag}: no app scroll writes during the drag or native coast`, fling);
    // (A throw can go on for about as long as that. What is read is only chosen once it is over, lib/follow.ts SETTLE_MS.)
    await p.waitFor(`performance.now() - (__reading.scrolls.at(-1)?.at ?? 0) > 300`);
  } else {
    await wheel(-500);
    await sleep(250);
  }
  check(await p.eval(away), `${tag}: scrolling up offers Jump to live`);

  // Mark the paragraph at the reading point, not the scrollTop (which must change when earlier rows resize).
  const reading = await p.eval(`(() => {
    const w = __reading, el = ${t}, b = el.getBoundingClientRect();
    const paragraphs = [...el.querySelectorAll('.md.streaming p')];
    const marker = paragraphs.find(p => p.getBoundingClientRect().bottom > b.top + ${mobile ? 1 : 40});
    if (!marker) return null;
    w.marker = marker;
    w.at = marker.getBoundingClientRect().top;
    w.sample = () => w.samples.push(marker.isConnected ? marker.getBoundingClientRect().top - w.at : null);
    // Every frame as it is painted: after the page's layout observers and its correction. (A timer in each frame also
    // read what was changed between the frame and the timer, which nobody ever sees.)
    __paints(() => { if (!w.stop) w.sample(); return w.stop; });
    return { at: w.at, name: marker.textContent.split('.')[0], top: el.scrollTop };
  })()`);
  if (!reading) throw new Error(`${tag}: no reading paragraph visible`);
  const measure = async label => {
    await frame(p);
    const result = await p.eval(`(() => { const w = __reading;
      return { count: w.samples.length, lost: w.samples.includes(null), worst: Math.max(0, ...w.samples.map(Math.abs)),
        now: w.marker.getBoundingClientRect().top - w.at, top: ${t}.scrollTop };
    })()`);
    check(result.count > 0 && !result.lost && result.worst <= 1, `${tag}: ${label} (${result.worst.toFixed(2)}px max)`, { reading, result });
    await p.eval('__reading.samples.length = 0');
  };

  // Resize above and below in one frame, leaving the total height exactly unchanged.
  const heights = await p.eval(`(() => {
    const el = ${t}, md = el.querySelector('.md.streaming'), end = el.querySelector('.transcript-end');
    const before = el.scrollHeight;
    md.style.paddingTop = '128px'; end.style.height = '32px';
    return [before, el.scrollHeight];
  })()`);
  check(heights[0] === heights[1], `${tag}: the opposite size changes left the scroll range unchanged`, heights);
  await measure('a same-height layout change holds the paragraph');
  for (let i = 41; i < 49; i++) {
    await wall('answer', { text: para(i) });
    await frame(p);
  }
  await measure('more streamed paragraphs hold the reading position');
  const beforeFold = await p.eval(`__reading.marker.getBoundingClientRect().top + ${t}.scrollTop`);
  await wall('finish');
  await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop') && document.querySelector('.pane.focused .jump-latest')`);
  await sleep(420);
  const afterFold = await p.eval(`__reading.marker.getBoundingClientRect().top + ${t}.scrollTop`);
  check(Math.abs(beforeFold - afterFold) < 1, `${tag}: finishing the turn leaves the content above the paragraph in place`, { beforeFold, afterFold });
  await measure('the paragraph holds through the final fold and remains still');
  // Saving the answer no longer evicts old rows. Collapse the space above it ourselves
  // to exercise the same large change without relying on history disappearing.
  await p.eval(`__reading.marker.closest('.md').style.paddingTop = ''`);
  await measure('the paragraph holds when the space above it collapses');
  const collapsed = await p.eval(`__reading.marker.getBoundingClientRect().top + ${t}.scrollTop`);
  check(afterFold - collapsed > 100, `${tag}: more than 100px really collapsed above the paragraph`, { afterFold, collapsed });
  await p.eval('__reading.stop = true');
  await p.click('.pane.focused .jump-latest');
  await p.waitFor(`${gap} <= 1 && !document.querySelector('.pane.focused .jump-latest')`);
  await ws.rpc('mock_stream_delta', { session_id: id, text: para(1).repeat(20) });
  await p.waitFor(`${t}.querySelector('.md.streaming')`);
  await toEnd();
  await wheel(-450);
  await p.waitFor(away);
  await wheel(2500);
  await p.waitFor(`!${away} && ${gap} <= 1`);
  await ws.rpc('mock_stream_delta', { session_id: id, text: para(2).repeat(10) });
  await p.waitFor(`${t}.querySelector('.md.streaming')?.textContent.includes('Paragraph 2.') && ${gap} <= 1 && !${away}`);
  check(true, `${tag}: Jump to latest and scrolling to the bottom both restore follow`);
  await ws.rpc('mock_stream_delta', { session_id: id, finish: true });
  // Reading further up, the keyboard goes to a control at the end: the page shows it, and stays there
  // when the way back leaves and gives its band back to the page.
  await p.waitFor(`!document.querySelector('.pane.focused .send-btn.stop')`);
  await wheel(-900);
  await p.waitFor(away);
  await sleep(300);
  const focused = await p.eval(`(async () => {
    const b = [...${t}.querySelectorAll('button')].filter(e => e.getClientRects().length && getComputedStyle(e).visibility === 'visible').at(-1);
    const at = () => { const r = b.getBoundingClientRect(), v = ${t}.parentElement.getBoundingClientRect(); return { top: Math.round(r.top - v.top), under: Math.round(v.bottom - r.bottom), wayBack: ${away} }; };
    const out = { control: b.getAttribute('aria-label') || b.textContent, before: at() };
    b.focus();
    await new Promise(r => setTimeout(r, 600));
    return { ...out, after: at() };
  })()`);
  check(focused.before.under < 0 && focused.after.top >= 0 && focused.after.under >= 0 && !focused.after.wayBack, `${tag}: the keyboard's way to a control at the end is not taken back`, focused);
}

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const ws = await wsClient('Follow reading fixture');
  for (const [name, width, height, mobile, scale, theme] of [
    ['desktop', 1440, 900, false, 1, 'light'], ['phone', 412, 915, true, 2, 'dark'], ['cover', 344, 882, true, 2, 'light'],
  ]) {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) continue;
    const p = await device();
    try {
      await p.viewport(width, height, mobile, scale);
      await signIn(p, `Reading ${name}`);
      await p.theme(theme);
      for (const mode of ['none', 'auto']) await reading(p, ws, `${name}, anchor ${mode}`, mobile, mode, `ses_reading_${name}_${mode}`);
      check(!p.errors.length, `${name}: no page errors`, p.errors);
    } finally { await p.close(); }
  }
  ws.close();
  finish();
});
