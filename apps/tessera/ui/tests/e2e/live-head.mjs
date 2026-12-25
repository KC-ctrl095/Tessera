// Geometry of the running turn's line, including when a finger gives it a ground: what the agent does,
// the turn's clock and the arrow while it works, with the latest words under it, and the same line saying
// it worked once finished.
import { fileURLToPath } from 'node:url';
import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const LIVE = '.pane.focused .item-fold .work-head';
const DONE = LIVE;
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => ${js})`);
const wall = body => mock('/__mock/live-wall', body);
/** In a page: where the letters of a row's first words begin. Rows stand close, so their boxes may touch; their letters may not. */
export const LETTERS = `(row => {
  const text = document.createTreeWalker(row, NodeFilter.SHOW_TEXT).nextNode(), area = new Range(), c = document.createElement('canvas').getContext('2d');
  const s = getComputedStyle(text.parentElement);
  area.selectNodeContents(text);
  c.font = s.fontWeight + ' ' + s.fontSize + ' ' + s.fontFamily;
  const m = c.measureText(text.data);
  return area.getBoundingClientRect().top + m.fontBoundingBoxAscent - m.actualBoundingBoxAscent;
})`;
const geometry = (p, state, head) => p.eval(`(() => {
  const h = document.querySelector('${head}'), r = h.getBoundingClientRect();
  const label = h.closest('.pane').querySelector('.turn-fold-now'), words = label;
  const transcript = h.closest('.transcript'), t = transcript.getBoundingClientRect();
  const children = [...h.children].filter(e => e.getClientRects().length);
  // (Of the sign what is painted: there is air on every side of it.)
  const painted = e => { const all = (e.matches('.work-mark') ? [...e.querySelectorAll('svg > *, i')] : [e]).map(x => x.getBoundingClientRect()); return { left: Math.min(...all.map(b => b.left)), top: Math.min(...all.map(b => b.top)), right: Math.max(...all.map(b => b.right)), bottom: Math.max(...all.map(b => b.bottom)) }; };
  const boxes = children.map(painted);
  const contains = boxes.every(b => b.top >= r.top - .5 && b.bottom <= r.bottom + .5 && b.left >= r.left - .5 && b.right <= r.right + .5);
  const readable = children.every(e => e instanceof SVGElement || (e.scrollHeight <= e.clientHeight + 1 && e.scrollWidth <= e.clientWidth + 1));
  const clear = boxes.every((a,i) => boxes.slice(i+1).every(b => Math.min(a.right,b.right) - Math.max(a.left,b.left) < 1 || Math.min(a.bottom,b.bottom) - Math.max(a.top,b.top) < 1));
  // The words under the line: the latest ones, or those of the first row of the opened work.
  const under = ${LETTERS}(h.closest('.item-fold').nextElementSibling);
  const width = h.closest('.pane').getBoundingClientRect().width;
  const one = e => { const range = new Range(); range.selectNodeContents(e); return new Set([...range.getClientRects()].map(x => Math.round(x.top))).size === 1; };
  return { width, height:r.height, contains, readable, clear,
    // Running: the label is the line's own words, on one line within the tile, the clock beside it. Finished: neither is left.
    row: ${state === 'finished'} ? !label && !h.querySelector('.turn-time') : !!h.querySelector('.turn-time') && !!words && h.contains(label) && r.left >= t.left - .5 && r.right <= t.right + .5 && one(words) && getComputedStyle(words).textOverflow === 'ellipsis',
    // One line of words, the same box running and finished: 38 px, or a finger's 44 px on touch screens.
    oneLine: (${state === 'finished'} ? !!h.querySelector('.turn-fold-sum') && one(h.querySelector('.turn-fold-sum')) : true) && Math.abs(r.height - (matchMedia('(pointer: coarse)').matches ? 44 : 38)) < .5,
    under: under - r.bottom, below: under >= r.bottom - .5 };
})()`);

export async function headSizes() {
  for (const split of [false, true]) {
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    if (process.env.HEAD_SHOTS) await p.send('Page.addScriptToEvaluateOnNewDocument', {source: 'Date.now = () => Date.UTC(2026,11,5,18)'});
    await p.viewport(split ? 750 : 344, split ? 832 : 882, true, 2.625);
    await signIn(p, 'Live header');
    if (split) await ws(p, `m.openSession('ses_f01d7e2a9b31', {pane:m.workspace.focused()})`);
    await p.send('DOM.enable'); await p.send('CSS.enable');
    let first = true;
    for (const bot of [false, true]) for (const theme of ['dark','light']) {
      const f = await wall({phase:'seed', id:`ses_header_${+split}_${+bot}_${theme}`, steps:16, notes:2, bot});
      await ws(p, `m.openSession('${f.id}', ${split && first ? '{beside: true}' : '{pane:m.workspace.focused()}'})`);
      if (split && first) {
        await p.waitFor(`document.querySelector('.workspace[data-mode="dual"] ${LIVE}')`);
        // Set the right tile to 370 px without changing the phone's screen size.
        await ws(p, `m.setDualRatio(m.workspace.dualRatio() +
          (document.querySelector('.pane.focused').offsetWidth - 370) / document.querySelector('.workspace').clientWidth)`);
      }
      first = false;
      await p.theme(theme);
      const widths = split ? [750] : [344,360,370,412,1024];
      let head = LIVE;
      for (const state of ['collapsed','opened','finished']) {
        await p.waitFor(`document.querySelector('.pane.focused .turn-fold-now')?.textContent.trim().match(/^(Running date$|Working · )/)`);
        if (state === 'opened') await p.eval(`document.querySelector('${LIVE}').click()`);
        if (state === 'finished') {
          await p.eval(`document.querySelector('${LIVE}').click()`);
          await wall({phase:'finish'});
          await p.waitFor(`document.querySelector('${DONE}') && !document.querySelector('.pane.focused .turn-fold.live')`);
          head = DONE;
        }
        for (const width of widths) {
          const wide = width === 1024;
          await p.viewport(width, split ? 832 : 882, !wide, wide ? 1 : 2.625);
          // (The clock is the running step's own, and begins with its first second.)
          if (state !== 'finished') await p.waitFor(`document.querySelector('${head} .turn-time')`);
          await p.eval(`document.querySelector('${head}').scrollIntoView({block:'center'})`);
          await sleep(180);
          const tag = `${split ? 'split Fold' : width} ${bot ? 'bot' : 'chat'} ${theme} ${state}`;
          const {root} = await p.send('DOM.getDocument');
          const {nodeId} = await p.send('DOM.querySelector', {nodeId:root.nodeId,selector:head});
          const force = forcedPseudoClasses => p.send('CSS.forcePseudoState', {nodeId,forcedPseudoClasses});
          for (const pseudo of [[], ['hover','active'], ['focus-visible']]) {
            await force(pseudo);
            const g = await geometry(p,state,head);
            check((!split || Math.abs(g.width - 370) <= 1) && g.contains && g.readable && g.clear && g.row && g.oneLine && g.below, `${tag} ${pseudo.join(' ') || 'at rest'}: the line fits on one line inside the tile, its label within it and nothing over what follows`, g);
            if (process.env.HEAD_SHOTS && bot && state !== 'finished' && pseudo.includes('active') && (split || width === 370 || (width === 344 && theme === 'dark'))) {
              await sleep(250);
              await p.shot(`${process.env.HEAD_SHOTS}/${process.env.PREFIX}-head-${state}-${split ? 'fold' : width === 370 ? '370' : 'cover'}-${theme}.png`);
            }
          }
          await force([]);
        }
      }
      // Real taps also generate a synthetic mouse hover. It must not leave a pressed ground behind.
      await p.viewport(split ? 750 : 344, split ? 832 : 882, true, 2.625);
      await sleep(180); // laid out anew, as above
      const b = await p.box(head);
      await p.tap(b.cx,b.cy);
      await sleep(200);
      const pressed = await p.eval(`(() => { const e = document.querySelector('${head}'), r = e.getBoundingClientRect(); return { open: e.getAttribute('aria-expanded'), ground: getComputedStyle(e).backgroundColor, y: r.top + r.height / 2 }; })()`);
      check(pressed.open === 'true' && pressed.ground === 'rgba(0, 0, 0, 0)', `${split ? 'split Fold' : 'cover'} ${theme}: no stuck ground after a finger opens the work`, { ...pressed, tapped: b.cy });
    }
    check(!p.errors.length, 'Header sizes: no page errors', p.errors);
    await p.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) run(async () => {
  await headSizes();
  finish();
});
