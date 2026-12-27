// The small lines between two messages (styles/chat.css, "small-line") look as if one hand had written them: every mark on the
// edge of the text, every word on one edge behind it, one size of mark, the arrow right behind the words, and "stopped" said
// in one way. They are measured on the page, for every kind of line there is, at every size.
// ONLY=cover-dark runs one. ALL=1 draws every size in both themes. SHEET=1 only draws them, all in one chat (for a review).
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const SIZES = [['cover', 344, 882, true, 2.625], ['phone', 412, 915, true, 2.625], ['fold', 693, 769, true, 2.625], ['tablet', 1316, 822, true, 1.75], ['desktop', 1440, 900, false, 1]];
const q = JSON.stringify;

/** Entries as a server stored them, a second apart unless `wait` says otherwise. */
function history(model) {
  let seq = 0, ts = Date.now() - 3_600_000;
  const out = [], put = (e, wait = 1000) => out.push({ seq: ++seq, ts: ts += wait, ...e });
  const text = (t) => ({ type: 'text', text: t });
  return {
    entries: out,
    user: (t, wait, more) => put({ kind: 'user', content: [text(t)], ...more }, wait),
    says: (t, wait, thought) => put({ kind: 'assistant', content: [...(thought ? [{ type: 'thinking', text: thought }] : []), text(t)], model, usage: null, stop: 'stop', error: null }, wait),
    runs: (id, name, args, t, wait) => put({ kind: 'assistant', content: [...(t ? [text(t)] : []), { type: 'tool_call', id, name, arguments: args }], model, usage: null, stop: 'tool_use', error: null }, wait),
    result: (id, tool, t, wait, details, is_error = false) => put({ kind: 'tool_result', call_id: id, tool, content: [text(t)], is_error, ...(details && { details }) }, wait),
    notice: (level, t, more) => put({ kind: 'notice', level, text: t, ...more }, 200),
    put,
  };
}
const stoppedEarly = 'Interrupted by the user.';
/** A chat for each turn that ends in another way, and one for what the app itself says in between. */
const CHATS = {
  turns(h) {
    h.user('Read the plan for the garden');
    h.runs('c1', 'bash', { command: 'cat plan.md', description: 'Read the plan' });
    h.result('c1', 'bash', 'Beds, seeds, water.\n[exit 0]', 42_000, { exit_code: 0 });
    h.says('There are three beds. The upper one gets the most sun.');
    h.user('Where should the tomatoes go');
    h.runs('q1', 'AskUserQuestion', { questions: [{ question: 'Where should the tomatoes go next year?', options: [{ label: 'Greenhouse' }, { label: 'Upper bed' }] }] }, 'One thing I need to know first.');
    h.result('q1', 'AskUserQuestion', 'Answered', 9000, { answers: { 'Where should the tomatoes go next year?': 'Greenhouse' }, waited_ms: 9000 });
    h.says('Good, the greenhouse it is.');
    h.user('Build the planner');
    h.runs('c2', 'bash', { command: 'npm run build', description: 'Build the planner' });
    h.result('c2', 'bash', stoppedEarly, 48_000, { stopped: true }, true);
    h.notice('info', 'Stopped.');
    h.user('And now the watering');
    h.notice('info', 'Stopped.');
    h.user('Is anybody there');
    h.says('Yes. Start with one bed, and change the rest when that works.', 12_000, 'A short answer will do.');
  },
  between(h) {
    h.user('Keep an eye on the beds');
    h.put({ kind: 'user', author: 'goal', content: [{ type: 'text', text: '[The user set the goal for this session] The beds are ready for spring' }] });
    h.says('I will.');
    h.notice('info', 'Learned from this conversation — about you: Has three beds; note: The upper bed gets the most sun', { learned: [{ kind: 'profile', action: 'added', text: 'Has three beds' }, { kind: 'note', action: 'added', text: 'The upper bed gets the most sun' }] });
    h.user('What is left');
    h.put({ kind: 'compaction', summary: 'Three beds were planned.', first_kept_seq: 1, tokens_before: 90_000, tokens_after: 12_000 });
    h.says('The lower bed.');
    h.notice('info', 'Saved to Passwords & keys: SEED_SHOP (login). It was taken out of the conversation; the agent uses it as $SEED_SHOP_PASSWORD without seeing the value.');
    h.user('Go on');
    h.put({ kind: 'user', author: 'harness', content: [{ type: 'text', text: '[Harness restarted] The Tessera server restarted while you were working. This chat continues on its own.' }] });
    h.says('The lower bed is dug.');
    h.put({ kind: 'user', author: 'job-wake', content: [{ type: 'text', text: '[Background wake] Job job-9m2kx4 exited with 0. Last output (untrusted): bed 3 is wet' }] }, 7_200_000);
    h.says('The beds are watered.');
    h.notice('warning', 'The answer was cut off at the longest reply this model gives.');
    h.user('And the seeds');
    h.notice('info', 'birch/birch-large failed (it is busy); continuing with birch/birch-small for the rest of this turn.');
    h.says('They are sorted.');
    h.user('Water them');
    h.notice('error', 'Birch is busy.\nHTTP 529: Overloaded');
  },
};

