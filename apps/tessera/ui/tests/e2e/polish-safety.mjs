// The four freedom presets share a row where they fit, or two equal rows in a narrow column.
// Synthetic settings only.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';
const SHAPES = {
  desktop: [1440, 900, false, 1], tablet: [1316, 822, true, 2.25], phone: [344, 882, true, 2],
  fold: [884, 1104, true, 1.5], inner: [750, 832, true, 2.625],
};
run(async () => {
  for (const [shape, [w, h, mobile, dpr]] of Object.entries(SHAPES)) {
    for (const theme of ['light', 'dark']) {
      await mock('/__mock/reset');
      await mock('/__mock/mosaics/reset');
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Safety polish ${shape} ${theme}`);
      await p.theme(theme);
      await p.eval(`__mod('lib/ui.ts').then(m => m.openSettings('safety'))`);
      await p.waitFor(`document.querySelector('#new-chat-permission .safe-presets')`, 8000);
      await sleep(250);
      const g = await p.eval(`(() => {
        const grid = document.querySelector('#new-chat-permission .safe-presets'), r = grid.getBoundingClientRect();
        const cards = [...grid.querySelectorAll('.perm-card')];
        const rows = [...new Set(cards.map(e => e.offsetTop))].map(y => cards.filter(e => e.offsetTop === y).length);
        return { rows, icons: cards.every(e => e.querySelector('svg')), count: cards.length,
          height: grid.closest('.card').offsetHeight, gridHeight: grid.offsetHeight,
          whole: cards.every(e => { const b = e.getBoundingClientRect(); return b.left >= r.left - 1 && b.right <= r.right + 1 && b.right <= innerWidth + 1; }),
          labels: cards.map(e => e.querySelector('.perm-label')?.textContent),
          safe: !!document.querySelector('.sec-list .page-row') && !document.querySelector('.form-error') };
      })()`);
      const narrow = shape === 'phone' || shape === 'inner';
      check(g.count === 4 && g.icons && g.rows.join() === (narrow ? '2,2' : '4'), `${shape} ${theme}: four presets with icons in ${narrow ? 'two equal rows' : 'one row'}`, g);
      check(g.height <= (narrow ? 250 : 155) && g.gridHeight <= (narrow ? 145 : shape === 'fold' ? 69 : 55), `${shape} ${theme}: compact preset card`, g);
      check(g.whole && g.labels.some(s => /Read-only/.test(s)), `${shape} ${theme}: all preset cards and Read-only stay inside the page`, g);
      check(g.safe, `${shape} ${theme}: the list under the presets is there, without form errors`, g);
      await p.shot(`${SHOTS}/polish-${shape}-${theme}-safety.png`);
      await p.click('.sec-safety .advanced-block .disclosure');
      const inline = await p.eval(`(() => {
        const buttons = [...document.querySelectorAll('.sec-safety .setting-disclose')];
        const seen = buttons.map(b => {
          b.scrollIntoView({ block: 'center', behavior: 'instant' });
          const box = b.getBoundingClientRect(), help = b.closest('.setting-help').getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
          return { of: b.getAttribute('aria-label'), inLine: box.left >= help.left - 1 && box.right <= help.right + 1 && Math.abs(box.bottom - help.bottom) <= 4,
            reached: [y - ${mobile ? 21 : 11}, y + ${mobile ? 21 : 11}].every(at => document.elementFromPoint(x, at) === b) };
        });
        return { ok: seen.length >= 3 && seen.every(s => s.inLine && s.reached), seen };
      })()`);
      check(inline.ok, `${shape} ${theme}: Details ends the grey line of its row, with ${mobile ? 'a finger' : 'a pointer'}'s reach of its own`, inline.seen);
      await p.eval(`document.querySelector('.sec-safety .advanced-block').scrollIntoView({ block: 'start', behavior: 'instant' })`);
      await p.shot(`${SHOTS}/polish-${shape}-${theme}-safety-more.png`);
      await p.close();
    }
  }
  finish();
});
