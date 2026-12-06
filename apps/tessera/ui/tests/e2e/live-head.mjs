// Geometry of the running header, including when a finger gives it a ground.
import { check, device, mock, signIn, sleep } from './cdp.mjs';

const head = '.pane.focused .turn-fold-head';
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => ${js})`);
const wall = body => mock('/__mock/live-wall', body);
const geometry = (p, state) => p.eval(`(() => {
  const h = document.querySelector('${head}'), r = h.getBoundingClientRect();
  const label = h.closest('.pane').querySelector('.turn-fold-now'), l = label?.getBoundingClientRect();
  const transcript = h.closest('.transcript'), t = transcript.getBoundingClientRect();
  const children = [...h.children].filter(e => e.getClientRects().length);
  const boxes = children.map(e => e.getBoundingClientRect());
  const contains = boxes.every(b => b.top >= r.top - .5 && b.bottom <= r.bottom + .5 && b.left >= r.left - .5 && b.right <= r.right + .5);
  const readable = children.every(e => e instanceof SVGElement || (e.scrollHeight <= e.clientHeight + 1 && e.scrollWidth <= e.clientWidth + 1));
  const clear = boxes.every((a,i) => boxes.slice(i+1).every(b => Math.min(a.right,b.right) - Math.max(a.left,b.left) < 1 || Math.min(a.bottom,b.bottom) - Math.max(a.top,b.top) < 1));
  const next = h.closest('.item-fold').nextElementSibling?.getBoundingClientRect();
  const width = h.closest('.pane').getBoundingClientRect().width;
  return { width, height:r.height, contains, readable, clear,
    row: ${state === 'finished'} ? !label : !!l && !h.contains(label) && l.top >= r.bottom && l.left >= t.left && l.right <= t.right && label.scrollHeight === label.clientHeight && label.scrollWidth <= label.clientWidth,
    oneLine: r.height <= 31 && getComputedStyle(h.querySelector('.turn-fold-sum')).whiteSpace === 'nowrap',
    below: !next || next.top >= r.bottom - .5 };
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
      await ws(p, `m.openSession('${f.id}', ${split && first ? '{newPane:true}' : '{pane:m.workspace.focused()}'})`);
      if (split && first) {
        await p.waitFor(`document.querySelector('.workspace[data-mode="dual"] ${head}')`);
        // Set the right tile to 370 px without changing the Fold's screen size.
        await ws(p, `m.setDualRatio(m.workspace.dualRatio() +
          (document.querySelector('.pane.focused').offsetWidth - 370) / document.querySelector('.workspace').clientWidth)`);
      }
      first = false;
      await p.theme(theme);
      const widths = split ? [750] : [344,360,370,412,1024];
      for (const state of ['collapsed','opened','finished']) {
        await p.waitFor(`document.querySelector('.pane.focused .turn-fold-now')?.textContent === 'Running a command'`);
        if (state === 'opened') await p.eval(`document.querySelector('${head}').click()`);
        if (state === 'finished') {
          await p.eval(`document.querySelector('${head}').click()`);
          await wall({phase:'finish'});
          await p.waitFor(`document.querySelector('${head}') && !document.querySelector('.pane.focused .turn-fold.live')`);
        }
        for (const width of widths) {
          const wide = width === 1024;
          await p.viewport(width, split ? 832 : 882, !wide, wide ? 1 : 2.625);
          await p.eval(`document.querySelector('${head}').scrollIntoView({block:'center'})`);
          await sleep(180);
          const tag = `${split ? 'split Fold' : width} ${bot ? 'bot' : 'chat'} ${theme} ${state}`;
          const {root} = await p.send('DOM.getDocument');
          const {nodeId} = await p.send('DOM.querySelector', {nodeId:root.nodeId,selector:head});
          const force = forcedPseudoClasses => p.send('CSS.forcePseudoState', {nodeId,forcedPseudoClasses});
          for (const pseudo of [[], ['hover','active'], ['focus-visible']]) {
            await force(pseudo);
            const g = await geometry(p,state);
            check((!split || Math.abs(g.width - 370) <= 1) && g.contains && g.readable && g.clear && g.row && g.oneLine && g.below, `${tag} ${pseudo.join(' ') || 'at rest'}: Working fits on one line and the label stays below it and inside the tile`, g);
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
      const b = await p.box(head);
      await p.tap(b.cx,b.cy);
      await sleep(200);
      check(await p.eval(`document.querySelector('${head}').getAttribute('aria-expanded') === 'true' && getComputedStyle(document.querySelector('${head}')).backgroundColor === 'rgba(0, 0, 0, 0)'`), `${split ? 'split Fold' : 'cover'} ${theme}: no stuck ground after a finger opens the work`);
    }
    check(!p.errors.length, 'Header sizes: no page errors', p.errors);
    await p.close();
  }
}