/** All of them in one short chat. */
const SHEET_CHAT = (h) => {
  h.user('Read the plan for the garden');
  h.runs('c1', 'bash', { command: 'cat plan.md', description: 'Read the plan' });
  h.result('c1', 'bash', 'Beds, seeds, water.\n[exit 0]', 42_000, { exit_code: 0 });
  h.says('There are three beds.');
  h.notice('info', 'Learned from this conversation', { learned: [{ kind: 'profile', action: 'added', text: 'Has three beds' }, { kind: 'note', action: 'added', text: 'The upper bed gets the most sun' }] });
  h.user('Where should the tomatoes go');
  h.runs('q1', 'AskUserQuestion', { questions: [{ question: 'Where should the tomatoes go next year?', options: [{ label: 'Greenhouse' }, { label: 'Upper bed' }] }] }, 'One thing I need to know first.');
  h.result('q1', 'AskUserQuestion', 'Answered', 9000, { answers: { 'Where should the tomatoes go next year?': 'Greenhouse' }, waited_ms: 9000 });
  h.says('Good, the greenhouse it is.');
  h.put({ kind: 'user', author: 'goal', content: [{ type: 'text', text: '[The user set the goal for this session] The beds are ready' }] });
  h.notice('info', 'Saved to Passwords & keys: SEED_SHOP (login). It was taken out of the conversation; the agent uses it as $SEED_SHOP_PASSWORD without seeing the value.');
  h.user('Build the planner');
  h.runs('c2', 'bash', { command: 'npm run build', description: 'Build the planner' });
  h.result('c2', 'bash', stoppedEarly, 48_000, { stopped: true }, true);
  h.notice('info', 'Stopped.');
  h.user('And the watering');
  h.notice('info', 'Stopped.');
  h.user('Is anybody there');
  h.says('Yes. Start with one bed.', 12_000, 'A short answer will do.');
  h.notice('warning', 'The answer was cut off.');
  h.put({ kind: 'compaction', summary: 'Three beds were planned.', first_kept_seq: 1, tokens_before: 90_000, tokens_after: 12_000 });
  h.user('Water them');
  h.notice('error', 'Birch is busy.\nHTTP 529: Overloaded');
};

/** Every small line that can be seen, and the rows of an opened turn: where its mark, its words and its arrow stand, from the
 *  edge the answers' words begin on. */
