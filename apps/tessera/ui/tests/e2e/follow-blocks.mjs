// Run with WORKLOG_HOLD=400 WORKLOG_WAIT=2500. Like the capture scene, do not jump to the
// end before measuring. The prompt, status report and answer must actually fit the sizes tested.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const work = 'Go through every dependency and tell me which three to upgrade first. Check the advisories, the changelogs and what blocks the next compiler, and keep a work log as you go.';
const t = `document.querySelector('.pane.focused .transcript')`;
const waiting = `${t}.querySelector('.plan-now[data-state="in_progress"]') && ${t}.querySelector('.work-report')?.textContent.includes('Status so far') && ${t}.querySelector('.work-report ~ .work-note:not([hidden])')?.textContent.includes('registry') && ${t}.querySelector('.turn-fold-now')?.textContent === 'Waiting for a running task'`;
const done = `${t}.querySelector('.turn-foot.last') && !${t}.querySelector('.turn-fold.live') && !document.querySelector('.pane.focused .send-btn.stop')`;
/** The opening at the top of the view: the page scrolls to the whole pixel above it, which lands on one of the screen's. */
const atTop = s => s.y >= -1 && s.y < 1 + s.pixel;
const measure = p => p.eval(`(() => {
  const el = ${t}, box = el.getBoundingClientRect();
  const fits = node => {
    const r = node?.getBoundingClientRect();
    return r?.height > 0 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
  };
  // Words cut in half by the edge are nothing to read.
  const read = node => {
    const r = node?.getBoundingClientRect();
    return r?.height > 0 && Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top) > .8 * r.height;
  };
  const first = [...el.querySelectorAll('.transcript-inner > .item > .msg-assistant')].at(-1);
  const line = el.querySelector('.work-head'), says = where => !!document.querySelector('.pane.focused ' + where + ' .state-words')?.textContent;
  return { // What it does now: on the turn's line, and in the header, or without room there above the composer while the line can't be read.
    line: read(line?.querySelector('.turn-fold-now, .turn-fold-sum')), above: says('.activity'), head: says('.pane-head'),
    question: fits(el.querySelector('.msg-user')), height: box.height, sum: fits(line) && line.querySelector('.turn-fold-sum')?.innerText,
    work: el.querySelectorAll('.plan-block, .work-note, .work-report, .work-history').length, plan: !!el.querySelector('.plan-block:not(.plan-inside) .plan-heading'), report: !!el.querySelector('.work-report')?.textContent.includes('Status so far'),
    note: fits([...el.querySelectorAll('.work-note:not([hidden])')].at(-1)), answer: fits(first), end: fits(el.querySelector('.turn-foot.last')),
    text: first?.textContent.slice(0, 26), y: first?.querySelector('p')?.getBoundingClientRect().top - box.top,
    top: el.scrollTop, pixel: 1 / devicePixelRatio, gap: el.scrollHeight - el.clientHeight - el.scrollTop,
    ways: [...el.parentElement.querySelectorAll('.jump-latest')].map(b => b.textContent.trim()) };
})()`);

