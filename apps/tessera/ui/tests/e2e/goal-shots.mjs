// Real-scale review pictures of the plan in the conversation, closed and opened. Run with SHOT_DIR
// and PREFIX=before|after. The strip and card above the composer are gone on purpose.
import path from 'node:path';
import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';
import { head, scenes, seedGoal } from './goal-scenes.mjs';

const sizes = [
  ['fold', 750, 832, true, 2.625], ['cover', 344, 882, true, 2.625], ['phone', 412, 915, true, 2.625],
  ['tablet', 1316, 822, true, 2.25], ['win125', 1536, 816, false, 1.25], ['desktop', 1440, 900, false, 1],
];
const out = process.env.SHOT_DIR;
const prefix = process.env.PREFIX ?? 'after';

run(async () => {
  for (const [name, w, h, mobile, dpr] of sizes) {
    if (process.env.ONLY && !process.env.ONLY.split(',').includes(name)) continue;
    for (const theme of ['dark', 'light']) {
      await mock('/__mock/reset');
      await mock('/__mock/mosaics/reset');
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, 'Goal review');
      await p.theme(theme);
      if (name === 'fold') await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_f01d7e2a9b31', {pane:m.workspace.focused()}))`);
      let first = true;
      for (const scene of Object.keys(scenes)) {
        const filename = (what) => out && path.join(out, `${prefix}-${scene}${what}-${name}-${theme}.png`);
        await seedGoal(p, scene, { newPane: first && name === 'fold' });
        first = false;
        await p.eval('document.fonts.ready.then(() => true)');
        await sleep(160);
        if (out) await p.shot(filename('-line'));
        await p.eval(`document.querySelector('${head}').click()`);
        await p.waitFor(`document.querySelector('${head}').getAttribute('aria-expanded') === 'true'`);
        await p.waitFor(`![...document.querySelectorAll('.pane.focused .item-fold *')].some(e => e.getAnimations().some(a => a.playState === 'running'))`);
        if (out) await p.shot(filename(''));
        if (prefix !== 'before') {
          const bounds = await p.eval(`(() => {
            const f = document.querySelector('.pane.focused .item-fold'), b = f.getBoundingClientRect(),
              pane = f.closest('.pane').getBoundingClientRect(), t = f.closest('.transcript');
            return { over: f.scrollWidth - f.clientWidth, transcript: t.scrollWidth - t.clientWidth, left: b.left - pane.left,
              right: pane.right - b.right, page: document.documentElement.scrollWidth - innerWidth };
          })()`);
          check(bounds.over <= 1 && bounds.transcript <= 1 && bounds.left >= -1 && bounds.right >= -1 && bounds.page <= 1,
            `${name}/${theme}/${scene}: the opened plan fits its tile without sideways scrolling`, bounds);
        }
        await p.eval(`document.querySelector('${head}').click()`);
        await p.waitFor(`document.querySelector('${head}').getAttribute('aria-expanded') === 'false'`);
      }
      check(!p.errors.length, `${name}/${theme}: no page errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