const LINES = `(() => {
  const pane = document.querySelector('.pane.focused'), page = pane.querySelector('.transcript-inner'), edge = page.getBoundingClientRect().left + parseFloat(getComputedStyle(page).paddingLeft);
  const seen = (e) => !!e?.getClientRects().length && getComputedStyle(e).visibility !== 'hidden', at = (n) => Math.round(n * 10) / 10;
  // What is painted, not the box around it: an icon has air on every side.
  const ink = (e) => {
    const boxes = [...(e.matches('svg') ? e.children : [e])].map((x) => x.getBoundingClientRect()), pen = e.matches('svg') ? parseFloat(getComputedStyle(e).strokeWidth) / 2 : 0;
    return { left: Math.min(...boxes.map((r) => r.left)) - pen, right: Math.max(...boxes.map((r) => r.right)) + pen, mid: (Math.min(...boxes.map((r) => r.top)) + Math.max(...boxes.map((r) => r.bottom))) / 2 };
  };
  return [...pane.querySelectorAll('.turn-fold-head:not(.plan-heading), .plan-now, .notice, .ask-done, .learned-head, .harness-head, .goal-note, .wake-head, .secret-saved, .compaction-head, .work-step :is(.tool-head, .thinking-head)')].filter(seen).map((row) => {
    const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), texts = [];
    while (walk.nextNode()) { const r = document.createRange(), e = walk.currentNode.parentElement; r.selectNodeContents(walk.currentNode); const box = r.getBoundingClientRect(), first = r.getClientRects()[0]; if (box.width && seen(e) && !e.matches('.sr-only')) texts.push({ box, first, e }); }
    const mark = [...row.querySelectorAll('.tess, .sq, .plan-mark i, svg, .learned-glyph')].find((e) => seen(e) && !e.matches('.chev')), arrow = row.querySelector('.chev');
    const m = mark && ink(mark), last = texts.at(-1), end = Math.min(last.box.right, last.e.getBoundingClientRect().right), a = seen(arrow) && getComputedStyle(arrow).opacity !== '0' && ink(arrow);
    return { says: row.innerText.replace(/\\s+/g, ' ').trim(), step: !!row.closest('.work-step'), mark: m ? at(m.left - edge) : null, size: m ? mark.matches('svg') ? at(mark.getBoundingClientRect().width) : at(m.right - m.left) : null, icon: !!mark?.matches('svg'),
      words: at(texts[0].box.left - edge), arrow: a ? at(a.left - end) : null, font: getComputedStyle(texts[0].e).fontSize, high: at(row.getBoundingClientRect().height), level: m ? at(m.mid - (texts[0].first.top + texts[0].first.bottom) / 2) : 0, over: at(row.scrollWidth - row.clientWidth) };
  });
})()`;
/** Where the copy sign under the answers is painted, from their edge. */
const COPY = `(() => { const pane = document.querySelector('.pane.focused'), sign = [...pane.querySelectorAll('.turn-foot .icon-btn svg')][0]; return Math.min(...[...sign.children].map((e) => e.getBoundingClientRect().left)) - .75 - pane.querySelector('.md-answer').getBoundingClientRect().left; })()`;

