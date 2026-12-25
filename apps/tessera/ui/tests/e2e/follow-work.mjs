// A reader a little above the live end opens the running turn by its line: the line gives way upward only as far as its
// newest rows need, never past the top of the view, goes on so as steps come, and stays where it is when it closes.
// This turn started before the loaded page, so it has no plan: its disclosure is the one line at its head.
import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const T = '.pane.focused .transcript';
const line = `${T} .item-fold .work-head`;
const wall = body => mock('/__mock/live-wall', body);
const measure = p => p.eval(`(() => {
  const t = document.querySelector('${T}'), h = document.querySelector('${line}');
  const r = t.getBoundingClientRect(), b = h.getBoundingClientRect(), last = [...t.querySelectorAll('.work-history')].at(-1);
  return { x: b.x + b.width/2, y: b.y + b.height/2, right: r.right, at: b.y-r.y, height: t.clientHeight,
    top: t.scrollTop, gap: t.scrollHeight-t.scrollTop-t.clientHeight, open: h.ariaExpanded === 'true',
    below: last ? last.getBoundingClientRect().bottom - r.bottom : null,
    way: !!document.querySelector('.pane.focused .jump-latest'), ground: getComputedStyle(h).backgroundColor };
})()`);
/** Opened: its newest row is in view, or the line is as high up as it ever goes. */
const newest = s => s.at >= 15 && (s.below <= 1 || Math.abs(s.at - 16) <= 1);

run(async () => {
  for (const [name, w, h, mobile] of [['desktop', 1440, 900, false], ['cover', 344, 882, true], ['fold', 841, 701, true]]) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device();
    try {
      await p.viewport(w, h, mobile, mobile ? 2.625 : 1);
      await signIn(p, `Reading work ${name}`);
      for (const margin of [true, false]) {
        const tag = `${name} ${margin ? 'margin' : 'note'}`;
        // More than one page of rows. Another note pushes the oldest row out of the DOM.
        const seed = await wall({ phase: 'seed', id: `ses_work_${name}_${+margin}`, history: 25, steps: 38, notes: 2 });
        await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${seed.id}', { pane: m.workspace.focused() }))`);
        await p.waitFor(`document.querySelector('${line}') && document.querySelector('${T} .turn-fold-now')`);
        await p.eval('document.fonts.ready'); await sleep(500);
        const initial = await measure(p);
        // Only the blank foot of the page goes out of view: there is nothing to go back to.
        await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: margin ? initial.right - 8 : initial.x,
          y: initial.y - 110, deltaX: 0, deltaY: -30 });
        await sleep(350);
        const before = await measure(p);
        const hit = await p.eval(`document.querySelector('${line}').contains(document.elementFromPoint(${before.x}, ${before.y}))`);
        check(hit && !before.way && before.gap > 15 && initial.top - before.top > 15,
          `${tag}: scrolled up from the live end with the heading still in reach`, before);
        // The line in every painted frame, whichever node draws it. A frame without it counts as a move.
        await p.eval(`(() => {
          const t = document.querySelector('${T}');
          const g = window.__work = { samples: 0, moved: 0, back: 0, min: Infinity, missing: 0, from: null };
          let was = ${before.at};
          __paints(() => {
            const h = document.querySelector('${line}');
            if (!h) { g.missing++; return g.stop; }
            const y = h.getBoundingClientRect().top - t.getBoundingClientRect().top;
            g.samples++; g.min = Math.min(g.min, y); g.back = Math.max(g.back, y - was);
            // Pressed to close (and before it is pressed at all) it stays exactly where it is.
            if (g.from != null) g.moved = Math.max(g.moved, Math.abs(y - g.from));
            was = y;
            return g.stop;
          });
          g.from = was;
        })()`);
        const update = async text => {
          await wall({ phase: 'say', text });
          await p.waitFor(`document.querySelector('${T}').textContent.includes('${text}')`);
          await sleep(300);
        };
        if (margin) await update('The first four parts match.');
        const tap = b => mobile ? p.tap(b.x, b.y) : p.mouse(b.x, b.y);
        const at = await measure(p), waited = await p.eval('__work.moved');
        check(waited <= 1 && Math.abs(at.top - before.top) <= 1, `${tag}: what comes meanwhile moves nothing`, { before, at, waited });
        await p.eval('__work.from = null');
        await tap(at); await sleep(420);
        const opened = await measure(p);
        check(opened.open && opened.at <= at.at + 1 && newest(opened) && (!mobile || opened.ground === 'rgba(0, 0, 0, 0)'), `${tag}: opens in place or as far up as its newest rows need, without a stuck touch background`, { at, opened });
        await wall({ phase: 'step', n: 3 });
        await update('An update arrived while reading.');
        const later = await measure(p);
        check(later.open && later.at <= opened.at + 1 && newest(later), `${tag}: goes on so with new steps`, { opened, later });
        // One of its steps is looked at: that one stays where it is while more come. Closed again, the work goes on as before.
        const step = `[...document.querySelectorAll('${T} .work-step .tool-head')].at(-3)`;
        await p.eval(`window.__step = ${step}`);
        await tap(await p.eval(`(() => { const r = __step.getBoundingClientRect(); return { x: r.x + 24, y: r.y + r.height / 2 }; })()`)); await sleep(420);
        const read = await p.eval(`__step.getBoundingClientRect().top`);
        await wall({ phase: 'step', n: 2 }); await sleep(400);
        const reads = await p.eval(`({ top: __step.getBoundingClientRect().top, open: __step.ariaExpanded })`);
        check(reads.open === 'true' && Math.abs(reads.top - read) <= 1, `${tag}: a step opened in it stays where it is read`, { read, reads });
        await p.eval(`__step.click()`); await sleep(420);
        const shut = await measure(p);
        await wall({ phase: 'step', n: 6 }); await sleep(400);
        const after = await measure(p);
        check(after.at <= shut.at + 1 && after.at >= 15 && (shut.below > 1 || newest(after)), `${tag}: …and closed again, the newest rows come into view as before`, { shut, after });
        await p.eval(`__work.from = ${after.at}`);
        await tap(after); await sleep(420);
        const closed = await measure(p);
        const path = await p.eval(`(__work.stop = true, __work)`);
        console.log('WORK_POSITION', tag, JSON.stringify({ positions: [before.at, at.at, opened.at, later.at, after.at, closed.at], ...path }));
        check(!closed.open && path.samples > 20 && !path.missing && path.moved <= 1 && path.back <= 1 && path.min >= 15, `${tag}: it never comes down again or leaves the view, and closes where it is`, path);
      }
      check(!p.errors.length, `${name}: no page errors`, p.errors);
    } finally { await p.close(); }
  }
  finish();
});
