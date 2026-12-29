// Review captures: several notes, a long activity label, and a turn before its first note.
// Real device sizes in dark and light. Synthetic mock data only.
//   SHOT_DIR=<dir> PREFIX=before|after ONLY=phone,cover… THEMES=dark,light sh tests/e2e/run.sh live-shots
// BASE_SHOTS=1 also supports a build that puts the label in the Working button.
import fs from "node:fs";
import path from "node:path";
import { check, device, finish, mock, run, signIn, sleep } from "./cdp.mjs";

const OUT = process.env.SHOT_DIR ?? "/tmp/live-shots";
const PREFIX = process.env.PREFIX ?? "shot";
fs.mkdirSync(OUT, { recursive: true });
const JOB = process.env.BASE_REVIEW ? 'Checking a background job' : 'Checking a running task';
const DEVICES = [
  // An unfolded phone: two tiles side by side.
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
      // The running turn's live line stands at the turn's head, the agent's latest words under it.
      const line = '.pane.focused .turn-fold.live .work-head';
      const now = '.pane.focused .turn-fold-now';
      for (const [scene, notes, activity, label] of [
        ['notes', 3, 'job', JOB],
        ['long', 8, 'long', 'Reading WEST_HARBOUR_WAREHOUSE_REPORT.md'],
        ['no-notes', 0, 'job', JOB],
      ]) {
        const f = await mock('/__mock/live-wall', { phase: 'seed', id: `ses_live_review_${scene}`, steps: 16, notes, bot: true, activity });
        await ws(p, `return m.openSession('${f.id}', ${d.tiles === 2 && scene === 'notes' ? '{beside: true}' : '{pane:m.workspace.focused()}'})`);
        // The label gains its time after a second: "Checking a running task · 2s".
        await p.waitFor(`document.querySelector('${line}') && document.querySelector('${now}')?.textContent.startsWith(${JSON.stringify(label)})`);
        await sleep(260);
        if (!process.env.BASE_SHOTS) {
          const g = await p.eval(`(() => {
            const e = document.querySelector('${now}'), words = e, r = e.getBoundingClientRect();
            const fold = e.closest('.item-fold'), t = e.closest('.transcript'), tr = t.getBoundingClientRect();
            const notes = [...t.querySelectorAll('.work-note')];
            const style = getComputedStyle(words), range = new Range();
            range.selectNodeContents(words);
            return { head: !!fold.previousElementSibling?.matches('.item-user, .item-speaker'),
              note: ${notes} > 0 ? notes.length === 1 && notes[0].textContent.trim().length > 0 && fold.nextElementSibling.contains(notes[0]) : !notes.length,
              inView: r.left >= tr.left && r.right <= tr.right && r.top >= tr.top && r.bottom <= tr.bottom,
              oneLine: style.whiteSpace === 'nowrap' && new Set([...range.getClientRects()].map(x => Math.round(x.top))).size === 1,
              title: e.title === words.textContent, horizontal: t.scrollWidth - t.clientWidth,
              clips: words.scrollWidth > words.clientWidth + 1, ellipsis: style.textOverflow };
          })()`);
          check(g.head && g.note && g.inView && g.oneLine && g.title && g.horizontal <= 1 && (scene === 'long' || !g.clips), `${tag} ${scene}: the live line is at the turn's head, fits with the full text in its title, ${notes ? 'the latest words under it' : 'nothing under it before the first words'}`, g);
          // The whole label is one text: a long one shortens at its end, never wraps, and keeps its words in the title.
          if (scene === 'long') check(g.ellipsis === 'ellipsis' && (d.name !== 'cover' || g.clips) && (d.mobile || !g.clips), `${tag}: a long label shortens with an ellipsis only where it has to`, g);
        }
        await p.shot(path.join(OUT, `${PREFIX}-${scene}-${tag}.png`));
      }
      check(!p.errors.length, `${tag}: captures without page errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