// From the last tick until idle, count painted positions, not mutations within one frame: of the page
// (`moves`), of the answer's first line (`openings`) and of that line once the work has folded (`settled`).
function watchEnding(el) {
  const out = window.ending = { empty: 0, seen: 0, moves: [], samples: 0, openings: [], settled: [], swapped: false, late: 0 };
  let answer;
  __paints(() => {
    if (out.done) return true;
    // (With the last step ticked the plan goes on naming it, as done.)
    if (out.samples || el.querySelector('.plan-now[data-state="done"]') || el.querySelector('.turn-fold-sum')?.textContent.includes('4 of 4')) {
      const row = [...el.querySelectorAll('.item > .msg-assistant')].at(-1);
      const first = row?.querySelector('p');
      const visible = first?.textContent.startsWith('Upgrade') && first.getClientRects().length && Number(getComputedStyle(row.parentElement).opacity) > 0;
      if (visible) {
        out.seen++;
        answer ??= row;
        if (answer !== row || row.closest('.work-history')) out.swapped = [answer !== row, row.parentElement.className, answer.isConnected];
        const y = first.getBoundingClientRect().top - el.getBoundingClientRect().top;
        for (const at of el.querySelector('.turn-fold.live') ? [out.openings] : [out.openings, out.settled]) if (!at.length || Math.abs(y - at.at(-1)) > 1) at.push(y);
        if (y < -1 || y >= el.clientHeight) out.empty++;
      }
      if (el.querySelector('.turn-foot.last') && el.querySelector('.plan-block, .work-note, .work-report')) out.late++;
      if (!visible && !el.querySelector('.turn-fold.live .work-head:not([hidden])')) out.empty++;
      if (out.last == null || Math.abs(el.scrollTop - out.last) > 1) {
        out.last = el.scrollTop;
        out.moves.push({ top: Math.round(el.scrollTop), answer: !!visible, end: Math.round(el.scrollHeight - el.clientHeight), view: el.clientHeight, room: el.querySelector('.transcript-inner').style.minHeight });
      }
      out.samples++;
    }
  });
}
run(async () => {
  const c = await wsClient('Read a work log');
  const rpc = async (method, args) => {
    const r = await c.rpc(method, args);
    if (r.error) throw Error(JSON.stringify(r.error));
    return r.result;
  };
  for (const [name, w, h, touch] of [['cover', 344, 882, true], ['phone', 412, 915, true], ['foldw', 769, 693, true], ['desktop', 1440, 900, false]]) {
    await mock('/__mock/reset'); await mock('/__mock/mosaics/reset');
    const p = await device();
    const open = async (id, split = false) => {
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', ${split ? '{ beside: true }' : '{ pane: m.workspace.focused() }'}))`);
      await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${id}']?.loaded)`);
      await sleep(500);
    };
    const ask = id => rpc('send', { session_id: id, content: [{ type: 'text', text: work }] });
    const wait = async expr => { await p.waitFor(expr, 90000); await sleep(600); return measure(p); };
    try {
      await p.viewport(w, h, touch, touch ? 2.625 : 1);
      await signIn(p, `Read ${name}`);
      if (name === 'foldw') await open((await rpc('mock_session', { title: 'Beside it', entries: [{ kind: 'user', text: 'Another chat' }] })).id);
      const chat = await rpc('create_session', { title: 'Which dependencies to upgrade first' });
      await open(chat.id, name === 'foldw');
      await ask(chat.id);
      const mid = await wait(waiting);
      if (name === 'foldw') check(await p.eval(`${t}.clientWidth < 400 && document.querySelectorAll('.transcript').length >= 2`), 'two tiles on Fold');
      check((touch ? !mid.head && mid.line !== mid.above : mid.head && !mid.above) && mid.note && !mid.ways.length && mid.gap <= 1, `${name} untouched shows after the report what the agent does now, once, and its latest words`, mid);
      // (The step at hand has a clock of its own, there from its first second on.)
      await p.waitFor(`${t}.querySelector('.work-head .turn-time')`);
      const layout = await p.eval(`(() => {
        const el = ${t}, note = [...el.querySelectorAll('.work-note:not([hidden]) .md')].at(-1);
        const center = sel => { const r = el.querySelector(sel).getBoundingClientRect(); return r.top + r.height / 2; };
        return { note: note.clientHeight, full: note.scrollHeight, line: parseFloat(getComputedStyle(note).lineHeight),
          step: el.querySelector('.plan-bar').getAttribute('aria-label'), twice: el.querySelector('.work-head .turn-step')?.textContent, time: center('.work-head .turn-time') - center('.work-head .chev'),
          square: center('.plan-now .plan-mark i') - center('.plan-now .step-name') };
      })()`);
      check(layout.full <= layout.note + 1 && layout.note <= 6 * layout.line + 1, `${name} the latest words show the offline workaround in full`, layout);
      check(layout.step === 'step 3 of 4' && !layout.twice, `${name} how far the plan is stands in its bar, not once more in the line under it`, layout);
      check(Math.abs(layout.time) <= 1 && Math.abs(layout.square) <= 1, `${name} the time of the turn and the square of the step at hand share their neighbours' centre lines`, layout);
      await p.eval(`(${watchEnding.toString()})(${t})`);
      const end = await wait(`${done} && ${t}.textContent.includes('audit.json')`);
      check(end.text === 'Upgrade these three first:' && end.answer && end.end && !end.ways.length && end.gap <= 1, `${name} untouched shows all three picks and the file`, end);
      const ending = await p.eval('(ending.done = true, ending)');
      console.log(name, 'ending', JSON.stringify(ending));
      // The words leave and the answer's first line is there: that frame may move the page (it makes room for the
      // answer), none before it does. A page that still fits makes no room and goes on at its end: its first line
      // only rises, by what the answer needs more. The end of the page is in view all along.
      const fitted = ending.moves[0].end <= 24, before = ending.moves.filter(m => !m.answer);
      check(ending.seen > 1 && !ending.empty && before.length <= 1 && ending.moves.every(m => m.end - m.top <= 1) &&
        (fitted ? ending.openings.every((y, i, all) => !i || y < all[i - 1]) : ending.openings.length <= 2),
        `${name} the latest words give way to visible text in one move`, ending);
      // The line and the opening, and the question over them, unless the opening stayed where it was painted. High up in
      // the view, or lower with the whole answer in it down to its last row.
      const said = await p.eval(`${t}.querySelector('.item-fold .turn-fold-sum')?.textContent`);
      check((end.question && end.sum === said || ending.openings.length === 1) && /^Done · 4 of 4 · \d+s · audit\.py changed$/.test(said) && !end.work && end.y >= 0 && (end.y < end.height * .45 || (end.answer && end.end)),
        `${name} the question, one line and the answer opening are in view at idle`, { said, end, ending });
      check(!ending.late && !ending.swapped && ending.settled.length === 1, `${name} the work folds with the answer without replacing it or settling twice`, ending);
      // One tap: the plan, four steps ticked, and everything it said and did, the status report in its place. One
      // tap on the line folds it all again.
      const opened = await p.eval(`(async () => {
        const el = ${t}, answer = [...el.querySelectorAll('.msg-assistant')].at(-1), line = el.querySelector('.work-head');
        const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const rows = () => [...el.querySelectorAll('.transcript-inner > .work-history')], at = words => rows().findIndex(r => r.textContent.includes(words));
        line.click(); await frames();
        const out = { open: line.getAttribute('aria-expanded'), done: el.querySelectorAll('.plan-inside .plan-stop[data-state=done]').length, same: answer.isConnected,
          order: ['Pulling the criteria', 'All five checks are still running', 'Status so far', 'The registry hit its rate limit'].map(at), steps: el.querySelectorAll('.work-step .step-words').length };
        line.click(); await frames();
        out.folded = !el.querySelector('.plan-block, .work-note, .work-report, .work-history') && answer.isConnected;
        return out;
      })()`);
      check(opened.open === 'true' && opened.done === 4 && opened.steps >= 20 && opened.order.every((n, k) => n >= 0 && (!k || n > opened.order[k - 1])) && opened.same && opened.folded,
        `${name} one tap shows all four ticks and every message and step above the same answer, the report where it was sent`, opened);

      const long = 'Here is the longer answer.\n\n' + 'A paragraph with enough detail to wrap even in a fairly wide column.\n\n'.repeat(40);
      const write = (id, text, finish) => rpc('mock_stream_delta', { session_id: id, text, finish });
      await write(chat.id, long);
      const start = await wait(`${t}.querySelector('.work-stream p')?.textContent === 'Here is the longer answer.'`);
      check(atTop(start) && start.gap > 150 && start.ways.join() === 'Latest', `${name} a tall answer stops at its own first line`, start);
      await write(chat.id, 'And a little more.\n\n'.repeat(10));
      const more = await wait(`${t}.textContent.includes('And a little more.')`);
      await write(chat.id, '', true);
      const saved = await wait(done);
      await sleep(400);
      check(more.gap > start.gap + 100 && [more, saved, await measure(p)].every(s => atTop(s) && s.text === start.text && Math.abs(s.y - start.y) <= 1 && s.ways.join() === 'Latest'), `${name} more text, commit and idle keep the same opening and one way back`, { start, more, saved });

      // Leave while the plan is still starting, before even the status report. A new question
      // sent from outside this pane is not another reply and cannot take this reader to the end.
      const reader = await rpc('mock_session', { title: 'Reading earlier', entries: [{ kind: 'user', text: 'Earlier question' }, { kind: 'assistant', text: long }] });
      await open(reader.id);
      await ask(reader.id);
      await p.waitFor(`${t}.querySelector('.plan-now[data-state="in_progress"]')`);
      const box = await p.box('.pane.focused .transcript');
      await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.cx, y: box.cy, deltaX: 0, deltaY: -700 });
      const away = await wait(`document.querySelector('.pane.focused .jump-latest')`);
      await p.eval(`(() => {
        const el = ${t}, y = el.getBoundingClientRect().top;
        const mark = [...el.querySelectorAll('.md p')].find(n => n.getBoundingClientRect().top >= y);
        const at = mark.getBoundingClientRect().top;
        const path = window.readPath = { samples: 0, drift: 0, missing: 0 };
        function tick() {
          if (path.stop) return;
          path.samples++;
          if (!mark.isConnected || el.parentElement.querySelectorAll('.jump-latest').length !== 1) path.missing++;
          path.drift = Math.max(path.drift, Math.abs(mark.getBoundingClientRect().top - at));
          requestAnimationFrame(tick);
        }
        tick();
      })()`);
      const working = await wait(waiting);
      check(away.gap > 500 && away.ways.join() === 'Latest' && working.ways.join() === 'Latest', `${name} work notes and the status report are not unread messages`, { away, working });
      const one = await wait(`${done} && ${t}.textContent.includes('audit.json')`);
      check(one.ways.join() === '1 new message', `${name} one completed answer below`, one);
      check(one.plan && one.report, `${name} a reader who scrolled away keeps the plan and the report where they were`, one);
      await write(reader.id, 'Another reply.');
      await p.waitFor(`${t}.querySelector('.work-stream')`);
      await write(reader.id, '', true);
      const two = await wait(done);
      check(two.ways.join() === '2 new messages', `${name} two turns below`, two);
      const path = await p.eval('(readPath.stop = true, readPath)');
      check(path.samples > 10 && path.drift <= 1 && !path.missing, `${name} the reader stays put through both turns with exactly one way back`, path);
      for (const stop of [false, true]) {
        const { id } = await rpc('create_session', { title: stop ? 'Stopped early' : 'Reading a step' });
        await open(id);
        await ask(id);
        await p.waitFor(`${t}.querySelector('.turn-fold.live .plan-bar')?.getAttribute('aria-label') === 'step 2 of 4'`, 20000);
        if (stop) {
          await rpc('abort', { session_id: id });
          await p.waitFor(`!${t}.querySelector('.turn-fold.live') && ${t}.innerText.includes('Stopped')`);
          // One line, as every turn that has ended: here how far it came. The plan is a tap away.
          const stopped = await p.eval(`(async () => {
            const line = ${t}.querySelector('.work-head'), said = line.querySelector('.turn-fold-sum').innerText, closed = !${t}.querySelector('.plan-block');
            line.click(); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            return { said, closed, plan: [...${t}.querySelectorAll('.plan-inside .plan-stop')].map(e => e.dataset.state) };
          })()`);
          check(/^Paused at “Audit every crate[^”]*”$/.test(stopped.said) && stopped.closed && stopped.plan.join() === 'done,in_progress,pending,pending', `${name} stopping without an answer says where the plan stopped, and keeps it a tap away`, stopped);
        } else {
          await p.eval(`(async () => {
            ${t}.querySelector('.work-head').click();
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            window.stepRead = [...${t}.querySelectorAll('.work-step .tool-head')].find(e => e.textContent.includes('DECISIONS.md'));
            stepRead.click();
          })()`);
          await wait(`${done} && ${t}.textContent.includes('audit.json')`);
          check(await p.eval(`stepRead.isConnected && stepRead.getAttribute('aria-expanded') === 'true' && ${t}.querySelector('.work-head').getAttribute('aria-expanded') === 'true' && !!${t}.querySelector('.work-history')`),
            `${name} work and a step opened by hand stay open through the answer`);
        }
      }
      if (name === 'foldw') {
        for (const [kind, prompt, selector] of [['approval', 'Deploy to staging', '.approval'], ['question', 'Show the board with a choice', '.chat-ask .ask'], ['question with history', 'Show the board with a choice', '.chat-ask .ask']]) {
          const { id } = kind.endsWith('history')
            ? await rpc('mock_session', { title: kind, entries: [{ kind:'user', text:'Check this' }, { kind:'assistant', text:long }] })
            : await rpc('create_session', { title: kind });
          if (kind === 'approval') await rpc('update_session', { session_id: id, permission: 'ask' });
          await open(id);
          await rpc('send', { session_id: id, content: [{ type: 'text', text: prompt }] });
          // (While it waits, the turn's line only says how much was done before that.)
          await p.waitFor(`${t}.querySelector('${selector}') && /^(\\d+ actions?)?$/.test(${t}.querySelector('.turn-fold.live .turn-fold-now')?.textContent)`, 20000);
          await sleep(1000);
          await p.theme('light');
          await sleep(250);
          const pos = await p.eval(`(() => {
            const el = ${t}, box = el.getBoundingClientRect();
            const line = el.querySelector('.turn-fold.live .turn-fold-now').getBoundingClientRect();
            const card = el.querySelector('${selector}').getBoundingClientRect();
            return { top: line.top - box.top, bottom: box.bottom - card.bottom, height: box.height, width: box.width, end: el.scrollHeight - el.clientHeight - el.scrollTop, reserve: el.querySelector('.transcript-inner').style.minHeight };
          })()`);
          console.log(kind, JSON.stringify(pos));
          check(pos.width < 400 && pos.top >= -1 && pos.bottom >= -1, `split Fold shows the turn's line and ${kind} together`, pos);
          await rpc('abort', { session_id: id });
        }
      }
      check(!p.errors.length, `${name} no browser errors`, p.errors);
    } finally { await p.close(); }
  }
  c.close();
  finish();
});
