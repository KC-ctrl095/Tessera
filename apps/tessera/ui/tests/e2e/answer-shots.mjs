// Review the same finished chat on base and current UI. Not a default suite.
// SHOT_DIR=... PREFIX=before|after sh tests/e2e/run.sh answer-shots
import fs from 'node:fs';
import path from 'node:path';
import { check, device, finish, mock, readEarlier, run, signIn, sleep } from './cdp.mjs';

const OUT = process.env.SHOT_DIR ?? path.join(process.env.E2E_OUT ?? '/tmp', 'answer-shots');
const PREVIEW = process.env.PLACED_SHOTS === '1';
const PREFIX = process.env.PREFIX ?? 'after';
const DEVICES = [
  ['fold', 750, 832, true, 2.625], ['cover', 344, 882, true, 2.625], ['phone', 412, 915, true, 2.625],
  ['tablet', 1316, 822, true, 2.25], ['win125', 1536, 816, false, 1.25], ['desktop', 1440, 900, false, 1],
];
fs.mkdirSync(OUT, { recursive: true });
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const pane = '.pane.focused';

run(async () => {
  for (const [name, w, h, mobile, dpr] of DEVICES) {
    for (const theme of ['dark', 'light']) {
      await mock('/__mock/reset');
      await mock('/__mock/mosaics/reset');
      const { session } = await mock('/__mock/visual-chat', PREVIEW ? { altitude: true } : { study: true });
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Choir ${name}`);
      await p.theme(theme);
      if (name === 'fold') {
        await ws(p, `return m.openSession('ses_f01d7e2a9b31', { pane: m.workspace.focused() })`);
        await sleep(350);
        await ws(p, `return m.openSession('${session.id}', { beside: true })`);
      } else await ws(p, `return m.openSession('${session.id}', { pane: m.workspace.focused() })`);
      if (PREVIEW) {
        await p.waitFor(`document.querySelector('${pane} .answer-stat') && document.querySelector('${pane} .ivis-frame-box.ready iframe')`, 20000);
        await sleep(500);
        const fit = await p.eval(`(() => {
          const pane = document.querySelector('${pane}'), f = pane.querySelector('.ivis');
          const r = f.getBoundingClientRect(), a = f.querySelector('button').getBoundingClientRect();
          return { inline: !!f.closest('.md-answer'), fits: r.right <= pane.getBoundingClientRect().right && pane.querySelector('.transcript').scrollWidth === pane.querySelector('.transcript').clientWidth,
            tiles: document.querySelectorAll('.pane').length, h: a.height, w: a.width };
        })()`);
        check(fit.inline === (PREFIX === 'after') && fit.fits && fit.h >= 44 && fit.w >= 44 && (name !== 'fold' || fit.tiles === 2), `${name} ${theme} dial fits at its expected position`, fit);
        await p.shot(path.join(OUT, `${PREFIX}-placed-${name}-${theme}.png`));
        await p.close();
        continue;
      }
      await p.waitFor(`document.querySelector('${pane} .md table')`);
      await sleep(1000);
      const t = `${pane} .transcript`;
      await readEarlier(p, t);
      await p.eval(`document.querySelector('${pane} .md table').scrollIntoView({block:'center'})`);
      await sleep(250);
      const shot = (part) => p.shot(path.join(OUT, `${PREFIX}-${part}-${name}-${theme}.png`));
      await shot('answer');
      await p.eval(`document.querySelector('${t}').scrollTop = 1e9`);
      await sleep(300);
      await shot('chart');
      await p.eval(`document.querySelector('${t}').scrollTop = 0`);
      await sleep(300);
      await shot('html');
      check(!p.errors.length && await p.eval(`document.querySelector('${pane} .answer-chart .figure-open') && document.querySelector('${pane} .ivis-frame-box.ready iframe') && document.querySelector('${t}').scrollWidth === document.querySelector('${t}').clientWidth`), `${name} ${theme} both drawings are visible without sideways overflow or page errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
