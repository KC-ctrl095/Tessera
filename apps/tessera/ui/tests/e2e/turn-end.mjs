// An answer never moves when its turn ends. What it was written under folds away above it (the plan, a report on the
// way, the last note), the row with Copy and More comes in under it, the line above the message box goes: its words
// stay where they stood, in every frame that is painted. Held at its opening, and followed at its end.
// Two things come before that. What was asked stays in view: a few closing words get the note before them back over them,
// and where the question would have to leave the view for it, the note has its old place and they go under it. And a chat
// that has room for all it holds stands whole in the view (stays-whole.mjs): the question doesn't move, no gap is left
// over it, and the answer goes up once, in the frame in which something folds away over it.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const only = process.env.ONLY?.split(',');
const t = `document.querySelector('.pane.focused .transcript')`;
const wall = (phase, opts) => mock('/__mock/live-wall', { phase, ...opts });
const task = {
  goal: 'Find out what is really missing', criteria: [], done_criteria: [], constraints: [], decisions: [], artifacts: [], notes: [], open_questions: [],
  plan: [{ text: 'Read the repairs', status: 'done' }, { text: 'Compare them with the parts list', status: 'in_progress' }, { text: 'Write down what is missing', status: 'pending' }],
};
const read = path => ['read', { path }];
const report = 'Status so far:\n\n- **Parts 1 to 9** agree with the parts list.\n- **Part 10** has two repairs without a number.\n- **Part 11** comes next.';

// Every painted frame: where the answer's first and last line stand in the window.
function watch(el) {
  const out = window.still = { frames: 0, live: 0, ended: 0, first: [], last: [], asked: [], gone: 0, path: [] };
  __paints(() => {
    if (out.done) return true;
    const p = [...el.querySelectorAll('.item > .msg-assistant p')].findLast(e => e.textContent.startsWith('Line 1.'));
    if (!p?.getClientRects().length) { out.gone++; return; }
    const range = document.createRange();
    range.selectNodeContents(p);
    const lines = [...range.getClientRects()].filter(r => r.width).map(r => r.top);
    const live = !!el.querySelector('.turn-fold.live') || !el.querySelector('.turn-foot.last');
    out.frames++;
    out[live ? 'live' : 'ended']++;
    const at = [Math.min(...lines), Math.max(...lines)].map(y => Math.round(y * 10) / 10);
    out.first.push(at[0]); out.last.push(at[1]);
    out.asked.push(Math.round([...el.querySelectorAll('.msg-user')].at(-1).getBoundingClientRect().top * 10) / 10);
    if (out.path.at(-1)?.slice(1).join() !== at.join()) out.path.push([live ? 'live' : 'ended', ...at]);
  });
}

