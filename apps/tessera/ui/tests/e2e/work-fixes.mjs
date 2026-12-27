// The work of a turn where it once went wrong: a Claude Code style task list,
// an answer said with the turn's last call, a report in a turn without a plan, an unfinished plan and
// an unrelated question, the live line as a disclosure, opened rows that stay open and can be closed.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const view = '.pane.focused .transcript-inner';
const ended = `!document.querySelector('${view} .turn-fold.live') && !!document.querySelector('${view} .turn-foot.last')`;

// Unlabelled prose kept as part of the saved answer. The first set of results
// stays on the page in its own right, unlike a labelled progress update.
function watchReport() {
  const out = window.report = { samples: 0, node: null, swapped: false, top: null, drift: 0, above: false, done: false, gone: 0 };
  let node, end;
  function sample() {
    const content = document.querySelector('.pane.focused .transcript-inner');
    if (!content) return;
    // End the observation with the turn even if the report went missing. Report
    // a lost or replaced node as such, not as a timeout waiting for idle.
    if (!content.querySelector('.turn-fold.live') && content.querySelector('.turn-foot.last')) {
      end ??= performance.now();
      if (performance.now() - end > 1000) { out.done = true; observer.disconnect(); }
    }
    const found = [...content.querySelectorAll('.msg-assistant')].find(e => e.textContent.includes('The first three checks passed'));

    if (!found && !node) return;
    out.samples++;
    node ??= found;
    if (!found || found !== node || !node.isConnected) { out.swapped = true; out.gone++; return; }
    const first = node.querySelector('p');
    const y = first.getBoundingClientRect().top - content.getBoundingClientRect().top;
    out.top ??= y;
    out.drift = Math.max(out.drift, Math.abs(y - out.top));
    const head = content.querySelector('.item-fold .work-head');
    if (head && head.getClientRects().length && !(head.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) out.above = true;
  }
  const observer = new MutationObserver(sample);
  observer.observe(document.querySelector('.pane.focused'), { childList: true, subtree: true, characterData: true });
  (function frame() { if (!out.done) { sample(); requestAnimationFrame(frame); } })();
}

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device(), c = await wsClient('Work fixes');
  try {
    // A short phone screen: a running plan with its list opened is taller than the view.
    await p.viewport(412, 560, true, 2.625);
    await signIn(p, 'Work fixes');
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
    const open = async (title) => {
      const { result } = await c.rpc('create_session', { title });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${result.id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${result.id}']?.loaded)`);
      await p.eval(`Promise.all([document.fonts.ready, __mod('components/chat/LiveNotes.tsx'), __mod('lib/liveToolLabel.ts')]).then(() => true)`);
      await p.eval(`new Promise(resolve => setTimeout(() => requestIdleCallback(() => resolve(true)), 500))`);
      return result.id;
    };
    const say = (id, text) => c.rpc('send', { session_id: id, content: [{ type: 'text', text }] });
    // A scene that cannot run is one failed check: the scenes after it still say what they find.
    const scene = async (name, body) => {
      try { await body(); } catch (e) { check(false, `${name}: the scene ran to its end`, String(e?.message ?? e).slice(0, 300)); }
      await p.viewport(412, 560, true, 2.625);
    };
    const frames = (n = 2) => p.eval(`new Promise(r => { let k = ${n}; (function f() { k-- ? requestAnimationFrame(f) : r(true); })(); })`);

    await scene('stop during a command', async () => {
      const id = await open('Server tests');
      await say(id, 'run the tests of the server crate');
      await p.waitFor(`document.querySelector('${view} .turn-fold-now')?.textContent.includes('Running')`);
      await p.click('.pane.focused .composer [aria-label=Stop]');
      await p.waitFor(ended);
      check(await p.eval(`document.querySelector('${view}').innerText.includes('Stopped') && !document.querySelector('${view} .turn-fold-failed')`), 'stopping a command does not count as a failure');
      await p.click(`${view} .work-head`);
      const head = `${view} .work-step .tool-head`;
      await p.waitFor(`document.querySelector('${head}')`);
      await p.click(head);
      const opened = await p.eval(`(() => {
        const t = document.querySelector('${view} .work-step .tool');
        return { status: t.dataset.status, warning: !!t.querySelector('.step-failed, .badge-err, .tool-pre.err'), text: t.innerText, body: !!t.querySelector('.tool-body') };
      })()`);
      check(opened.status === 'stopped' && opened.body && !opened.warning && /\bstopped\b/.test(opened.text) && !opened.text.includes('Error'), 'the opened command is marked stopped without warning ink', opened);
    });

    await scene('a Claude Code style task list', async () => {
    // ── a Claude Code style task list ──
    const a = await open('Task list');
    const tasks = ['Read the release notes', 'Update the version numbers', 'Run the release checks'];
    await say(a, 'Get the release ready and keep a task list');
    // Closed, the plan names the one task at hand, and its bar says which one that is.
    await p.waitFor(`document.querySelector('${view} .plan-bar')?.getAttribute('aria-label') === 'step 2 of 3' && !!document.querySelector('${view} .plan-now[data-state="in_progress"]')`, 40000);
    const running = await p.eval(`(() => {
      const steps = [...document.querySelectorAll('${view} .plan-step')];
      return { names: steps.map(e => e.innerText.trim()), mark: steps[0]?.querySelector('.plan-mark').getAttribute('aria-label'), bar: [...document.querySelectorAll('${view} .plan-bar i')].map(e => e.dataset.state) };
    })()`);
    check(running.names.join() === tasks[1] && running.mark === 'In progress' && running.bar.join() === 'done,in_progress,pending', 'the closed plan names the one task being worked on, after the finished one', running);
    const voice = await p.eval(`(() => {
      const pane = document.querySelector('.pane.focused');
      const said = [...pane.querySelectorAll('.transcript [aria-live]')];
      return { labels: pane.querySelectorAll(':is(.activity, .turn-fold-now):is([role="status"], [aria-live])').length,
        regions: said.length, polite: said[0]?.getAttribute('aria-live'), atomic: said[0]?.getAttribute('aria-atomic'), text: said[0]?.textContent };
    })()`);
    check(voice.labels === 0 && voice.regions === 1 && voice.polite === 'polite' && voice.atomic === 'true' && voice.text === '', 'the action line is not a live region: one polite, atomic status, silent while the agent works', voice);
    // The plan opens by its own line, the work by its own: neither opens the other.
    const plan = await p.eval(`(async () => {
      const t = document.querySelector('${view}'), high = e => e.getBoundingClientRect().height;
      t.querySelector('.plan-heading').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const stops = [...t.querySelectorAll('.plan-stop')], steps = stops.map(e => e.querySelector('.plan-step'));
      return { names: steps.map(e => e.querySelector('.step-name').textContent), marks: steps.map(e => e.querySelector('.plan-mark').getAttribute('aria-label')),
        current: stops.filter(e => e.getAttribute('aria-current') === 'step').map(e => e.dataset.state), work: t.querySelectorAll('.work-history').length,
        plain: steps.every(e => e.tagName !== 'BUTTON' && !e.hasAttribute('role') && e.tabIndex < 0),
        touch: document.documentElement.hasAttribute('data-touch'), line: high(t.querySelector('.work-head')), heading: high(t.querySelector('.plan-heading')) };
    })()`);
    check(plan.names.join() === tasks.join() && /^(Done,)+In progress(,Not started)*$/.test(plan.marks.join()) && plan.current.join() === 'in_progress', 'opened, the plan lists every task with its state in words, and the running one is marked as the current one', plan);
    check(plan.plain && !plan.work, 'a task whose name says it all is a plain row, and opening the plan does not open the work', plan);
    check(plan.touch && plan.line === 44 && plan.heading >= 44, 'under a finger the line and the plan are full targets', plan);
    await p.eval(`document.querySelector('${view} .work-head').click()`);
    const row = `[...document.querySelectorAll('${view} .work-step')].find(e => e.querySelector('.step-code')?.textContent.includes('old_name'))`;
    await p.waitFor(`!!${row}`, 4000);
    const command = await p.eval(`(async () => {
      window.openedRow = ${row};
      openedRow.querySelector('.tool-head').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { live: !!document.querySelector('${view} .turn-fold.live'), body: openedRow.querySelector('.tool-body')?.innerText ?? '' };
    })()`);
    check(command.live && command.body.includes('rg -n "old_name" crates') && /Output · [\d.]+s\s+ok/.test(command.body), 'while the turn goes on, one tap on the line and one on a row show a command and what it printed', command);
    await p.waitFor(ended, 60000);
    await sleep(400);
    const story = await p.eval(`__mod('lib/store.ts').then(m => {
      const t = document.querySelector('${view}'), moves = {};
      for (const e of m.state.sessions['${a}'].entries) if (e.kind === 'assistant') for (const c of e.content) if (c.type === 'tool_call' && c.name === 'TaskUpdate') (moves[c.arguments.taskId] ??= []).push(e.ts);
      return {
        rows: [...t.querySelectorAll(':scope > .work-history')].map(e => e.matches('.work-step') ? e.querySelector('.step-words, .thinking-preview').textContent.trim() : 'Said: ' + e.innerText.trim().slice(0, 12)),
        count: t.querySelector('.plan-progress')?.textContent, marks: [...t.querySelectorAll('.plan-stop .plan-mark')].map(e => e.getAttribute('aria-label')),
        times: [...t.querySelectorAll('.plan-stop .step-time')].map(e => !!e.textContent), took: Object.values(moves).map(([from, to]) => to - from >= 1000),
        same: openedRow.isConnected && !!openedRow.querySelector('.tool.open .tool-body') && [...t.querySelectorAll('.turn-fold-head')].every(e => e.getAttribute('aria-expanded') === 'true'),
        current: !!t.querySelector('[aria-current="step"]'),
        answer: [...t.querySelectorAll(':scope > .item:not(.item-fold,.work-note,.work-history) .msg-assistant')].map(e => e.textContent.trim().slice(0, 28)),
      };
    })`);
    console.log('task list', JSON.stringify(story));
    check(story.rows.join('|') === ['Said: Three things', 'Read CHANGELOG.md', 'Said: The notes li', 'rg -n "old_name" crates', 'rg -n "legacy_mode" crates apps', 'Edited Cargo.toml', 'Said: Status so fa', 'Said: The manifest', 'Edited package.json', 'Ran the tests'].join('|'),
      'the opened turn is what was said and done, a row each, in the order it happened, the report where it was said', story.rows);
    check(story.count === '3 of 3 done' && story.marks.join() === 'Done,Done,Done' && story.times.join() === story.took.join() && story.times.some(Boolean), 'each task is ticked, with its time where it took a second or more', story);
    check(story.same, 'what the reader opened (the plan, the work, a row in it) is still open, the same row, when the turn has ended', story);
    check(await p.eval(`document.querySelector('.pane.focused .transcript [aria-live]').textContent`) === 'The reply is ready', 'the end of the turn is said once, in plain words');
    const wrap = await p.eval(`CSS.supports('text-wrap-style', 'pretty') ? getComputedStyle(document.querySelector('${view} .msg-assistant p')).textWrapStyle : 'unsupported'`);
    check(wrap === 'auto' || wrap === 'unsupported', 'text in the conversation breaks its lines the ordinary way', wrap);
    check(!story.current && story.answer.length === 1 && story.answer[0].startsWith('The release is ready'), 'the answer follows the work, and no step is current once the turn ended', story.answer);

    // ── the next message leaves it to the reader; opening a folded turn slides nothing; a search result opens it at its place ──
    await say(a, 'Thank you');
    await p.waitFor(`document.querySelectorAll('${view} .item-user').length === 2`, 30000);
    await p.waitFor(ended, 30000);
    await sleep(300);
    check(await p.eval(`openedRow.isConnected && !!openedRow.querySelector('.tool-body') && document.querySelectorAll('${view} .plan-stop').length === 3`), 'after the next message what the reader opened in the turn before stays open');
    // A line opened while the agent worked is open for the next turn too, until its reader closes it.
    const next = `[...document.querySelectorAll('${view} .item-fold .work-head')].at(-1)`;
    check(await p.eval(`document.querySelectorAll('${view} .item-fold .work-head').length === 2 && ${next}.getAttribute('aria-expanded') === 'true'`), 'the line opened at work is open for the next turn too');
    await p.eval(`${next}.click()`);
    for (const line of ['.work-head', '.plan-heading']) await p.eval(`document.querySelector('${view} ${line}').click()`);
    await frames(3);
    const folded = await p.eval(`document.querySelector('${view} .turn-fold-sum').innerText.trim()`);
    check(/^Done · 3 of 3 · (\d+m )?\d+s( · 2 files changed)?$/.test(folded) && await p.eval(`!document.querySelector('${view} :is(.work-history, .plan-block)')`), 'put away, the plan is in the line, which says how many tasks finished and how long they took', folded);
    const slid = await p.eval(`new Promise(resolve => {
      const head = document.querySelector('${view} .work-head');
      const moved = new Set();
      const look = () => { for (const a of document.getAnimations()) { const t = a.effect?.target; if (t?.closest?.('.transcript-inner') && a.effect.getKeyframes().some(k => k.transform && k.transform !== 'none') && t.matches('.transcript-inner > *')) moved.add(t.className); } };
      head.click();
      let n = 0;
      (function f() { look(); ++n < 12 ? requestAnimationFrame(f) : resolve({ moved: [...moved], open: head.getAttribute('aria-expanded'), rows: document.querySelectorAll('${view} > .work-history').length }); })();
    })`);
    check(slid.open === 'true' && slid.rows === story.rows.length && !slid.moved.length, 'opening a folded turn slides no row over what it opened', slid);
    await p.eval(`document.querySelector('${view} .work-head').click()`);
    await frames(3);
    const seq = await p.eval(`__mod('lib/store.ts').then(m => m.state.sessions['${a}'].entries.find(e => e.kind === 'assistant' && e.content.some(p => p.type === 'tool_call' && /old_name/.test(JSON.stringify(p.arguments))))?.seq)`);
    await p.eval(`Promise.all([__mod('lib/ui.ts'), __mod('lib/workspace.ts')]).then(([u, w]) => { u.setJumpTarget({ paneId: w.workspace.focused(), sessionId: '${a}', seq: ${seq} }); return true; })`);
    await p.waitFor(`!!document.querySelector('${view} .flash')`, 10000);
    await sleep(300);
    const found = await p.eval(`(() => {
      const e = document.querySelector('${view} .work-history [data-seq="${seq}"]'), r = e?.getBoundingClientRect(), box = document.querySelector('.pane.focused .transcript').getBoundingClientRect();
      return { text: e?.innerText.slice(0, 40), seen: !!r && r.top >= box.top && r.bottom <= box.bottom, commands: [...document.querySelectorAll('${view} .step-code')].map(e => e.textContent) };
    })()`);
    check(found.text?.startsWith('The notes list two') && found.seen && found.commands[0]?.includes('old_name'), 'a search result opens the turn at the place it found', found);
    await p.eval(`document.querySelector('${view} .work-head').click()`);
    await frames(3);
    check(await p.eval(`!document.querySelector('${view} :is(.work-history, .plan-stop)') && !!document.querySelector('${view} .turn-fold-sum')`), '…and its line closes it again');

    });
    await scene('the live line', async () => {
    // ── the live line opens the running turn's work in place ──
    const f = await open('Live line');
    await p.viewport(412, 400, true, 2.625);
    await say(f, 'Get the release ready and keep a task list');
    await p.waitFor(`document.querySelector('${view} .plan-bar')?.getAttribute('aria-label') === 'step 2 of 3'`, 40000);
    const line = await p.eval(`new Promise(resolve => {
      const scroller = document.querySelector('.pane.focused .transcript'), box = scroller.getBoundingClientRect();
      const head = () => document.querySelector('${view} .turn-fold.live .work-head'); // (drawn anew by its first opening)
      const at = () => head().getBoundingClientRect().top - box.top, gap = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const before = { head: at(), gap: gap(), last: scroller.scrollTop };
      head().click();
      // At rest: it gives way in 180 ms.
      let y = at(), still = 0;
      const look = () => {
        still = Math.abs(at() - y) < .1 ? still + 1 : 0;
        y = at();
        if (still < 14) return requestAnimationFrame(look);
        resolve({ live: !!document.querySelector('${view} .turn-fold.live'), before, head: at(), open: head().getAttribute('aria-expanded'), gap: gap(), rows: document.querySelectorAll('${view} .work-history').length, seen: box.bottom - head().getBoundingClientRect().bottom });
      };
      requestAnimationFrame(look);
    })`);
    console.log('line', JSON.stringify(line));
    // The line stays under the finger. It gives way upward only where hardly anything it opens would be seen, at most to 16 px under the top of the view.
    check(line.live && line.open === 'true' && line.rows >= 3 && line.head <= line.before.head + 1 && line.head >= 15, 'a tap on the live line opens the work under it, and the line stays in view', line);
    check(line.gap <= 1 || Math.abs(line.head - 16) <= 1 || (Math.abs(line.head - line.before.head) <= 1.5 && line.seen >= 96), '…where it was pressed, with some of the work in view under it', line);
    await p.waitFor(ended, 60000);
    await p.viewport(412, 560, true, 2.625);

    });
    await scene('the answer said with the last call', async () => {
    // ── the answer said with the last call ──
    for (const [name, ask, closing] of [['a closing line', 'Get the release ready, keep a task list, with the answer before the last tick', true], ['nothing', 'Get the release ready, keep a task list, and nothing after', false]]) {
      const b = await open(`Answer then ${name}`);
      // From its first paint to a second after the turn, the same answer node through the fold.
      await p.eval(`(() => {
        const out = window.told = { samples: 0, swapped: false, hidden: 0, drift: 0, done: false };
        let node, top, end, finished;
        const sample = () => {
          const content = document.querySelector('${view}');
          const found = content && [...content.querySelectorAll('.msg-assistant')].find(e => e.textContent.includes('The release is ready to tag'));
          if (!found && !node) return;
          out.samples++;
          node ??= found;
          // Its plan folds away above it as the turn ends: from then on it has its second place.
          if (!content.querySelector('.turn-fold.live')) end ??= performance.now();
          if (end && content.querySelector('.turn-foot.last') && performance.now() - end > 1000) { out.done = true; observer.disconnect(); }
          if (found !== node) out.swapped = true;
          if (!node.isConnected || !node.getClientRects().length) { out.hidden++; return; }
          const y = node.querySelector('p').getBoundingClientRect().top - content.getBoundingClientRect().top;
          if (end) finished ??= y;
          else top ??= y;
          out.drift = Math.max(out.drift, Math.abs(y - (end ? finished : top)));
        };
        const observer = new MutationObserver(sample);
        observer.observe(document.querySelector('.pane.focused'), { childList: true, subtree: true, characterData: true });
        (function frame() { if (!out.done) { sample(); requestAnimationFrame(frame); } })();
        return true;
      })()`);
      await say(b, ask);
      await p.waitFor('told.done', 60000).catch(async () => console.log('  the turn did not end:', JSON.stringify(await p.eval(`({ told: window.told ?? null, live: !!document.querySelector('${view} .turn-fold.live'), foot: !!document.querySelector('${view} .turn-foot.last'), text: document.querySelector('${view}')?.innerText.slice(-400) })`))));
      const told = await p.eval('window.told ?? { samples: 0 }');
      console.log('answer with the last tick', JSON.stringify(told));
      check(told.samples > 20 && !told.swapped && !told.hidden && told.drift < 1, `a full answer that only ticks the plan stays in view from its first word, the same node, moving only at the fold (${name} after it)`, told);
      const said = await p.eval(`[...document.querySelectorAll('${view} > .item:not(.item-fold,.work-note,.work-history) .msg-assistant')].filter(e => e.getClientRects().length).map(e => e.textContent.trim().slice(0, 24))`);
      check(said[0]?.startsWith('The release is ready') && (closing ? said[1]?.startsWith('All three tasks are done') && said.length === 2 : said.length === 1), `an answer said with the turn's last call is on the page after the turn (${name} after it)`, said);
    }

    });
    await scene('a report without a plan', async () => {
    // ── a turn without a plan: its report stays the row it was ──
    const r = await open('Reports');
    await p.eval(`(${watchReport.toString()})()`);
    await say(r, 'Run the checks and report as you go');
    const started = Date.now();
    await p.waitFor('report.done', 60000);
    const rep = await p.eval('report');
    console.log('report', Date.now() - started, JSON.stringify(rep));
    check(rep.samples > 20 && !rep.swapped && rep.drift < 1, 'a report in a turn without a plan is one node that never moves while the work goes on', rep);
    check(!rep.above, '…and it stays under the turn\'s line', rep);

    });
    await scene('a visual placed in a report', async () => {
    // ── a report with a visual placed in it keeps the visual when the work goes on ──
    const v = await open('Placed visual');
    await say(v, 'draw the comparison and place it in the answer, then carry on');
    await p.waitFor(`!!document.querySelector('${view} .md-answer .ivis iframe, ${view} .md-answer .ivis img, ${view} .md-answer .ivis .md')`, 40000);
    await p.eval(`window.placedVisual = document.querySelector('${view} .md-answer .ivis'); true`);
    // The message is committed and the next command runs: the turn is still live.
    await p.waitFor(`!!document.querySelector('${view} .turn-fold.live') && __mod('lib/store.ts').then(m => Object.values(m.state.sessions['${v}'].running).some(r => r.name === 'bash'))`, 40000);
    await sleep(700);
    const during = await p.eval(`(() => ({
      same: placedVisual.isConnected && !!placedVisual.closest('.md-answer'),
      visuals: document.querySelectorAll('${view} .ivis').length,
      cards: [...document.querySelectorAll('${view} .board-card')].filter(e => e.getClientRects().length).length,
      fence: /wb_[a-z0-9]+/.test(document.querySelector('${view}').innerText),
    }))()`);
    console.log('placed', JSON.stringify(during));
    check(during.same && during.visuals === 1 && !during.cards && !during.fence, 'a visual placed in a report stays in it, the same frame, while the work goes on', during);
    await p.waitFor(ended, 40000);
    await sleep(500);
    check(await p.eval(`placedVisual.isConnected && document.querySelectorAll('${view} .ivis').length === 1`), '…and to the end of the turn');

    });
    // ── the follower: a long answer keeps its opening, also under a resting finger and a changed view ──
    let l;
    const para = n => `Paragraph ${n} keeps going for a few lines so that it wraps on a narrow screen, and says nothing more than that it is paragraph ${n} of this reply.\n\n`;
    const delta = (id, text, more = {}) => c.rpc('mock_stream_delta', { session_id: id, text, ...more });
    // Where the reply's first paragraph is in the view, once it can be seen.
    const opening = (marker = 'Paragraph 1 ') => p.eval(`(() => {
      const content = document.querySelector('${view}'), scroller = content.parentElement, box = scroller.getBoundingClientRect();
      const msg = [...content.querySelectorAll(':scope > .item:not(.item-fold,.work-note,.work-history) .msg-assistant')].find(e => e.textContent.includes(${JSON.stringify(marker)}));
      const first = msg?.querySelector('p');
      if (!first || msg.closest('.making-room') || content.querySelector('.making-room')) return null;
      const y = first.getBoundingClientRect().top;
      return { y: Math.round(y * 10) / 10, offset: y - box.top, seen: y >= box.top - 1 && y < box.bottom, gap: Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
        jump: !!document.querySelector('.pane.focused .jump-latest'), view: Math.round(box.height) };
    })()`);
    const settled = async (marker) => { await sleep(450); await frames(3); return opening(marker); };

    await scene('a long answer', async () => {
    l = await open('Long answer');
    await delta(l, para(1), { prompt: 'Tell me all of it.' });
    const l0 = await settled();
    for (let n = 2; n <= 24; n++) { await delta(l, para(n)); await sleep(40); }
    const l1 = await settled();
    console.log('long', JSON.stringify({ l0, l1 }));
    check(l0?.seen && !l0.jump && l0.gap <= 1 && l1?.seen && Math.abs(l1.offset) < 1, 'a long answer without a plan follows until its first line reaches the top', { l0, l1 });
    check(!!l1 && l1.gap > 100 && l1.jump, '…and offers the way to its end instead of following it', l1);
    await delta(l, '', { finish: true });

    });
    await scene('a resting finger', async () => {
    // A finger comes to rest in the middle of an answer that is being read in place.
    const g = await open('Resting finger');
    await delta(g, para(1), { prompt: 'Tell me all of it.' });
    await settled();
    const at = await p.eval(`(() => { const b = document.querySelector('.pane.focused .transcript').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.bottom - 60) }; })()`);
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    for (let n = 2; n <= 16; n++) { await delta(g, para(n)); await sleep(30); }
    await sleep(200);
    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const g0 = await settled();
    for (let n = 17; n <= 22; n++) { await delta(g, para(n)); await sleep(30); }
    const g1 = await settled();
    console.log('finger', JSON.stringify({ g0, g1 }));
    check(!!g0 && g0.seen && g0.gap > 100, 'an answer that outgrew its room under a resting finger is still in view when the finger lifts', g0);
    check(!!g0 && !!g1 && Math.abs(g1.y - g0.y) < 1 && g1.gap > g0.gap, '…and holds there while it grows', { g0, g1 });
    await delta(g, '', { finish: true });
    await p.waitFor(ended, 20000);
    // The next answer begins under the finger: nothing moves, and its room is made when the finger lifts.
    await p.eval(`document.querySelector('.pane.focused .transcript').focus()`);
    await p.key('End', 'End', 0, 35);
    await p.waitFor(`(() => { const t = document.querySelector('.pane.focused .transcript'); return t.scrollHeight - t.scrollTop - t.clientHeight <= 1; })()`);
    const section = n => `Section ${n} goes on for a few lines so that it wraps on a narrow screen, and says nothing more than that it is section ${n} of this reply.\n\n`;
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await delta(g, section(1), { prompt: 'And the rest.' });
    for (let n = 2; n <= 14; n++) { await delta(g, section(n)); await sleep(30); }
    await sleep(250);
    const h0 = await opening('Section 1 ');
    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const h1 = await settled('Section 1 ');
    for (let n = 15; n <= 20; n++) { await delta(g, section(n)); await sleep(30); }
    const h2 = await settled('Section 1 ');
    console.log('finger at the start', JSON.stringify({ h0, h1, h2 }));
    check(!!h1 && h1.seen && h1.gap > 100, 'an answer that began under a resting finger is in view when the finger lifts, not left behind for its end', { h0, h1 });
    check(!!h1 && !!h2 && Math.abs(h2.y - h1.y) < 1, '…and holds there while it grows', { h1, h2 });
    await delta(g, '', { finish: true });

    });
    await scene('a view that changes size', async () => {
    // In the long chat, back at its end: the next answer starts at the bottom, in room made for it.
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${l}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`!!document.querySelector('${view} .msg-assistant')?.textContent.includes('Paragraph 24')`);
    await sleep(400);
    await p.eval(`document.querySelector('.pane.focused .transcript').focus()`);
    await p.key('End', 'End', 0, 35);
    await p.waitFor(`(() => { const t = document.querySelector('.pane.focused .transcript'); return t.scrollHeight - t.scrollTop - t.clientHeight <= 1; })()`);
    await delta(l, 'Short reply one.\n\nAnd a second line.\n\n', { prompt: 'Tell me a little.' });
    const z0 = await settled('Short reply one.');
    await p.viewport(412, 470, true, 2.625);
    const z1 = await settled('Short reply one.');
    await p.viewport(412, 560, true, 2.625);
    const z2 = await settled('Short reply one.');
    console.log('resize', JSON.stringify({ z0, z1, z2 }));
    check(!!z0 && z0.seen && z0.gap <= 1 && !z0.jump, 'a short answer at the end of a long chat starts in view, followed', z0);
    check(!!z0 && !!z1 && z1.view < z0.view - 50 && Math.abs(z1.y - z0.y) <= 1 && !z1.jump && z1.gap <= 1, 'a view made shorter while the answer is written leaves its first line where it is, still followed', { z0, z1 });
    check(!!z2 && Math.abs(z2.y - z0.y) <= 1 && !z2.jump && z2.gap <= 1, '…and so does making it taller again', { z0, z2 });
    await delta(l, '', { finish: true });

    });
    await scene('hidden work', async () => {
    // ── work in chats hidden, chosen earlier: the line of the turn just watched stays when it ends ──
    const o = await open('Hidden work');
    const work = shown => p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('work', '${shown}'))`);
    await work('hidden');
    await say(o, 'run the tests of the server crate');
    await p.waitFor(`!!document.querySelector('${view} .item-fold .work-head')?.getClientRects().length`, 30000);
    await p.eval(`(() => { const head = document.querySelector('${view} .item-fold .work-head'); window.headTop = head.getBoundingClientRect().top - head.closest('.transcript-inner').getBoundingClientRect().top; return true; })()`);
    await p.waitFor(ended, 40000);
    await sleep(1100);
    const kept = await p.eval(`(() => { const head = document.querySelector('${view} .item-fold .work-head'); return { shown: !!head?.getClientRects().length, text: head?.textContent.trim(), moved: head ? Math.abs(head.getBoundingClientRect().top - head.closest('.transcript-inner').getBoundingClientRect().top - headTop) : null }; })()`);
    check(kept.shown && /^Worked/.test(kept.text) && kept.moved < 1, 'with work hidden from before, the line of a turn without a plan stays when the turn ends', kept);
    await work('line');
    await work('hidden');
    await frames(3);
    check(await p.eval(`!document.querySelector('${view} .item-fold').getClientRects().length && document.querySelectorAll('${view} .msg-assistant').length > 0`), '…and asking for that again hides it, not the answer');
    await work('line');

    });
    // Read from its beginning: what it did first is right under its line, however much came after.
    await scene('a long turn, finished', async () => {
      const id = 'ses_eighty_actions', name = n => `Read part-${n}.rs`;
      await mock('/__mock/live-wall', { phase: 'seed', id, title: 'Eighty files', ask: 'Go through all the files', turn: Array.from({ length: 16 }, (_, i) => ({ calls: [1, 2, 3, 4, 5].map(n => ['read', { path: `src/part-${i * 5 + n}.rs` }]) })) });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${id}']?.loaded)`);
      await mock('/__mock/live-wall', { phase: 'answer', text: 'All eighty files are read, and none of them needs a change.' });
      await mock('/__mock/live-wall', { phase: 'finish' });
      await p.waitFor(ended);
      await p.click(`${view} .work-head`);
      await p.waitFor(`document.querySelectorAll('${view} .work-step').length > 50`);
      const read = () => p.eval(`(() => {
        const under = document.querySelector('${view} .item-fold').nextElementSibling;
        return { line: document.querySelector('${view} .turn-fold-sum').textContent, first: under.textContent.trim(), rows: [...document.querySelectorAll('${view} .work-step .step-words')].map(e => e.textContent.trim()) };
      })()`);
      const first = await read();
      check(first.first.startsWith(name(1)) && first.rows[0] === name(1), 'a finished turn of eighty actions opens at the first of them', { line: first.line, first: first.first, rows: first.rows.length, from: first.rows[0], to: first.rows.at(-1) });
      await p.eval(`document.querySelector('${view} .work-earlier button')?.click()`);
      await frames(4);
      const all = await read();
      check(all.rows.join() === Array.from({ length: 80 }, (_, i) => name(i + 1)).join(), '…and shows all eighty to who asks for them, each once and in order', { rows: all.rows.length, from: all.rows[0], to: all.rows.at(-1) });
    });

    await scene('an unfinished plan and an unrelated question', async () => {
    // ── an unfinished plan and an unrelated question ──
    const d = await open('Stopped plan');
    await say(d, 'Get the release ready and keep a task list');
    await p.waitFor(`document.querySelector('${view} .plan-bar')?.getAttribute('aria-label') === 'step 2 of 3'`, 40000);
    await c.rpc('abort', { session_id: d });
    await p.waitFor(`!document.querySelector('${view} .turn-fold.live')`, 20000);
    await sleep(300);
    const stopped = () => p.eval(`(() => { const t = document.querySelector('${view}'); return { line: t.querySelector('.work-head .turn-fold-sum')?.textContent, mark: t.querySelector('.work-head .plan-mark')?.dataset.state, steps: [...t.querySelectorAll('.plan-stop')].map(e => e.dataset.state).join() }; })()`);
    const halted = await stopped();
    check(halted.line === 'Paused at “Update the version numbers”' && halted.mark === 'paused' && !halted.steps, 'the stopped plan stays on its own turn, saying where it paused', halted);
    await p.click(`${view} .work-head`);
    await frames(3);
    const inside = await stopped();
    check(/^done,(in_progress|paused|pending),pending$/.test(inside.steps), '…and opened, its three steps: what is done and what is not', inside);
    await p.click(`${view} .work-head`);
    await frames(3);
    check(await p.eval(`document.querySelector('.pane.focused .transcript [aria-live]').textContent`) === 'Stopped', 'a stopped turn is said as stopped');
    await say(d, 'What is two plus two?');
    await p.waitFor(`document.querySelectorAll('${view} .item-user').length === 2`, 20000);
    await p.waitFor(ended, 40000);
    await sleep(500);
    const after = await p.eval(`(() => {
      const rows = [...document.querySelector('${view}').children];
      const asked = rows.findLastIndex(e => e.matches('.item-user'));
      const later = rows.slice(asked + 1), earlier = rows.slice(0, asked);
      const plan = e => !!e.querySelector('.plan-block') || /of 3|Paused|Get the release/.test(e.querySelector('.turn-fold-head:not([hidden])')?.textContent ?? '');
      return { later: later.some(plan), earlier: earlier.some(plan), text: earlier.map(e => e.querySelector('.turn-fold-head:not([hidden])')?.textContent).filter(Boolean) };
    })()`);
    check(!after.later, 'the unrelated answer does not carry the old plan', after);
    check(after.earlier, '…which stays with the turn that last changed it', after);
    });
    check(!p.errors.length, 'no browser errors', p.errors);
  } finally { c.close(); await p.close(); }
  finish();
});
