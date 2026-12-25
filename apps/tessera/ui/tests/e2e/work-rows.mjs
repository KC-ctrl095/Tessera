// Pause at wire boundaries, not just after a turn. A new node with identical text is a failure.
import { check, device, finish, mock, run, SHOTS, signIn, sleep, wsClient } from './cdp.mjs';

function wire(m, session_id) {
  const s = m.state.sessions[session_id];
  const event = (type, fields) => m.applyEvent({ type, session_id, ...fields });
  const entry = data => event('entry_added', { entry: { seq: s.info.last_seq + 1, ts: Date.now(), ...data } });
  const status = status => m.setState('sessions', session_id, 'info', 'status', status);
  const start = () => event('stream_started', { after_seq: s.info.last_seq, model: s.info.model });
  const delta = delta => event('stream_delta', { delta });
  const text = (text, part = 'text') => { if (!s.streaming) start(); delta({ part, index: 0, text }); };
  const call = (name, id, args, index = 0) => delta({ part: 'tool_call', index, name, id, arguments: args ? JSON.stringify(args) : '' });
  const end = () => event('stream_ended');
  const commit = () => {
    const content = JSON.parse(JSON.stringify(s.streaming.content));
    const tools = content.filter(p => p.type === 'tool_call');
    for (const t of tools) t.arguments = JSON.parse(t.arguments);
    entry({ kind: 'assistant', content, usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, stop: tools.length ? 'tool_use' : 'stop', model: s.info.model });
  };
  const result = (tool, call_id) => entry({ kind: 'tool_result', tool, call_id, is_error: false, content: [{ type: 'text', text: 'OK' }] });
  const plan = (args, id) => { if (!s.streaming) start(); call('task', id, args); end(); commit(); result('task', id); };
  const root = document.querySelector('.pane.focused .transcript-inner');
  const find = word => [...root.querySelectorAll('.msg-assistant, .thinking')].find(e => e.textContent.includes(word));
  const top = el => el.getBoundingClientRect().top - root.getBoundingClientRect().top;
  // A turn has one line, over all it says: with the first step it comes in there, and what was being read goes on
  // right under it, 8 px on. Nothing but its own height (its plan is part of it) may ever move that.
  const line = () => { const l = root.querySelector('.item-fold'); return l?.getClientRects().length ? l.offsetHeight + 8 : 0; };
  const keep = word => {
    const n = window.__n = find(word);
    if (!n) throw new Error(`Missing ${word} in ${root.innerText}`);
    const head = n.querySelector('.thinking-head');
    if (head && head.getAttribute('aria-expanded') !== 'true') head.click();
    const focus = head ?? n;
    if (!head) n.tabIndex = -1;
    focus.focus({ preventScroll: true });
    const p = n.querySelector('.md p') ?? n.querySelector('.md');
    const range = document.createRange();
    // Select actual characters, not a block boundary that can include the
    // newline before the next paragraph when that paragraph appears.
    const chars = document.createTreeWalker(p, NodeFilter.SHOW_TEXT).nextNode();
    range.setStart(chars, 0);
    range.setEnd(chars, chars.length);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const y = top(n) - line(), row = n.closest('.item'), parent = row.parentNode, selected = selection.toString();
    let over = line();
    window.inspect = () => ({
      line: line() - over, came: !over && !!(over = line()),
      same: n.isConnected && n === find(word) && n.closest('.item') === row && row.parentNode === parent && !!n.getClientRects().length,
      top: Math.abs(top(n) - line() - y), focus: document.activeElement === focus,
      selected: !!selected && selection.toString() === selected && n.contains(selection.anchorNode),
      selection: [selected, selection.toString()], paragraph: p.isConnected,
      open: !head || head.getAttribute('aria-expanded') === 'true',
    });
  };

  Object.assign(window, { s, root, start, text, call, end, commit, result, plan, keep, find, entry, running: () => status('running'), idle: () => status('idle'), toggle: () => root.querySelector('.work-head').click() });
}

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device(), c = await wsClient('Stable rows');
  try {
    await p.viewport(1440, 900, false, 1);
    await signIn(p, 'Stable rows');
    await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.server)`);
    await p.eval(`Promise.all([document.fonts.ready, __mod('components/chat/LiveNotes.tsx')]).then(() => true)`);
    const act = code => p.eval(`(async () => { ${code}; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return true; })()`);
    const scene = async (name, test) => {
      const { result: { id } } = await c.rpc('create_session', { title: name });
      await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
      await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${id}']?.loaded)`);
      await c.rpc('mock_stream_delta', { session_id: id, prompt: 'Check the figures.', text: '' });
      await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.sessions['${id}'].streaming && !!document.querySelector('.pane.focused .work-head'))`, 15000);
      await act(`(${wire.toString()})(await __mod('lib/store.ts'), '${id}')`);

      try { await test(); } catch (e) { check(false, name, String(e)); }
      await p.shot(`${SHOTS}/${name}.png`);
    };
    /** `comes`: with this the turn's line, or its plan, comes in over what is read; `folds`: its plan folds into its line. At any other time that keeps its height. */
    const test = async (label, code, { room = 1, comes = false, folds = false } = {}) => {
      await act(code);
      const r = await p.eval('inspect()');
      check(r.same && r.top <= room && (comes ? r.line > 0 : folds ? r.line < 0 : !r.line) && r.focus && r.selected && r.open, label, r);
    };
    const first = `plan({ goal: 'Release', plan: ['Read', 'Edit'], update: { index: 1, status: 'in_progress' } }, 'begin')`;
    const reply = 'The figures agree.\n\nThe first two estimates include shipping.';
    const answer = `text(${JSON.stringify(reply)})`;
    const long = JSON.stringify('The figures agree.\n\n' + 'Each estimate includes the shipping charge.\n\n'.repeat(42));
    const opening = async word => {
      await sleep(500);
      return p.eval(`(() => {
        const el = root.parentElement, first = find('${word}').querySelector('p');
        return { y: first.getBoundingClientRect().top - el.getBoundingClientRect().top,
          gap: el.scrollHeight - el.clientHeight - el.scrollTop,
          ways: [...el.parentElement.querySelectorAll('.jump-latest, .activity-jump')].map(e => e.textContent.trim()) };
      })()`);
    };
    const held = o => Math.abs(o.y) <= 1 && o.gap > 100 && o.ways.join() === 'Latest';
    await scene('older-goal', async () => {
      await act(`(await __mod('lib/store.ts')).setState('sessions', s.info.id, 'info', 'task', { goal: 'Earlier audit', plan: [{text: 'Check dates', status: 'in_progress'}] })`);
      await p.waitFor(`root.querySelector('[data-fold="current-plan"]')`);
      await act(`text(${long})`);
      const live = await opening('figures agree');
      await act('end(); commit(); idle()');
      const saved = await opening('figures agree');
      check(held(live) && held(saved) && await p.eval(`!!root.querySelector('[data-fold="current-plan"]')`), 'a goal with no known turn does not hide the answer opening', { live, saved });
    });
    await scene('answer-after-board', async () => {
      await act(`text('Status so far:\\n\\n' + 'One more estimate to check.\\n\\n'.repeat(42))`);
      const interim = await opening('Status so far');
      await act(`call('whiteboard', 'chart', { action: 'show', markdown: 'Estimates' }, 1); end(); commit(); result('whiteboard', 'chart')`);
      await act(`text(${long})`);
      const next = await opening('figures agree');
      await act('end(); commit(); idle()');
      const saved = await opening('figures agree');
      // When the turn ends its work folds to one line (the board it made stays in view above the answer):
      // the answer's opening stays on screen near the top, with the rest of it still to read below.
      const landed = o => o.y >= -1 && o.y <= 240 && o.gap > 100 && o.ways.join() === 'Latest';
      check(held(interim) && held(next) && landed(saved), 'a board ends the long report and the final answer gets its own opening', { interim, next, saved });
    });
    await scene('answer-before-tick', async () => {
      await act(`text(${long}); end(); commit(); idle()`);
      await act(`root.parentElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }))`);
      await act(`entry({ kind: 'user', content: [{type:'text', text:'And now?'}] }); running(); ${answer}; end(); commit()`);
      await act(`plan({ add_notes: ['Checked both totals'] }, 'tick'); idle()`);
      const label = await p.eval(`[...root.parentElement.parentElement.querySelectorAll('.jump-latest, .activity-jump')].map(e => e.textContent.trim())`);
      const copy = await p.eval(`__mod('lib/transcript.ts').then(m => m.turnText(s.entries, s.entries.findLast(e => e.kind === 'user').seq, Infinity))`);
      check(copy === reply && label.join() === '1 new message', 'the way back counts a copied answer before a textless ledger entry', { label, copy });
    });
    const ink = () => p.eval(`getComputedStyle(__n.querySelector('p')).color`);
    await scene('saved-before-call', async () => {
      await act(`end(); entry({ kind: 'assistant', content: [{ type:'text', text:${JSON.stringify(reply)} }], model: s.info.model, stop:'stop', usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 } })`);
      await act(`keep('figures agree')`);
      const original = await ink();
      await test('a later action follows the same committed answer', `start(); call('read', 'r', { path: 'data' }); end(); commit(); result('read', 'r')`, { comes: true });
      const saved = await ink();
      check(original === saved && !await p.eval(`!!__n.closest('.work-note, .work-history')`), 'a reply committed without a stream keeps its answer ink', { original, saved });
    });
    await scene('late-call', async () => {
      await act(answer);
      await act(`keep('figures agree')`);
      const original = await ink();
      await test('tool id without a name keeps the paragraph', `call('', 'check', null, 1)`);
      await test('a real call is work, told by the line over the same answer', `call('bash', 'check', { command: 'make check' }, 1)`, { comes: true });
      await test('stream end is not permission to remove an answer', 'end()');
      await test('the committed part keeps its selection', 'commit()');
      const committed = await ink();
      await test('the result leaves the answer in place', `result('bash', 'check')`);
      await test('a short closing line follows the answer', `text('Done.')`);
      await test('both parts stay at idle', 'end(); commit(); idle()');
      // Open, it is one of the things that were said and stands as close to the line as they do (styles/goal.css).
      await test('opening the work does not rebuild the answer', 'toggle()', { room: 4 });
      await test('closing it does not rebuild the answer', 'toggle()');
      const saved = await ink();
      check(committed === original && saved === original && !await p.eval(`!!__n.closest('.work-note, .work-history')`), 'a later call never changes answer ink to report ink', { original, committed, saved });
      const copy = await p.eval(`__mod('lib/transcript.ts').then(m => m.turnText(s.entries, 1, Infinity))`);
      check(copy === reply + '\n\nDone.', 'copy contains both parts once and in order', copy);
    });
    await scene('short-close', async () => {
      await act(`${first}; ${answer}; call('read', 'read', { path: 'data' }, 1); end(); commit(); result('read', 'read')`);
      check(await p.eval(`!!find('figures agree') && !find('figures agree').closest('.work-history')`), 'the full reply is already prose before the closing line');
      await act(`text('Done.'); end()`);
      await act(`keep('Done.')`);
      await test('the closing line stays at commit', 'commit()');
      await test('at idle nothing is inserted above the closing line, only the plan folds into the line of the turn', 'idle()', { folds: true });
    });
    await scene('report', async () => {
      await act(`${first}; text('Status so far:\\n\\nThe first total matches.'); end(); commit()`);
      await act(`keep('first total')`);
      await test('the next step starts after the same report', `plan({ update: [{ index: 1, status: 'done' }, { index: 2, status: 'in_progress' }] }, 'next')`);
      await test('the report stays put through the next call', `start(); call('read', 'data', { path: 'data' }); end(); commit(); result('read', 'data')`);
      await test('the report stays put while the answer is written', answer);
      // The report, the turn's line and the answer: rows of the page side by side, none of them inside the plan or the line.
      const rows = () => p.eval(`[...root.children].filter(e => e.matches('.item') && !e.matches('.item-user, .item-foot')).map(e => e.textContent.includes('first total') ? 'report' : e.contains(find('figures agree')) ? 'answer' : e.matches('.item-fold') ? 'line' : e.className)`);
      const live = await rows();
      check(live.join() === 'line,report,answer' && !await p.eval(`!!__n.closest('li, [role=listitem], .item-fold')`), 'reports and answers are rows beside the line of the turn, not steps in its list', live);
      // Done, only the answer stays on the page, as it will when the chat is opened again. The report is in the turn.
      const away = await p.eval(`root.parentElement.hasAttribute('data-reading')`);
      await act(`end(); commit(); idle()`);
      const saved = await rows();
      await act('toggle()');
      const opened = await rows();
      check(saved.join() === 'line,answer' && opened[0] === 'line' && opened.includes('report') && opened.at(-1) === 'answer', 'the finished turn keeps its report one tap away', { away, saved, opened });
    });
    // Split the opening ** across two deltas, both at the start of a list and mid-list.
    await scene('list-marker', async () => {
      const row = () => p.eval(`(() => {
        const li = root.querySelector('.md-answer > :is(ul, ol):last-child > li:last-child');
        const { top, height } = li.getBoundingClientRect();
        return { top, height, nested: !!li.querySelector('li')?.getClientRects().length, bold: li.querySelector('strong')?.textContent };
      })()`);
      for (const start of ['Status so far:\n\n- *', '\n\n1. First check\n2. *']) {
        await act(`text(${JSON.stringify(start)})`);
        const before = await row();
        await act(`text('*Next check**')`);
        const after = await row();
        check(!before.nested && before.height > 0 && before.height === after.height && before.top === after.top && after.bold === 'Next check',
          'a split bold opener holds one list row without flashing a second bullet', { before, after });
      }
    });
    await scene('late-plan', async () => {
      await act(`${answer}; end(); commit()`);
      await act(`keep('figures agree')`);
      await test('the first plan arrives over the same prose', first, { comes: true });
      check(await p.eval(`!!(__n.compareDocumentPosition(root.querySelector('.plan-heading')) & Node.DOCUMENT_POSITION_PRECEDING)`), 'the plan is where a plan always is, over what the turn says');
      await test('the plan moves on without moving what is read', `plan({ update: [{ index: 1, status: 'done' }, { index: 2, status: 'in_progress' }] }, 'on')`);
    });
    await scene('reasoning', async () => {
      await act(`toggle(); text('Compare both totals.', 'thinking')`);
      await act(`root.querySelector('.thinking-head').click()`);
      await p.waitFor(`root.querySelector('.thinking-body .md')?.textContent.includes('Compare both')`);
      await act(`keep('Compare both')`);
      await test('reasoning is still open when the stream ends', 'end()');
      await test('reasoning commits into its own disclosure', 'commit()');
      await test('the next part follows the open disclosure', answer);
      await test('the focused disclosure stays open at idle', 'end(); commit(); idle()');
    });
    await scene('stream-cost', async () => {
      await act(`start(); call('read', 'r', {path:'list'}); end(); commit(); result('read', 'r'); ${answer}`);
      await p.waitFor(`!!find('figures agree')`);
      // Count actual store flushes and Solid computations, not just DOM changes.
      // The clock also ticks on visibility changes, synchronously outside a render.
      const count = await p.eval(`(async () => {
        const { LiveRows } = await __mod('lib/transcript.ts');
        const { flushDeltas } = await __mod('lib/store.ts');
        const solid = performance.getEntriesByType('resource').find(r => new URL(r.name).pathname.endsWith('/solid-js.js'));
        const { DEV } = await import(solid.name);
        const hooks = DEV.hooks, owner = hooks.afterCreateOwner;
        const merge = LiveRows.prototype.merge;
        const count = { read: 0, merges: 0, clock: 0, streaming: 0 };
        // Judging whether words are the answer begins with a look for a blank line in all of them.
        const test = RegExp.prototype.test;
        RegExp.prototype.test = function(text) { if (this.source === '\\\\n\\\\s*\\\\n' && String(text).includes('figures agree')) count.read++; return test.call(this, text); };
        LiveRows.prototype.merge = function(...args) { count.merges++; return merge.apply(this, args); };
        hooks.afterCreateOwner = node => {
          owner?.(node);
          const trace = new Error().stack;
          if (trace.includes('get activity')) count.clock++;
          if (trace.includes('get streaming')) count.streaming++;
        };
        try {
          for (let i = 0; i < 10; i++) {
            text(' More.'); flushDeltas();
            document.dispatchEvent(new Event('visibilitychange'));
          }
        } finally {
          hooks.afterCreateOwner = owner;
          RegExp.prototype.test = test;
          LiveRows.prototype.merge = merge;
        }
        return count;
      })()`);
      console.log('Ten text flushes and clock ticks', count);
      await p.waitFor(`find('figures agree').textContent.includes(' More.'.repeat(10))`);
      check(!count.read && !count.merges, 'ten more tokens do not judge shown prose again or reconcile rows', count);
      check(!count.clock && !count.streaming, 'clock and stream getters allocate no computations', count);
    });
    // A flush may contain many complete table rows. Keep the settled prefix and
    // count sanitizer passes on the new suffix, before the final full render.
    const table = await p.eval(`(async () => {
      const { StreamRenderer } = await __mod('lib/mdstream.ts');
      const module = performance.getEntriesByType('resource').find(r => new URL(r.name).pathname.endsWith('/dompurify.js'));
      const { default: purify } = await import(module.name);
      const box = document.createElement('div'), renderer = new StreamRenderer(box);
      const start = '| Name | Number |\\n|---|---:|\\n| first | 1 |\\n| second | 2 |';
      const more = start + Array.from({length:10}, (_, i) => '\\n| row | ' + (i + 3) + ' |').join('');
      renderer.update(start, false);
      const first = box.querySelector('tbody tr');
      let tables = 0;
      const count = node => { if (node.nodeName === 'TABLE') tables++; };
      purify.addHook('uponSanitizeElement', count);
      try { renderer.update(more, false); } finally { purify.removeHook('uponSanitizeElement', count); }
      return { tables, same: first === box.querySelector('tbody tr'), cells: [...box.querySelectorAll('tbody tr td:last-child')].map(e => Number(e.textContent)) };
    })()`);
    check(table.tables === 1 && table.same && table.cells.length === 12 && table.cells.every((n, i) => n === i + 1), 'one sanitizer pass appends a batch of table rows and keeps the settled prefix', table);
    // Reopening the same session keeps what is open in it. A new session object
    // with a recycled id (e.g. on another server) must not inherit that.
    const folded = 'ses_f01d7e2a9b31';
    const reopen = async () => {
      await act(`const w = await __mod('lib/workspace.ts'); w.openSession('${folded}', {pane:w.workspace.focused()})`);
      await p.waitFor(`!!document.querySelector('.pane.focused .turn-fold-head .turn-fold-sum')`);
    };
    await reopen();
    await act(`document.querySelector('.pane.focused .turn-fold-head').click()`);
    const choices = `({ lines: document.querySelectorAll('.pane.focused .turn-fold').length, opened: document.querySelectorAll('.pane.focused .turn-fold.open').length })`;
    await act(`const w = await __mod('lib/workspace.ts'); w.openSession('ses_8c1f2a9d4e70', {pane:w.workspace.focused()})`);
    await reopen();
    const kept = await p.eval(choices);
    check(kept.opened === 1, 'what is open survives switching back to the same chat', kept);
    await act(`const m = await __mod('lib/store.ts'), session_id = '${folded}', info = m.state.sessions[session_id].info;
      m.applyEvent({type:'session_removed', session_id}); m.upsertSession(info)`);
    await reopen();
    const fresh = await p.eval(choices);
    check(fresh.lines === kept.lines && !fresh.opened, 'a replacement session with the same id starts with nothing open', fresh);
    // A normal board result with its inline marker. Replay the answer as a
    // second text part followed by bookkeeping, just as in stored history.
    const { session } = await mock('/__mock/visual-chat', { study: true, answer: 'Here it is.\n\n```visual\n{board}\n```' });
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${session.id}', { pane: m.workspace.focused() }))`);
    await p.waitFor(`!!document.querySelector('.pane.focused .md-answer .ivis')`, 20000);
    await act(`const m = await __mod('lib/store.ts'), session_id = '${session.id}';
      const entry = JSON.parse(JSON.stringify(m.state.sessions[session_id].entries.at(-1)));
      entry.content.unshift({type:'text', text:'The diagram follows.'});
      entry.content.push({type:'tool_call', id:'tick', name:'task', arguments:{done:1}});
      entry.stop = 'tool_use';
      m.applyEvent({type:'entries_changed', session_id, entries:[entry]});`);
    check(await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript-inner'), node = t.querySelector('.md-answer .ivis');
      return !!node && node.closest('.msg-assistant').textContent.includes('Here it is') && t.querySelectorAll('.ivis').length === 1 && !t.querySelector('.board-card'); })()`),
      'a bookkeeping call still places the board once, in its own answer part');
    await p.shot(`${SHOTS}/placement.png`);

    const chat = async (method, params) => {
      const { result } = await c.rpc(method, params);
      await act(`const w = await __mod('lib/workspace.ts'); w.openSession('${result.id}', { pane: w.workspace.focused() })`);
      return result.id;
    };
    const id = await chat('create_session', { title: 'Flaky test' });
    await c.rpc('send', { session_id: id, content: [{ type: 'text', text: 'Show the board with a choice' }] });
    await p.waitFor(`document.querySelectorAll('.pane.focused .chat-ask .ask-choice-label').length === 3`);
    await act(`await Promise.all(document.querySelector('.pane.focused .chat-ask').getAnimations({subtree:true}).map(a => a.finished))`);
    const question = await p.eval(`(() => {
      const pane = document.querySelector('.pane.focused'), text = pane.querySelector('.transcript-inner').innerText;
      const labels = [...pane.querySelectorAll('.chat-ask .ask-choice-label')].map(e => text.split(e.firstChild.data.trim()).length - 1);
      const center = sel => { const r = pane.querySelector(sel).getBoundingClientRect(); return r.left + r.width / 2; };
      const prose = pane.querySelector('.ivis-prose');
      return { labels, offset: center('.chat-ask .ask') - center('.composer'),
        space: prose ? prose.closest('.ivis-body').offsetHeight - prose.offsetHeight : 0,
        board: !!pane.querySelector('.chat-ask .need-details') };
    })()`);
    check(question.labels.every(n => n === 1) && question.board, 'each option appears once and the source board can still be opened', question);
    check(Math.abs(question.offset) < 1 && question.space < 24, 'the question is centred with no empty board space', question);
    await c.rpc('abort', { session_id: id });
    await chat('mock_session', { title: 'Review', entries: [{kind:'user', text:'Read this.'}, {kind:'assistant', text:'Everything looks right.'}] });
    await p.waitFor(`document.querySelector('.pane.focused .transcript-inner').innerText.includes('Everything looks right.')`);
    for (const [w, h, density = 'comfortable'] of [[1316,822],[412,915],[344,882],[412,915,'compact']]) {
      await p.viewport(w, h, true, 2);
      await p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('density', '${density}'))`);
      await act(`await new Promise(r => setTimeout(r, 450))`);
      const sizes = await p.eval(`(() => {
        const selectors = ['.turn-foot.last .icon-btn', ...(${w} === 1316 ? ['.title-btn', '.model-chip'] : [])];
        return selectors.flatMap(sel => [...document.querySelectorAll('.pane.focused ' + sel)].map(e => {
          const r = e.getBoundingClientRect(), x = r.x+r.width/2, y = r.y+r.height/2;
          // The strip at the screen's edge that opens the sidebar hands a tap on (the real one below).
          const hit = (dx,dy) => e.contains(document.elementsFromPoint(x+dx,y+dy).find(e => !e.matches('.edge-swipe')));
          return Array.from({length:44}, (_,i) => i-21.5).every(n => hit(n,0) && hit(0,n));
        }));
      })()`);
      check(sizes.length === (w === 1316 ? 4 : 2) && sizes.every(Boolean), `${w} ${density} Copy, More and tablet header buttons each own 44 touch pixels`, sizes);
      const edge = await p.eval(`(() => {
        const at = e => e.getBoundingClientRect(), foot = document.querySelector('.pane.focused .turn-foot.last');
        const [copy, more] = [...foot.querySelectorAll('.icon-btn')], text = document.querySelector('.pane.focused .md-answer');
        // (Where it is painted: there is air on every side of it.)
        const sign = copy.querySelector('svg'), ink = Math.min(...[...sign.children].map(e => at(e).left)) - parseFloat(getComputedStyle(sign).strokeWidth) / 2;
        return { sign: ink - at(text).left, between: at(more.querySelector('svg')).left - at(copy.querySelector('svg')).right, touch: at(more).left - at(copy).right };
      })()`);
      check(Math.abs(edge.sign) <= 1 && edge.between > 8 && edge.between <= 25 && Math.abs(edge.touch) < 1, `${w} the copy sign starts at the text's left edge, with one small gap to the next`, edge);
      // A real finger at the outer end of the first area, and at the inner end of the second.
      const taps = await p.eval(`(() => {
        navigator.clipboard.write = async () => {};
        const [copy, more] = [...document.querySelectorAll('.pane.focused .turn-foot.last .icon-btn')].map(e => e.getBoundingClientRect());
        return { y: copy.top + copy.height / 2, copy: Math.max(1, copy.left + 2), more: more.left + 2 };
      })()`);
      await p.tap(taps.copy, taps.y);
      const copied = await p.waitFor(`document.querySelector('.pane.focused .turn-foot.last [aria-label="Copy response"]')?.dataset.tip === 'Copied'`, 3000).then(() => true, () => false);
      await p.tap(taps.more, taps.y);
      const opened = await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 3000).then(() => true, () => false);
      check(copied && opened, `${w} a tap at the outer end of the first area copies, one beside it opens the menu`, { ...taps, copied, opened });
      await p.key('Escape', 'Escape', 0, 27);
      await p.waitFor(`!document.querySelector('.menu-pop')`);
    }
    check(!p.errors.length, 'no browser errors', p.errors);
  } finally { c.close(); await p.close(); }
  finish();
});