run(async () => {
  for (const [name, w, h, touch, dpr] of [['cover', 344, 882, true, 2.625], ['phone', 412, 915, true, 2.625], ['desktop', 1440, 900, false, 1]]) {
    if (only && !only.includes(name)) continue;
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Turn end ${name}`);
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
    let n = 0;
    for (const [what, history, opts, lines, latest, more] of [
      ['a new chat', 0, {}, 3],
      ['a new chat with a plan', 0, { task }, 3],
      ['a new chat with a plan and a report', 0, { task, report }, 6],
      ['a chat with history', 6, {}, 3],
      ['a chat with history and a plan', 6, { task }, 10],
      ['a chat with history, a plan and a report', 6, { task, report }, 3],
      ['a page the answer just fills', 0, { task }, 17],
      ['a long answer, held at its opening', 6, { task }, 40],
      ['a long answer, followed at its end', 6, { task }, 40, true],
      ['a long answer, followed at its end while more of it comes', 6, { task }, 40, true, true],
      ['a long answer in a new chat, followed at its end', 0, {}, 40, true],
    ]) {
      const id = `ses_end_${name}_${++n}`;
      const turn = [{ say: 'I’ll read the repairs first.', calls: [read('handbook/part_10.md'), read('handbook/part_11.md')] },
        ...(opts.report ? [{ say: opts.report }] : []), { calls: [read('handbook/parts_list.md')] }];
      await wall('seed', { id, history, turn, elapsed: 72000, ...(opts.task ? { task: { ...opts.task, updated_at: Date.now() - 2000 } } : {}) });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`/parts.list/.test(${t}?.querySelector('.turn-fold.live .turn-fold-now')?.textContent)`);
      await wall('say', { text: 'The parts list is complete. I’ll compare the two.' });
      await p.waitFor(`${t}.querySelector('.work-note:not([hidden])')?.textContent.includes('is complete')`);
      await p.eval('document.fonts.ready.then(() => true)');
      await sleep(400);
      let sent = 0;
      for (const upTo of [1, 3, 6, 10, 17, 30, 40].filter(k => k <= lines)) {
        let text = '';
        while (sent < upTo) text += (sent ? '  \n' : '') + `Line ${++sent}.`;
        await wall('answer', { text });
        await p.waitFor(`${t}.textContent.includes('Line ${upTo}.')`);
        await sleep(60);
      }
      if (latest) {
        await p.waitFor(`document.querySelector('.pane.focused .jump-latest')`);
        await p.click('.pane.focused .jump-latest');
        await p.waitFor(`!document.querySelector('.pane.focused .jump-latest')`);
      }
      await sleep(300);
      if (more) {
        await wall('answer', { text: '  \nOne more line.' });
        await p.waitFor(`${t}.textContent.includes('One more line.')`);
        await sleep(300);
      }
      await p.eval(`(${watch.toString()})(${t})`);
      await sleep(150);
      await wall('finish');
      await p.waitFor(`${t}.querySelector('.turn-foot.last') && !${t}.querySelector('.turn-fold.live')`);
      await sleep(900);
      const r = await p.eval(`(still.done = true, { ...still, first: still.first.map(y => y - still.first[0]), last: still.last.map(y => y - still.last[0]), asked: Math.max(...still.asked) - Math.min(...still.asked) })`);
      const most = Math.max(...[...r.first, ...r.last].map(Math.abs));
      const state = await p.eval(`({ folded: !${t}.querySelector('.plan-block, .work-note, .work-report'), way: !!document.querySelector('.pane.focused .jump-latest'), line: ${t}.querySelector('.item-fold .turn-fold-sum')?.textContent })`);
      // (In the first of these the note that comes back would push the question out: they change places once instead.)
      // (Nor does it on a page that has room for everything: the answer goes up there with what folds away, once and at once.)
      const under = n === 1, whole = !history && lines < 40, by = r.path.at(-1)[1] - r.path[0][1];
      check(r.live > 3 && r.ended > 10 && !r.gone && state.folded && (whole ? r.asked <= 1 && r.path.length === 2 && (under ? by > 0 && by < 60 : by < 0) : most <= 1) && state.way === (lines === 40 && !latest),
        under ? `${name} ${what}: the question stays where it is when the turn ends, and the answer goes under the note that is back, once (${most.toFixed(1)}px)`
          : whole ? `${name} ${what}: the question stays where it is when the turn ends, and the answer goes up once, with what folds away over it (${most.toFixed(1)}px)`
            : `${name} ${what}: the answer stays where it is when the turn ends (at most ${most.toFixed(1)}px)`, { path: r.path, asked: r.asked, live: r.live, ended: r.ended, gone: r.gone, ...state });
      if (n === 3 || n === 9) await p.shot(`${SHOTS}/end-${name}-${n}.png`);
    }
    // Words that end their message together with a call are no answer: they stay grey, also in the moment before the
    // message is saved. (Bookkeeping: any other call says so while it is being written.)
    const id = `ses_note_${name}`;
    await wall('seed', { id, steps: 3, notes: 0, history: 6 });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`${t}?.querySelector('.turn-fold.live .turn-fold-now')`);
    await sleep(400);
    await p.eval(`(el => {
      window.words = { frames: 0, as: [] };
      (function frame() {
        const row = [...el.querySelectorAll('.item')].find(e => e.textContent.startsWith('Two are missing') && e.getClientRects().length);
        const as = row && (row.matches('.work-note') ? 'note' : 'answer');
        if (as && ++words.frames && words.as.at(-1) !== as) words.as.push(as);
        if (!words.done) requestAnimationFrame(frame);
      })();
    })(${t})`);
    await wall('say', { text: 'Two are missing. I’ll write that down.', call: ['task', { update: [{ index: 1, status: 'done' }] }] });
    await p.waitFor(`words.frames`);
    await sleep(300);
    await wall('step');
    await sleep(300);
    const words = await p.eval('(words.done = true, words)');
    check(words.frames > 10 && words.as.join() === 'note', `${name}: words that end with a call are a note from first to last`, words);
    // Short closing words get the note before them back over them as the turn ends. Where the view holds all of it, what
    // was asked stays in it for that; further down in a chat the closing words stay where they stand.
    for (const [what, history] of [['a new chat', 0], ['a chat with history', 6]]) {
      const id = `ses_close_${name}_${history}`;
      await wall('seed', { id, steps: 0, notes: 0, history });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`${t}?.querySelector('.turn-fold.live')`);
      await wall('say', { text: 'Two repairs have no number yet, both in part ten. I noted them down.', call: ['task', { update: [{ index: 1, status: 'done' }] }] });
      await wall('step');
      await p.waitFor(`${t}.querySelector('.work-note:not([hidden])')?.textContent.includes('both in part ten')`);
      await wall('answer', { text: 'That is all of it.' });
      await p.waitFor(`${t}.textContent.includes('That is all of it.')`);
      await sleep(400);
      const at = () => p.eval(`(() => { const box = ${t}.getBoundingClientRect(), top = e => Math.round(e.getBoundingClientRect().top - box.top);
        const said = [...${t}.querySelectorAll('.msg-assistant p')].filter(e => e.getClientRects().length);
        return { asked: top([...${t}.querySelectorAll('.msg-user')].at(-1)), end: top(said.findLast(e => e.textContent.startsWith('That is all'))), note: said.some(e => e.textContent.startsWith('Two repairs')), way: !!document.querySelector('.pane.focused .jump-latest') }; })()`);
      const before = await at();
      await wall('finish');
      await p.waitFor(`${t}.querySelector('.turn-foot.last') && !${t}.querySelector('.turn-fold.live')`);
      await sleep(900);
      const after = await at();
      await p.shot(`${SHOTS}/close-${name}-${history}.png`);
      check(after.note && !after.way && (history ? Math.abs(after.end - before.end) <= 1 && after.asked >= 0 : after.asked === before.asked),
        `${name} ${what}: short closing words get the note before them back, and ${history ? 'stay where they are' : 'the question stays where it is'}`, { before, after });
    }
    check(!p.errors.length, `${name}: no page errors`, p.errors);
    await p.close();
  }
  finish();
});