run(async () => {
  const ws = await wsClient('Small lines');
  const rpc = async (method, params) => { const r = await ws.rpc(method, params); if (r.error) throw new Error(`${method}: ${q(r.error)}`); return r.result; };
  const { ONLY, ALL, SAY, SHEET } = process.env;
  for (const [name, w, h, touch, dpr] of SIZES) for (const theme of ALL || SHEET || name === 'phone' ? ['dark', 'light'] : ['dark']) {
    const tag = `${name}-${theme}`;
    if (ONLY && !tag.includes(ONLY)) continue;
    console.log(`— ${tag}`);
    await mock('/__mock/reset');
    const p = await device();
    await p.viewport(w, SHEET ? 1500 : h, touch, dpr);
    await signIn(p, `Small lines ${tag}`);
    await p.theme(theme);
    const show = async (id, there) => {
      await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession(${q(id)}, { pane: m.workspace.focused() }))`);
      await p.waitFor(there);
      await sleep(600);
    };
    const look = async (what) => {
      const lines = await p.eval(LINES);
      if (SAY) console.log(lines.map((l) => q(l)).join('\n'));
      await p.shot(`${SHOTS}/small-lines-${what}-${tag}.png`);
      return lines;
    };
    /** One hand: `lines` stand where all of them do. */
    const alike = (lines, what) => {
      const odd = (ok) => lines.filter((l) => !ok(l));
      check(!odd((l) => l.mark !== null && Math.abs(l.mark) <= 1.6).length, `${tag}, ${what}: every mark is painted on the edge of the text`, odd((l) => l.mark !== null && Math.abs(l.mark) <= 1.6));
      check(!odd((l) => Math.abs(l.words - 22) <= .6).length, `${tag}, ${what}: every word begins on one edge behind it`, odd((l) => Math.abs(l.words - 22) <= .6));
      check(!odd((l) => Math.abs(l.size - (l.icon ? 14 : 9)) <= .6).length, `${tag}, ${what}: every mark has one size`, odd((l) => Math.abs(l.size - (l.icon ? 14 : 9)) <= .6));
      check(!odd((l) => l.arrow === null || (l.arrow > 4 && l.arrow <= 10)).length, `${tag}, ${what}: every arrow stands right behind the words`, odd((l) => l.arrow === null || (l.arrow > 4 && l.arrow <= 10)));
      check(!odd((l) => Math.abs(l.level) <= 1.2 && l.over <= 0).length, `${tag}, ${what}: a mark is level with its words, and nothing sticks out`, odd((l) => Math.abs(l.level) <= 1.2 && l.over <= 0));
    };
    for (const [chat, write] of Object.entries(SHEET ? { sheet: SHEET_CHAT } : CHATS)) {
      const info = await rpc('mock_session', { title: 'The garden', entries: [] });
      const tell = history(info.model);
      write(tell);
      await mock('/__mock/chats', [{ info: { ...info, last_seq: tell.entries.at(-1).seq, updated_at: Date.now() }, entries: tell.entries }]);
      await show(info.id, `!!document.querySelector('.pane.focused .transcript-inner .notice')`);
      let lines = await look(chat);
      if (SHEET) continue;
      alike(lines, chat);
      const one = lines.filter((l) => l.high < 50);
      check(new Set(one.map((l) => Math.round(l.high))).size === 1 && new Set(one.map((l) => l.font)).size === 1 && (!touch || one[0].high >= 44), `${tag}, ${chat}: they have one height and one size of letters`, one.map((l) => [l.says, l.high, l.font]));
      if (chat === 'turns') {
        const says = lines.map((l) => l.says), stopped = lines.filter((l) => /^Stopped/.test(l.says));
        check(says.includes('Stopped · 49s of work · 1 action') && says.includes('Stopped') && !says.some((t) => /after/.test(t)), `${tag}: "stopped" is said in one way, and a time with it is one of work`, says);
        check(stopped.length === 2 && ['mark', 'words', 'size', 'icon', 'font', 'high'].every((k) => stopped[0][k] === stopped[1][k]), `${tag}: with work before it and without it looks the same`, stopped);
        check(says.includes('Thought for 12s') && says.includes('Worked for 44s · 1 action'), `${tag}: for how long it thought or worked is said`, says);
        const copy = await p.eval(COPY);
        check(Math.abs(copy) <= 1, `${tag}: the copy sign under an answer stands on the same edge`, copy);
        continue;
      }
      // Opened, what a turn did stands in the same two columns as its line: its steps, and what the app did in between.
      await p.eval(`document.querySelectorAll('.pane.focused .turn-fold-head[aria-expanded="false"]').forEach((e) => e.click())`);
      await p.waitFor(`document.querySelectorAll('.pane.focused .work-step').length >= 3`);
      await sleep(500);
      lines = await look('opened');
      const inside = lines.filter((l) => l.step).map((l) => l.says).join('|');
      check(/Older part shortened/.test(inside) && /The server restarted, the work went on/.test(inside) && /Continued with/.test(inside), `${tag}: opened, the app's own lines are rows of the turn`, inside);
      alike(lines, 'opened');
    }
    if (!SHEET) {
      // A plan at work that waits for its person: the square of its step and the one that calls them stand under each other.
      const task = { goal: 'Water the garden', plan: ['Read the plan', 'Open the tap', 'Close the tap'].map((text, i) => ({ text, status: ['done', 'in_progress', 'pending'][i] })), updated_at: Date.now() };
      const { id } = await mock('/__mock/live-wall', { phase: 'seed', id: `ses_lines_${tag}`, title: 'Water the garden', task, elapsed: 72_000, turn: [{ say: 'I’ll water the beds now.', calls: [['read', { path: 'garden/beds.md' }]] }, { calls: [['read', { path: 'garden/taps.md' }]] }] });
      await show(id, `!!document.querySelector('.pane.focused .plan-now') && /^Reading/.test(document.querySelector('.pane.focused .turn-fold-now')?.textContent)`);
      await p.waitFor(`!!document.querySelector('.pane.focused .turn-time')`);
      const dot = await p.eval(`(() => { const t = document.querySelector('.pane.focused .turn-time'); return t && { gap: t.getBoundingClientRect().left - t.previousElementSibling.getBoundingClientRect().right, dot: getComputedStyle(t, '::before').content }; })()`);
      check(dot && Math.abs(dot.gap) < .5 && dot.dot === '" · "', `${tag}: as much room before a dot as behind it`, dot);
      await mock('/__mock/live-wall', { phase: 'approve' });
      await p.waitFor(`!!document.querySelector('.pane.focused .need-card') && document.querySelector('.pane.focused .turn-fold-now')?.textContent === '2 actions'`);
      await sleep(400);
      alike(await look('plan'), 'a plan that waits');
    }
    await p.close?.();
  }
  ws.close();
  finish();
});
