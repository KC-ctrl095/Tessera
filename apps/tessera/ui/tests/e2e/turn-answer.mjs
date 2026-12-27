// Finished small-model turns at device scale, using the same entries as the Rust tests.
import fs from 'node:fs';
import path from 'node:path';
import { check, device, finish, mock, run, signIn } from './cdp.mjs';

const out = process.env.ANSWER_SHOTS;
const base = process.env.ANSWER_BASE === '1';
const ownerOnly = process.env.ANSWER_OWNER === '1';
const owner = 'stop-hook-answer';
const show = '.pane.focused .transcript-inner > .item:not([hidden], .work-note) .msg-assistant';
const fixtures = JSON.parse(fs.readFileSync(new URL('../fixtures/turn-answers.json', import.meta.url), 'utf8'));
const devices = [
  ['desktop', 1440, 900, false, 1], ['phone', 412, 915, true, 2.625],
  ['cover', 344, 882, true, 2.625], ['fold', 750, 832, true, 2.625],
  ['tablet', 1316, 822, true, 2.25], ['win125', 1536, 816, false, 1.25],
];
const ws = (p, args) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${args}))`);
const text = (p, expr) => p.eval(`(() => { const rows = [...document.querySelectorAll(${JSON.stringify(show)})]; return ${expr}; })()`);
const frames = p => p.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');

run(async () => {
  if (out) fs.mkdirSync(out, { recursive: true });
  for (const [name,w,h,mobile,dpr] of out ? devices : devices.slice(0, 2)) {
    for (const theme of ['dark', 'light']) {
      const tag = `${name}-${theme}`;
      await mock('/__mock/reset');
      const p = await device();
      await p.viewport(w,h,mobile,dpr);
      await signIn(p, `Answer ${tag}`);
      await p.theme(theme);
      if (name === 'fold') await ws(p, `'ses_f01d7e2a9b31', { pane: m.workspace.focused() }`);
      const judge = ['judge-21', 'judge-24', 'judge-29'];
      const scenes = ownerOnly ? [owner] : base ? judge : ['bookkeeping', 'completion', 'judge-3', 'judge-6', 'judge-16', ...judge, owner];
      if (!ownerOnly && !base && name === 'desktop' && theme === 'dark') scenes.push('real-tool', 'judge-11', 'judge-17', 'judge-18', 'judge-14', 'judge-5', 'judge-19b', 'judge-27', 'judge-30');
      for (const scene of scenes) {
        const fixture = fixtures.find(f => f.name === scene);
        const [answer] = fixture.answer;
        const chat = await mock('/__mock/turn-answer', { name: scene });
        await ws(p, `'${chat.id}', ${name === 'fold' && scene === scenes[0] ? '{beside: true}' : '{pane:m.workspace.focused()}'}`);
        if (scene === owner) {
          const lines = fixture.answer.map(part => part.split('\n', 1)[0]);
          const expected = base ? lines.slice(-1) : lines;
          const seen = await p.waitFor(`Array.from(document.querySelectorAll(${JSON.stringify(show)})).some(e => e.textContent.startsWith(${JSON.stringify(lines[1])}))`).then(async () => {
            await mock('/__mock/turn-answer', { name: scene, finish: chat.id, base });
            await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${chat.id}']?.info.status === 'idle')`);
            await p.waitFor(`document.querySelector('.pane.focused .turn-fold:not(.live)')`);
            await frames(p);
            return text(p, `rows.map(e => ${JSON.stringify(lines)}.find(line => e.textContent.startsWith(line)) ?? e.textContent.trim())`);
          });
          check(JSON.stringify(seen) === JSON.stringify(expected), `${tag}/${scene}: ${base ? 'base hides the first answer' : 'both answers stay outside the fold in order'}`, seen);
          check(await text(p, `rows.every(e => document.querySelector('.pane.focused .turn-fold').compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)`), `${tag}/${scene}: the work fold comes first`);
          if (!base) check(await text(p, `rows[0]?.querySelector('table') && rows[0]?.querySelector('ol') && rows[1]?.querySelectorAll('li').length === 3`), `${tag}/${scene}: the table, plan and three status bullets render`);
          if (out) await p.shot(path.join(out, `${base ? 'before' : 'after'}-${scene}-${tag}.png`));
          continue;
        }
        const selected = `${JSON.stringify(answer)}`;
        // Its last message still calls a tool of the work: until the turn ends that is a note between
        // two steps, under the running line. Only then is it the answer.
        if (scene === 'judge-14') {
          await p.waitFor(`document.querySelector('.pane.focused .item-fold ~ .work-note:not([hidden])')?.textContent.trim() === ${selected}`);
          const early = await text(p, 'rows.length');
          await mock('/__mock/turn-answer', { name: scene, finish: chat.id, base });
          await p.waitFor(`document.querySelector('.pane.focused .turn-fold:not(.live)')`);
          await frames(p);
          const late = await text(p, 'rows.map(e => e.textContent.trim())');
          check(!early && JSON.stringify(late) === JSON.stringify(fixture.answer), `${tag}/${scene}: a note while the work goes on, the answer once it ends`, { early, late });
          continue;
        }
        await p.waitFor(`Array.from(document.querySelectorAll(${JSON.stringify(show)})).some(e => e.textContent.trim() === ${selected})`).catch(async e => {
          console.log('visible', await p.eval(`document.querySelector('.pane.focused .transcript')?.innerText`), p.errors);
          throw e;
        });
        await p.eval('document.fonts.ready.then(() => true)');
        await frames(p);
        const before = await text(p, `rows.find(e => e.textContent.trim() === ${selected}).getBoundingClientRect().top`);
        await text(p, `(rows.find(e => e.textContent.trim() === ${selected}).dataset.turnProbe = 'same')`);
        await mock('/__mock/turn-answer', { name: scene, finish: chat.id, base });
        await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${chat.id}']?.info.status === 'idle')`);
        await p.waitFor(`!document.querySelector('.pane.focused .turn-fold.live')`);
        await frames(p);
        const seen = await text(p, 'rows.map(e => e.textContent.trim())');
        check(JSON.stringify(seen) === JSON.stringify(base ? fixture.answer.slice(-1) : fixture.answer), `${tag}/${scene}: ${base ? 'base loses the answer' : 'answer and follow-up stay in order'}`, seen);
        if (!base) {
          const pos = await text(p, `(rows.find(e => e.dataset.turnProbe === 'same')?.getBoundingClientRect().top ?? -1000)`);
          check(pos !== -1000, `${tag}/${scene}: answer stays in the same row`);
          if (!fixture.before || scene === 'judge-3' || scene === 'judge-6') check(Math.abs(pos - before) <= 2, `${tag}/${scene}: answer stayed in place (${(pos - before).toFixed(1)} px)`);
          const fit = await p.eval(`(() => { const el = document.querySelector('.pane.focused .transcript'); return el.scrollWidth - el.clientWidth; })()`);
          check(fit <= 1, `${tag}/${scene}: transcript fits without horizontal scrolling (${fit} px)`);
        }
        if (!base && scene === 'judge-19b') check(await p.eval(`__mod('lib/store.ts').then(m => m.state.sessions['${chat.id}'].info.preview === '✓ Done.')`), `${tag}/${scene}: the ordinary reply is also the preview`);
        if (!base && scene === 'judge-30') check(await p.eval(`__mod('lib/store.ts').then(m => m.state.sessions['${chat.id}'].info.preview === '')`), `${tag}/${scene}: no stale preview`);
        if (!base && scene === 'judge-27') check(await p.eval(`document.querySelector('.pane.focused .transcript')?.textContent.includes('Copy stopped.')`), `${tag}/${scene}: the error stays visible`);
        if (out && judge.includes(scene)) await p.shot(path.join(out, `${base ? 'before' : 'after'}-${scene}-${tag}.png`));
      }
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
