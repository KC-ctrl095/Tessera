// Review captures: several notes, a long activity label, and a turn before its first note.
// Real device sizes in dark and light. Synthetic mock data only.
//   SHOT_DIR=<dir> PREFIX=before|after ONLY=phone,cover… THEMES=dark,light sh tests/e2e/run.sh live-shots
// BASE_SHOTS=1 uses the same scenes on the build that still puts the label in the Working button.
import fs from "node:fs";
import path from "node:path";
import { check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const OUT = process.env.SHOT_DIR ?? "/tmp/live-shots";
const PREFIX = process.env.PREFIX ?? "shot";
fs.mkdirSync(OUT, { recursive: true });
const DEVICES = [
  // Fold open: two tiles side by side.
  { name: "fold", w: 750, h: 832, mobile: true, dpr: 2.625, tiles: 2 },
  { name: "cover", w: 344, h: 882, mobile: true, dpr: 2.625 },
  { name: "phone", w: 412, h: 915, mobile: true, dpr: 2.625 },
  // A large tablet held sideways.
  { name: "tablet", w: 1316, h: 822, mobile: true, dpr: 2.25 },
  // A 1920 x 1080 screen at 125 % scaling, and a plain 1440 x 900 window.
  { name: "win125", w: 1536, h: 816, mobile: false, dpr: 1.25 },
  { name: "desktop", w: 1440, h: 900, mobile: false, dpr: 1 },
].filter((d) => !process.env.ONLY || process.env.ONLY.split(",").includes(d.name));
const THEMES = (process.env.THEMES ?? "dark,light").split(",");
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => { ${js} })`);
const OTHER = "ses_f01d7e2a9b31"; // a finished chat for the second tile

run(async () => {
  for (const d of DEVICES) {
    for (const theme of THEMES) {
      const tag = `${d.name}-${theme}`;
      await mock("/__mock/reset");
      await mock("/__mock/mosaics/reset");
      const p = await device();
      await p.viewport(d.w, d.h, d.mobile, d.dpr);
      await signIn(p, `Live ${tag}`);
      await p.theme(theme);
      await p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('accent', 'lapis'))`);
      if (d.tiles === 2) {
        await ws(p, `return m.openSession('${OTHER}', { pane: m.workspace.focused() })`);
      }
      const line = '.pane.focused .item-fold:not([hidden]) .turn-fold.live .turn-fold-head';
      const now = '.pane.focused .turn-fold-now';
      for (const [scene, notes, activity, label] of [
        ['notes', 3, 'job', 'Checking a background job'],
        ['long', 8, 'long', 'Reading WEST_HARBOUR_WAREHOUSE_REPORT.md'],
        ['no-notes', 0, 'job', 'Checking a background job'],
      ]) {
        const f = await mock('/__mock/live-wall', { phase: 'seed', id: `ses_live_review_${scene}`, steps: 16, notes, bot: true, activity });
        await ws(p, `return m.openSession('${f.id}', ${d.tiles === 2 && scene === 'notes' ? '{newPane:true}' : '{pane:m.workspace.focused()}'})`);
        await p.waitFor(`document.querySelector('${line}') && document.querySelector('${now}')?.textContent === ${JSON.stringify(label)} && document.querySelectorAll('.pane.focused .live-note').length === ${Math.min(notes, 4)}`);
        await sleep(260);
        if (!process.env.BASE_SHOTS) {
          const g = await p.eval(`(() => {
            const e = document.querySelector('${now}'), r = e.getBoundingClientRect(), row = e.parentElement;
            const head = document.querySelector('${line}'), t = e.closest('.transcript'), tr = t.getBoundingClientRect();
            const end = row.nextElementSibling?.classList.contains('transcript-end');
            const style = getComputedStyle(e);
            return { end, inHead: head.contains(e), onRail: row.matches('[data-note-rail~="status"]'),
              belowHead: row.previousElementSibling === head.closest('.item-fold'),
              inView: r.left >= tr.left && r.right <= tr.right && r.top >= tr.top && r.bottom <= tr.bottom,
              oneLine: style.whiteSpace === 'nowrap' && Math.abs(r.height - parseFloat(style.lineHeight)) < 1 && e.scrollHeight <= e.clientHeight + 1,
              title: e.title === e.textContent, horizontal: t.scrollWidth - t.clientWidth,
              clips: e.scrollWidth > e.clientWidth, ellipsis: style.textOverflow === 'ellipsis' };
          })()`);
          check(g.end && !g.inHead && g.onRail && (notes > 0 || g.belowHead) && g.inView && g.oneLine && g.title && g.horizontal <= 1 && g.ellipsis && (!g.clips || scene === 'long'), `${tag} ${scene}: the last rail row fits, with full text in its title`, g);
        }
        await p.shot(path.join(OUT, `${PREFIX}-${scene}-${tag}.png`));
      }
      check(!p.errors.length, `${tag}: captures without page errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
