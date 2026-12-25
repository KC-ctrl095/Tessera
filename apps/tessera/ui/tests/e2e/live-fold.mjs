// A running turn keeps its work folded: ONE line says what it does now and how long it has been at it, the
// agent's latest words stand right under it, and its goal (if it has one) right above. One tap on the line
// shows every message, thought and step in place, one row each, in order (and they stay until it is closed);
// updates keep their nodes, what needs the user and what it shares and draws stay outside, and when the turn
// ends the same row stays and says so, with the answer below it. Native, Claude Code, bot and helper chats;
// desktop, folded phone (344 px) and unfolded phone, dark and light. ONLY=desktop-dark runs one.
import { headSizes, LETTERS } from './live-head.mjs';
import { check, device, finish, mock, run, signIn, signLooks, sleep, wsClient } from "./cdp.mjs";

const open = (p, sid) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${sid}', { pane: m.workspace.focused() }))`);
const count = (p, sel) => p.eval(`document.querySelectorAll(${JSON.stringify(`.pane.focused ${sel}`)}).length`);
const text = (p, sel) => p.eval(`document.querySelector(${JSON.stringify(`.pane.focused ${sel}`)})?.textContent?.trim() ?? null`);
const rect = (p, sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(`.pane.focused ${sel}`)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom }; })()`);
const until = (p, expr, ms = 6000) => p.waitFor(expr, ms).then(() => true, () => false);
const frames = (p) => p.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
const wall = (body) => mock("/__mock/live-wall", body);
/** Rows of a turn's work: none of them is drawn while the turn is folded. */
const WORK = ":is(.work-history, .work-earlier, .tool, .steps, .thinking, .compaction, .learned)";
/** The turn's one line, and in it what the agent does now and for how long it has been at this turn. */
const LINE = ".turn-fold.live .work-head:not([hidden])";
const NOW = ".turn-fold-now";
const TIME = ".turn-time";
/** The agent's latest words, the row under the closed line. */
const NOTE = ".work-note:not([hidden], .work-stream)";
const VERB = /^(Reading|Finding|Searching|Running|Editing|Writing|Checking|Taking|Updating|Waiting|Loading|Starting|Sharing|Showing|Opening)\b/;
const GOAL = "Check every chapter against the parts list and the repair rules";
const CLOCK = /^(\d+m )?\d+s$/;
/**
 * The opened turn against the chat's own history: each message, thought, step and compaction of it is one row,
 * in the order it happened, or counted by "N earlier" over them or "N more" under the first ones (what a closed
 * turn shows anyway follows that). A change of the plan is no row: the plan shows it. Nor is the answer.
 */
const history = (p, sid) => p.eval(`__mod('lib/store.ts').then(m => {
  const { entries: all, info } = m.state.sessions['${sid}'], calls = new Set();
  // (A page can begin between a step and its result: that result is a row too, in words for its kind of step.)
  const lone = { read: 'Read a file', bash: 'Ran a command', grep: 'Searched the files', glob: 'Looked for files', write: 'Wrote a file', edit: 'Edited a file' };
  const told = all.slice(all.findLastIndex(e => e.kind === 'user') + 1).flatMap(e => e.kind === 'compaction' ? ['Older part shortened'] : e.kind === 'tool_result' && !calls.has(e.call_id) ? [lone[e.tool] ?? e.tool] : e.kind !== 'assistant' ? [] : e.content.flatMap(c =>
    c.type !== 'tool_call' ? [c.text.slice(0, 24)] : !calls.add(c.id) ? [] : /^(task|TodoWrite)$/.test(c.name) ? [] : [c.arguments.path?.split('/').at(-1) ?? c.arguments.pattern ?? c.arguments.command ?? c.arguments.name]));
  if (info.status !== 'running') told.pop();
  const wrong = []; let at = 0, rows = 0, earlier = 0, more = 0, first = 0;
  // "Show 12 earlier", "Show 120 of 392 more": how many there are.
  const left = e => +/(\\d+) (earlier|more)$/.exec(e.innerText.trim())?.[1];
  for (const e of document.querySelectorAll('.pane.focused :is(.work-history, .work-earlier)')) {
    if (e.matches('.work-more')) { more = left(e); first = rows; continue; }
    if (e.matches('.work-earlier')) { at += earlier = left(e); continue; }
    const words = e.querySelector('.step-words')?.title ?? e.textContent.replace(/\\s+/g, ' ');
    if (more) while (at < told.length && !words.includes(told[at])) at++;
    if (!words.includes(told[at] ?? '?')) wrong.push(told[at] + ' | ' + words);
    at++; rows++;
  }
  return { told: told.length, rows, first, earlier, more, all: !!rows && earlier + more + rows === told.length, wrong: wrong.slice(0, 3), open: document.querySelectorAll('.pane.focused .tool.open').length };
})`);
const inOrder = (h) => h.all && !h.wrong.length && !h.open;

/** The rules for a running turn, straight on lib/transcript.ts. */
async function rules(p) {
  const out = await p.eval(`__mod('lib/transcript.ts').then((m) => {
    const model = { provider: 'p', model: 'm' };
    const u = (seq, ts, text, author) => ({ seq, ts, kind: 'user', content: [{ type: 'text', text }], ...(author ? { author } : {}) });
    const a = (seq, ts, parts, extra = {}) => ({ seq, ts, kind: 'assistant', model, content: parts.map((x) => typeof x === 'string' ? { type: 'text', text: x } : x), stop: parts.some((x) => x.type === 'tool_call') ? 'tool_use' : 'stop', ...extra });
    const call = (id, name, args = {}) => ({ type: 'tool_call', id, name, arguments: args });
    const r = (seq, ts, id, name) => ({ seq, ts, kind: 'tool_result', call_id: id, tool: name, content: [{ type: 'text', text: 'ok' }], is_error: false });
    const derive = (es, running) => m.deriveItems(es, new m.ItemCache(), running, { fold: true });
    const kinds = (items) => items.map((it) => it.k + (it.live ? '*' : '')).join(',');
    const res = {};
    // What the running turn says stays inside it, in order (its latest words show under the line).
    const words = (items) => items.find((it) => it.k === 'fold' && it.live)?.body.filter((it) => it.k === 'narr' || it.k === 'text').map((it) => it.text).join(' | ');
    // Said something, then works: the message, then the live turn holding what it said.
    const work = [u(1, 0, 'go'), a(2, 1000, ['Looking.', call('c1', 'bash')]), r(3, 2000, 'c1', 'bash'), a(4, 3000, [{ type: 'thinking', text: 'hm' }, call('c2', 'read')]), r(5, 4000, 'c2', 'read'), { seq: 6, ts: 5000, kind: 'compaction', summary: 's', first_kept_seq: 1, tokens_before: 9, tokens_after: 1 }, a(7, 6000, [call('c3', 'grep')])];
    res.working = kinds(derive(work, true));
    res.workingWords = words(derive(work, true));
    // It says something new: that goes after what it said before, which stays.
    const said = derive([...work, r(8, 7000, 'c3', 'grep'), a(9, 8000, ['Now the rest.', call('c4', 'bash')])], true);
    res.said = kinds(said.slice(1));
    res.saidText = words(said);
    // Woken again after it answered (a helper's report came in): its new words join the earlier answer.
    const report = { seq: 3, ts: 2000, kind: 'user', author: 'subagent:ses_r1', content: [{ type: 'text', text: '[Report from subagent "r" · 1 step · 1 s · session ses_r1]\\n\\nok' }] };
    const woke = derive([u(1, 0, 'go'), a(2, 1000, ['Started a helper.']), report, a(4, 3000, ['The report is in, checking it.', call('c5', 'read')])], true);
    res.woke = kinds(woke);
    res.wokeWords = words(woke);
    // Nothing yet: the line is there (drawn once something is in it).
    res.fresh = kinds(derive([u(1, 0, 'go')], true));
    // What it shared, drew or needs a secret for stays out; so does an error after its work.
    const shared = [u(1, 0, 'go'), a(2, 1000, [call('w1', 'whiteboard', { action: 'show', html: '<p>x</p>' }), call('f1', 'share_file', { path: 'a.txt' }), call('s1', 'save_secret', { action: 'request' }), call('b1', 'bash')]), r(3, 1100, 'w1', 'whiteboard'), r(4, 1200, 'f1', 'share_file'), { ...r(5, 1300, 's1', 'save_secret'), details: { secret_entry: { name: 'BANK_LOGIN', title: 'Bank login', kind: 'login' } } }, r(6, 1400, 'b1', 'bash'), { seq: 7, ts: 1500, kind: 'notice', level: 'error', text: 'Model request failed' }];
    res.shared = kinds(derive(shared, true));
    // The same turn, finished: the same line (same key), now done, the answer below it.
    const done = [...work, r(8, 7000, 'c3', 'grep'), a(9, 9000, ['All done.'])];
    const live = derive(done.slice(0, 7), true).find((it) => it.k === 'fold');
    const fin = derive(done, false).find((it) => it.k === 'fold');
    res.handover = live.key === fin.key && live.live === true && !fin.live;
    const finished = derive(done, false);
    res.finished = kinds(finished);
    res.finishedWords = finished.filter(it => it.k === 'narr' || it.k === 'text').map(it => it.text).join(' | ');
    // A live line's open state is the finished line's: opened, it is the turn as it is so far.
    res.opened = kinds(m.openFolds(derive(work, true), () => true));
    // The incremental deriver (finished prefix, live tail) agrees with a full pass, live lines included.
    const d = new m.TranscriptDeriver();
    let same = true;
    for (let n = 1; n <= done.length; n++) for (const running of [true, false]) if (JSON.stringify(d.derive(done.slice(0, n), running, { fold: true }, n)) !== JSON.stringify(derive(done.slice(0, n), running))) same = false;
    res.incremental = same;
    // Only the newest page is loaded: the rest of a turn whose message isn't folds too, its counts open-ended.
    const tail = done.slice(1, 7);
    const head = m.deriveItems(tail, new m.ItemCache(), true, { fold: true, headless: true });
    res.headless = kinds(head) + (head[0]?.partial ? ' partial' : '');
    res.headlessWords = words(head);
    res.headlessOff = kinds(m.deriveItems(tail, new m.ItemCache(), true, { fold: true }));
    return res;
  })`);
  check(out.working === "user,fold*" && out.workingWords === "Looking.", `rules: a running turn is its message and a live turn that holds what the agent said (${out.working}: ${out.workingWords})`);
  check(out.said === "fold*" && out.saidText === "Looking. | Now the rest.", `rules: …it says something new: that follows what it said before, which stays while it works (${out.said}: ${out.saidText})`);
  check(out.woke === "user,fold*" && out.wokeWords === "Started a helper. | The report is in, checking it.", `rules: …also after an earlier answer in the same turn (${out.woke}: ${out.wokeWords})`);
  check(out.fresh === "user,fold*", `rules: the line is there from the start (${out.fresh})`);
  check(out.shared === "user,fold*,board,file,login,notice", `rules: a drawing, a shared file, a login asked for and an error stay out (${out.shared})`);
  check(out.handover && out.finished === "user,fold,narr,text,turn" && out.finishedWords === "Looking. | All done.", `rules: when it ends the same line is the finished one (${out.finished})`);
  check(out.opened === "user,fold*,narr,steps,compaction,tool", `rules: opened, the live line is the turn as it is so far (${out.opened})`);
  check(out.incremental, "rules: the live deriver agrees with a full pass at every step");
  check(out.headless === "fold* partial" && out.headlessWords === "Looking.", `rules: a running turn whose message isn't loaded folds too (${out.headless}: ${out.headlessWords})`);
  check(!out.headlessOff.includes("fold"), `rules: …only when older history is known to exist (${out.headlessOff})`);
}

async function toolLabels(p) {
  const native = 'read write edit bash bash_readonly grep glob job web_search web_fetch browser task tools memory recall skill skill_manage agent agents schedule message_bot whiteboard note notify share_file docs save_secret settings machines desktop lsp'.split(' ');
  const aliases = await p.eval(`__mod('lib/tool-presentation.json').then(m => Object.keys(m.default))`);
  const names = [...new Set([...native, ...aliases, ...native.map(n => 'mcp__tessera__' + n), 'mcp__calendar__items', 'another_tool', 'constructor', '__proto__', ''])];
  const samples = [
    ['Edit', {file_path: 'src/status.py'}, false, 'Editing status.py'],
    ['Read', {paths: ['readme.md', 'help.md', 'guide.md']}, false, 'Reading 3 files'],
    ['Bash', {command: 'cargo test'}, false, 'Running the tests'],
    ['WebSearch', {query: 'chapter titles'}, false, 'Searching the web'],
    ['machines', '{"action":"run","command":"sample', true, 'Checking a device'],
    ['Bash', '{"command":"rm -r sample', true, 'Writing a command'],
    ['mcp__other__custom', '{"query":"chapter', true, 'Choosing the next action'],
    ['mcp__garden__custom', {query: 'chapter titles'}, false, 'Using garden'],
    ['', {query: 'chapter titles'}, false, 'Running an action'],
    ['Agent', {prompt: 'sample'}, false, 'Waiting for a helper'],
    ['Agent', {description: 'Fact check', prompt: 'sample'}, false, 'Waiting for Fact check'],
    ['agent', {tasks: [{name: 'sample'}, {name: 'sample'}], wait: true}, false, 'Waiting for 2 helpers'],
    ['TaskStop', {action: 'wait'}, false, 'Stopping a running task'],
    ['job', {action: 'status'}, false, 'Checking a running task'],
    ['Skill', {skill: 'chapter titles'}, false, 'Reading instructions'],
    ['skill_manage', {action: 'delete', name: 'sample'}, false, 'Removing instructions'],
    ['agents', {action: 'message', text: 'sample'}, false, 'Messaging a helper'],
    ['schedule', {action: 'create', prompt: 'sample'}, false, 'Scheduling a task'],
    ['save_secret', {action: 'request', title: 'sample'}, false, 'Requesting a password or key'],
    ['save_secret', {name: 'sample'}, false, 'Saving a password or key'],
    ['settings', {action: 'set', key: 'sample'}, false, 'Changing a setting'],
    ['settings', {action: 'constructor'}, false, 'Checking settings'],
    ['notify', {cancel: 15, title: 'sample'}, false, 'Canceling a reminder'],
    ['notify', {at: 'sample'}, false, 'Setting a reminder'],
    ['machines', {action: 'run', name: 'sample'}, false, 'Running a command on a device'],
    ['browser', {action: 'open', url: 'sample'}, false, 'Opening a web page'],
    ['memory', {action: 'remove', old: 'sample'}, false, 'Removing a saved detail'],
    ['note', {action: 'read', title: 'sample'}, false, 'Reading a note'],
    ['whiteboard', {action: 'show', title: 'sample'}, false, 'Drawing'],
    ['whiteboard', '{"action":"show","title":"sample', true, 'Drawing'],
    ['whiteboard', {action: 'look', id: 'sample'}, false, 'Looking at a visual'],
    ['whiteboard', {action: 'delete', id: 'sample'}, false, 'Removing a visual'],
    ['desktop', {action: 'type', text: 'sample'}, false, 'Typing on the desktop'],
    ['read', {paths: ['chapters/first.md', 'chapters/second.md']}, false, 'Reading 2 files'],
    ['Read', {file_path: 'chapters/first.md'}, false, 'Reading first.md'],
    ['Read', {file_path: 'chapters/' + 'w'.repeat(33) + '.md'}, false, 'Reading files'],
  ];
  // A call being written is named by its purpose, the same for any partial arguments (two different
  // prefixes must give the same words), and never shows them; once it runs it may get specific.
  const tests = [...names.flatMap(name => [
    [name, {}, false], [name, '{"command":"sample', true], [name, '{"path":"other', true],
  ]), ...samples];
  const phrases = await p.eval(`__mod('lib/liveToolLabel.ts').then(({liveToolLabel}) => ${JSON.stringify(tests)}.map(([name, args, preparing]) => { const words = liveToolLabel(name, args, preparing); return Array.isArray(words) ? words.join(' ') : words; }))`);
  const purpose = new Map();
  for (const [i, [name, , preparing]] of tests.entries()) if (preparing && i < names.length * 3) {
    if (!purpose.has(name)) purpose.set(name, phrases[i]);
    else if (purpose.get(name) !== phrases[i]) purpose.set(name, null);
  }
  for (const [i, [name, , preparing, expected]] of tests.entries()) {
    const phrase = phrases[i];
    // A visual being made is one word: what is drawn is seen right under it.
    check(typeof phrase === 'string' && (phrase === 'Drawing' || /^[A-Z][a-z]+ing .{2,55}$/.test(phrase)) &&
      !phrase.startsWith('Preparing ') && (!preparing || i >= names.length * 3 || purpose.get(name) === phrase) &&
      !/^(Preparing|Running|Editing) \w+ing\b/.test(phrase) && !/\bother\b|\bchapter\b|rm -r/.test(phrase) &&
      !/\b(a|an|the|to|on|for|with|in|another)$|_|sample|chapter titles/.test(phrase) &&
      (!expected || phrase === expected), `${name || '(unknown)'} ${preparing ? 'preparing' : 'running'}: ${phrase}`);
  }
}

/** Inside a page script with `pane` and `t` (its transcript): the turn is said in one voice (see work-fixes.mjs). */
const ONE_VOICE = `(() => {
  const regions = [...t.querySelectorAll('[role="status"], [aria-live]')].filter(e => !e.closest('.work-history'));
  const lines = pane.querySelectorAll(':is(.activity, .turn-fold-now):is([role="status"], [aria-live]), :is([role="status"], [aria-live]) :is(.activity, .turn-fold-now)').length;
  return lines === 0 && regions.length === 1 && regions[0].getAttribute('aria-live') === 'polite' && regions[0].getAttribute('aria-atomic') === 'true' && regions[0].textContent === '';
})()`;

/**
 * The running turn in one line: at the turn's head, right under its plan or goal if it has one, with one mark, one label
 * and one clock, in one height (38 px, 44 px where a finger presses it), said in one voice. Closed, the agent's latest
 * words are the one row under it, six lines of them at most, and neither they nor the label are on the page twice.
 */
async function oneLine(p, tag, opened = false) {
  // Where the header has no room for the chat's words the line above the composer has them while this one is out of
  // view, and only then. (The way back, where there is one, lies over the last 44 px.)
  const once = await until(p, `(() => {
    const pane = document.querySelector('.pane.focused'), t = pane.querySelector('.transcript').getBoundingClientRect(), w = pane.querySelector('.turn-fold-now')?.getBoundingClientRect();
    const seen = !!w && Math.min(w.bottom, t.bottom - (pane.querySelector('.jump-latest') ? 44 + (parseFloat(getComputedStyle(pane.querySelector('.chat')).getPropertyValue('--status')) || 0) : 0)) - Math.max(w.top, t.top) > .8 * w.height;
    return !!w && [!!pane.querySelector('.pane-head .head-state'), !!pane.querySelector('.activity')].join() === (innerWidth > 480 ? 'true,false' : 'false,' + !seen);
  })()`, 2000);
  // The clock is the running step's own, and begins with its first second.
  await until(p, `document.querySelector('.pane.focused .turn-fold.live ${TIME}')`, 2500);
  const g = await p.eval(`(() => {
    const pane = document.querySelector('.pane.focused'), t = pane.querySelector('.transcript'), h = pane.querySelector('.turn-fold.live .work-head');
    if (!h) return null;
    const row = h.closest('.item-fold'), before = row.previousElementSibling, notes = [...pane.querySelectorAll('.work-note:not([hidden], .work-stream)')], note = notes[0];
    const often = words => t.innerText.split(words).length - 1;
    return {
      // The turn's first row: right under the message (a person's or another agent's) or the speaker (or the
      // earlier-page control when the turn starts before the loaded page). Nothing stands between the plan and the line, and nothing after it in that row.
      head: (!before || before.matches('.item-user, .item-speaker, .load-more') || !!before.querySelector('.msg-authored')) && h.previousElementSibling === row.querySelector('.plan-block') && !h.nextElementSibling,
      one: ['.turn-fold-now', '.work-mark .tess', '.turn-time'].map(s => t.querySelectorAll(s).length).join(),
      // One voice: the transcript's single polite, atomic status, silent while the agent works (it says only that
      // the turn waits for the person, or how it ended). Neither the line nor the one above the composer is a live
      // region: they change with every call and every second. (An opened turn's own cards may report their own
      // state; count outside them.)
      announced: ${ONE_VOICE},
      regions: [...t.querySelectorAll('[role="status"], [aria-live]')].filter(e => !e.closest('.work-history')).map(e => e.className || e.tagName),
      fixed: Math.abs(h.getBoundingClientRect().height - (matchMedia('(pointer: coarse)').matches ? 44 : 38)) < .5,
      notes: notes.length,
      under: !!note && row.nextElementSibling === note && note.nextElementSibling?.matches('.transcript-end'),
      clamped: !note || note.getBoundingClientRect().height <= parseFloat(getComputedStyle(note.querySelector('.md')).lineHeight) * 6 + 1,
      twice: [pane.querySelector('.turn-fold-now').textContent, note?.textContent.trim().slice(0, 40)].filter(words => words && often(words) !== 1),
    };
  })()`);
  check(once && g?.head && g.one === '1,1,1' && g.announced && g.fixed && (opened ? !g.notes : g.notes === 1 && g.under && g.clamped && !g.twice.length),
    `${tag}: one line at the turn's head with one clock, ${opened ? 'and no words left under it that the rows already hold' : "the agent's latest words right under it, nothing said twice"}`, { once, ...g });
}

async function statusHeight(p, tag) {
  const f = await wall({ phase: 'seed', id: 'ses_live_height', steps: 9, notes: 2 });
  await open(p, f.id);
  await p.waitFor(`document.querySelector('.pane.focused ${LINE} ${NOW}') && document.querySelector('.pane.focused ${NOTE}')`);
  const g = await p.eval(`__mod('lib/store.ts').then(async m => {
    const session_id = '${f.id}', s = m.state.sessions[session_id];
    const set = (...args) => m.setState('sessions', session_id, ...args);
    const stream = (delta) => m.applyEvent({ type: 'stream_delta', session_id, delta });
    const start = () => m.applyEvent({ type: 'stream_started', session_id, model: 'mock/m', after_seq: s.info.last_seq });
    const stop = () => m.applyEvent({ type: 'stream_ended', session_id });
    const prepare = () => {
      start();
      stream({ part: 'tool_call', index: 0, id: 'height-call', name: 'bash', arguments: '' });
    };
    const frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
    const t = document.querySelector('.pane.focused .transcript-inner');
    const line = () => t.querySelector('.turn-fold.live .work-head');
    // A queued message is real text below the running turn that does not change between steps.
    // (One the server has: nothing comes under it while this measures.)
    set('pending', [{ id: 'height-message', content: [{ type: 'text', text: 'Please show the totals too.' }], files: [], delivery: 'auto', at: Date.now(), sent: true }]);
    while (!t.querySelector('.unsent .msg-user')) await frames();
    const pending = t.querySelector('.unsent .msg-user');
    const top = e => e.getBoundingClientRect().top;
    const size = e => e.getBoundingClientRect().height;
    const label = () => line()?.querySelector('.turn-fold-now')?.textContent ?? '';
    const sample = () => ({ content: size(t), below: top(pending), line: line() ? size(line()) : 0, words: !!t.querySelector('.work-note:not([hidden], .work-stream)'), label: label() });
    await document.fonts.ready;
    await frames();
    await Promise.all(pending.getAnimations().map(a => a.finished));
    const row = line(), before = sample(), flicker = [];
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if ([...record.removedNodes].includes(row)) flicker.push('line removed');
        if (record.target === row && record.attributeName === 'hidden') flicker.push('line hidden');
      }
    });
    observer.observe(row.parentNode, { childList: true });
    observer.observe(row, { attributes: true, attributeFilter: ['hidden'] });
    // Apply a result and the new call separately, within one frame as on the wire.
    await new Promise(resolve => requestAnimationFrame(() => {
      const call = Object.values(s.running)[0];
      m.applyEvent({ type: 'entry_added', session_id, entry: { kind: 'tool_result', seq: s.info.last_seq + 1,
        ts: Date.now(), call_id: call.call_id, tool: call.name, content: [{ type: 'text', text: 'Done.' }], is_error: false } });
      if (!line()) flicker.push('blank after result');
      queueMicrotask(() => { prepare(); resolve(); });
    }));
    await frames();
    observer.disconnect();
    const swapped = { ...sample(), same: line() === row && label() === before.label };
    stop();
    await frames();
    const off = sample();
    prepare();
    await frames();
    const on = sample();
    stop();
    start();
    stream({ part: 'text', index: 0, text: 'The totals match.' });
    // A plain reply's first words wait 180 ms (a lead-in never flashes), and the line 1.5 s until it calls them a reply.
    const written = () => !!t.querySelector('.md.streaming') && label() === 'Writing a reply' && !t.querySelector('.work-note:not([hidden], .work-stream)');
    for (const end = performance.now() + 2500; !written() && performance.now() < end;) await frames();
    return { before, swapped, off, on, flicker, written: written() };
  })`);
  console.log('STATUS HEIGHT', tag, JSON.stringify(g));
  const near = (a, b) => Math.abs(a - b) < 1;
  check(g.swapped.same && g.flicker.length === 0 && near(g.before.below, g.swapped.below) && near(g.before.content, g.swapped.content), `${tag}: a result and the next call do not blink or change height`, g);
  // Stronger than "at most one row": the line has a fixed size and the words under it keep their room, so nothing below moves at all.
  check(g.before.words && g.off.words && g.on.words && g.off.line > 0 && near(g.off.line, g.on.line) && near(g.off.below, g.on.below) && near(g.on.below, g.before.below) && near(g.off.content, g.on.content),
    `${tag}: between steps the live line and the words under it keep their place and size, and text below does not move`, g);
  check(g.written, `${tag}: once the answer is being written the line says only that, and the words said before it are gone`, g);
}

/** Where the end of the page, the line and the newest row are. */
const place = (p) => p.eval(`(() => {
  const t = document.querySelector('.pane.focused .transcript'), v = t.getBoundingClientRect(), at = e => e && { top: e.getBoundingClientRect().top - v.top, bottom: e.getBoundingClientRect().bottom - v.top };
  const line = at(t.querySelector('.work-head')), last = at([...t.querySelectorAll('.work-history')].at(-1));
  return { gap: t.scrollHeight - t.clientHeight - t.scrollTop, line, last, seen: !!line && line.top >= 0 && line.bottom <= v.height && !!last && last.bottom <= v.height + 1 };
})()`);

async function timeline(p, tag) {
  const f = await wall({ phase: 'seed', id: 'ses_live_timeline', steps: 60, notes: 12 });
  await open(p, f.id);
  const said = `document.querySelectorAll('.pane.focused .work-history .msg-assistant').length`;
  check(await until(p, `document.querySelector('.pane.focused ${NOTE}')?.textContent.trim() === 'One last pass to make sure the totals match the checklist:'`), `${tag}: of twelve messages only the newest shows, under the line`);
  check(!(await p.eval(`document.querySelector('.pane.focused .transcript-inner').innerText.includes('First I’ll find the blueprints')`)) && (await p.eval(said)) === 0, `${tag}: older ones wait inside the turn`);
  await oneLine(p, `${tag} collapsed`);
  // The working mark is the app's one loop: it is the only one in the turn, and reduced motion stops it.
  const loops = `document.querySelector('.pane.focused .transcript').getAnimations({subtree:true}).filter(a => a.effect.getTiming().iterations === Infinity)`;
  const mark = `.pane.focused .item-fold .work-mark .tess`;
  check(await p.eval(`${loops}.length === 0`) && (await signLooks(p, mark)).length > 2, `${tag}: the only loop in the turn is the working mark`);
  await p.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
  await sleep(250);
  check(await p.eval(`${loops}.length === 0`) && (await signLooks(p, mark)).length === 1, `${tag}: reduced motion stops the indicator`);
  await p.send('Emulation.setEmulatedMedia', {features: []});
  await p.eval(`document.querySelector('.pane.focused .item-fold').__timelineLine = 1`);
  const click = () => p.eval(`document.querySelector('.pane.focused ${LINE}').click()`);
  await click();
  await until(p, `document.querySelector('.pane.focused .work-earlier')`);
  await frames(p);
  const newest = await history(p, f.id), at = await place(p);
  check(inOrder(newest) && newest.earlier > 0 && newest.rows >= 4 && at.seen, `${tag}: opening shows the newest rows, as many as there is room for under the line, and how many came before`, { newest, at });
  await p.eval(`(() => { window.__rows0 = [...document.querySelectorAll('.pane.focused .work-history')]; document.querySelector('.pane.focused .work-earlier button').click(); })()`);
  check(await until(p, `${said} === 12`) && inOrder(await history(p, f.id)) && (await count(p, '.work-earlier')) === 0, `${tag}: one tap on them and every message and step of the turn is a row, in order, none of them opened`, await history(p, f.id));
  const before = (await history(p, f.id)).rows;
  await wall({ phase: 'step' });
  await wall({ phase: 'say', text: 'The checks are complete. I’ll make one last pass.' });
  check(await until(p, `${said} === 13 && document.querySelector('.pane.focused ${LINE}').getAttribute('aria-expanded') === 'true'`), `${tag}: it stays open through incoming steps and messages`);
  // The call said with these words changes the plan, which is no row. The one after it is.
  await wall({ phase: 'step' });
  await until(p, `document.querySelectorAll('.pane.focused .work-history').length === ${before + 3}`);
  const more = await history(p, f.id);
  const same = await p.eval(`(() => { const rows = [...document.querySelectorAll('.pane.focused .work-history')]; const from = rows.indexOf(__rows0[0]); return from > 0 && __rows0.every((r, i) => rows[from + i] === r); })()`);
  check(inOrder(more) && more.rows === before + 3 && same, `${tag}: a step, the new message and the next step are three new rows at the end, and the rows that were there stay the same ones`, { more, before, same });
  await oneLine(p, `${tag} opened`, true);
  await click();
  check(await until(p, `!document.querySelector('.pane.focused .work-history') && document.querySelectorAll('.pane.focused .work-note').length === 1`) && (await text(p, NOTE)) === 'The checks are complete. I’ll make one last pass.', `${tag}: it closes back to the newest message`);
  // A turn that ends before the page is laid out again ends with its reader still away: its plan stays where it was for them.
  check(await until(p, `!document.querySelector('.pane.focused .transcript[data-reading]')`), `${tag}: …and the page follows its end again`);
  await wall({ phase: 'finish' });
  // This scene's steps set a goal on the way: finished, it is inside the turn. The line says that it worked, in the
  // same row, and the answer follows below.
  const answer = `[...document.querySelectorAll('.pane.focused .msg-assistant')].at(-1)`;
  check(await until(p, `!document.querySelector('.pane.focused .turn-fold.live') && /^Worked\\b/.test(document.querySelector('.pane.focused .work-head')?.textContent ?? '') && ${answer}?.textContent.startsWith('Two repairs')`), `${tag}: finishing leaves the turn's line in place, with the answer below`);
  const own = [await count(p, '.work-note'), await count(p, '.plan-goal'), await p.eval(`document.querySelector('.pane.focused .item-fold').__timelineLine === 1`)];
  check(own.join() === '0,0,true', `${tag}: the turn's own row survives`, own);
  const at0 = await p.eval(`${answer}.getBoundingClientRect().y`);
  await frames(p);
  check(Math.abs(await p.eval(`${answer}.getBoundingClientRect().y`) - at0) < 1, `${tag}: once the finished answer appears, it stays put`);
}

async function longNotePage(p) {
  const tag = '80-message turn';
  const f = await wall({ phase: 'seed', id: 'ses_live_80_notes', steps: 80, notes: 80, batch: 4, compaction: false });
  await open(p, f.id);
  const said = `document.querySelectorAll('.pane.focused .work-history .msg-assistant').length`;
  check(await until(p, `!!document.querySelector('.pane.focused ${LINE}') && !!document.querySelector('.pane.focused ${NOTE}')`), `${tag}: the live line is on the page`);
  check((await count(p, '.work-note')) === 1 && (await p.eval(said)) === 0, `${tag}: one message uses the page by default`);
  await p.eval(`document.querySelector('.pane.focused ${LINE}').click()`);
  // It opens with what has room, a tap brings in 120 more: two taps for these 160 rows.
  for (let i = 0; i < 2; i++) {
    await until(p, `document.querySelector('.pane.focused .work-earlier button')`, 2000);
    const rows = await count(p, '.work-history');
    await p.eval(`document.querySelector('.pane.focused .work-earlier button')?.click()`);
    await until(p, `document.querySelectorAll('.pane.focused .work-history').length > ${rows}`, 2000);
  }
  check(await until(p, `${said} === 80 && document.querySelector('.pane.focused ${LINE}')?.getAttribute('aria-expanded') === 'true'`) && inOrder(await history(p, f.id)), `${tag}: the line and two taps show all 80 messages on the same page`, await history(p, f.id));
  await p.eval(`document.querySelector('.pane.focused ${LINE}').click()`);
  check(await until(p, `${said} === 0 && document.querySelectorAll('.pane.focused .work-note').length === 1`), `${tag}: closing restores the one-message view`);
  await p.eval(`__mod('lib/store.ts').then(m => {
    for (const id of Object.keys(m.state.sessions['${f.id}'].running)) m.setState('sessions', '${f.id}', 'running', id, undefined);
    m.applyEvent({ type: 'stream_started', session_id: '${f.id}', model: 'mock/m', after_seq: m.state.sessions['${f.id}'].info.last_seq });
    m.applyEvent({ type: 'stream_delta', session_id: '${f.id}', delta: { part: 'text', index: 0, text: ' ' } });
  })`);
  await frames(p);
  await frames(p);
  check(await p.eval(`!!document.querySelector('.pane.focused ${LINE}') && !!document.querySelector('.pane.focused ${NOTE}') && !document.querySelector('.pane.focused .work-stream')`), `${tag}: spaces alone open no empty reply and keep the line and the words under it`);
  await p.eval(`__mod('lib/store.ts').then(m => m.applyEvent({ type: 'stream_delta', session_id: '${f.id}', delta: { part: 'text', index: 0, text: 'Checking the totals.' } }))`);
  // The line stays at the head and says that it writes, which needs no clock; the reply streams right below it.
  check(await until(p, `document.querySelector('.pane.focused .item-fold ~ .work-stream .md.streaming') && !document.querySelector('.pane.focused ${NOTE}') && document.querySelector('.pane.focused ${LINE} .turn-fold-now')?.textContent === 'Writing a reply' && !document.querySelector('.pane.focused ${LINE} ${TIME}')`), `${tag}: the streaming reply goes below the line, which says that it writes`, await p.eval(`({ reply: !!document.querySelector('.pane.focused .item-fold ~ .work-stream .md.streaming'), note: document.querySelector('.pane.focused ${NOTE}')?.textContent.slice(0, 60), line: document.querySelector('.pane.focused ${LINE}')?.textContent })`));
}

/** A long turn that has finished is read from its beginning: its first rows, how many more there are, and one tap for those. */
async function longTurn(p, tag, mobile) {
  const f = await wall({ phase: 'seed', id: 'ses_long_done', steps: 84, notes: 12, batch: 3, compaction: false });
  await open(p, f.id);
  await until(p, `document.querySelector('.pane.focused ${LINE}')`);
  await wall({ phase: 'finish', text: 'Two repairs are really missing.' });
  await until(p, `document.querySelector('.pane.focused .turn-fold:not(.live) .turn-fold-sum') && document.querySelector('.pane.focused .turn-foot.last')`);
  await sleep(400);
  const press = async (sel) => {
    const at = await p.eval(`(() => { const r = document.querySelector('.pane.focused ${sel}').getBoundingClientRect(); return { x: r.x + Math.min(40, r.width / 2), y: r.y + r.height / 2 }; })()`);
    await (mobile ? p.tap(at.x, at.y) : p.mouse(at.x, at.y));
  };
  const top = () => p.eval(`document.querySelector('.pane.focused .work-head').getBoundingClientRect().top`);
  const MORE = `document.querySelector('.pane.focused .work-more button')`;
  // Read on in the middle of the view, then with the end of the chat in view.
  for (const [where, go] of [['in the middle of the view', `${MORE}.scrollIntoView({ block: 'center' })`], ['with the end of the chat in view', `(t => { t.scrollTop = t.scrollHeight; })(document.querySelector('.pane.focused .transcript'))`]]) {
    await p.eval(`document.querySelector('.pane.focused .work-head').scrollIntoView({ block: 'center' })`);
    await sleep(200);
    const line = await top();
    await press('.work-head');
    await until(p, MORE);
    await sleep(200);
    const h = await history(p, f.id), moved = await top() - line;
    check(inOrder(h) && h.first === 60 && h.more > 20 && !h.earlier && Math.abs(moved) < 2, `${tag}: a long finished turn opens under its line with its first 60 rows and says how many more there are (${h.more}, moved ${Math.round(moved)} px)`, h);
    await p.eval(go);
    await sleep(300);
    await p.eval(`(() => { const row = document.querySelector('.pane.focused .work-more').previousElementSibling; window.__over = { row, top: row.getBoundingClientRect().top }; })()`);
    await press('.work-more button');
    await until(p, `!${MORE}`);
    await sleep(300);
    const kept = await p.eval(`({ moved: __over.row.getBoundingClientRect().top - __over.top, on: __over.row.isConnected, next: !!__over.row.nextElementSibling?.matches('.work-history'), seen: __over.top > 0 && __over.top < innerHeight })`);
    check(kept.on && kept.next && kept.seen && Math.abs(kept.moved) < 2 && inOrder(await history(p, f.id)), `${tag}: …and one tap puts them in below the row above, which stays where it is ${where} (${Math.round(kept.moved)} px)`, { kept, h: await history(p, f.id) });
    // Closed and opened again it starts from its beginning. Closed with the keyboard from further down, its line comes into view.
    await p.eval(`document.querySelector('.pane.focused .work-head').click()`);
    await until(p, `!document.querySelector('.pane.focused .work-history')`);
    await frames(p);
    const line2 = await rect(p, '.work-head'), view = await rect(p, '.transcript');
    check(line2.y >= view.y - 1 && line2.b <= view.b + 1, `${tag}: …and closed from there with the keyboard, its line is in view, not an empty page`, { line: line2, view });
  }
}

/**
 * A turn that says something long every few steps (more than a line, so it stays on the page while the turn works):
 * opened, at work and finished, what it said stands between the steps it was said between. No message stands apart
 * from its steps, over "N earlier" or under "N more". Only the answer follows that.
 */
async function longWords(p, tag) {
  // Five steps to a message, in one reply: the whole turn is on the first page of the history.
  const turn = Array.from({ length: 16 }, (_, i) => ({
    say: `Part ${i + 1} is checked. The blueprint agrees with the parts list, the bolt sizes match the rules, and nothing in it is missing. The next part has more repairs, so it takes a little longer.`,
    calls: Array.from({ length: 5 }, (_, k) => ['read', { path: `handbook/part_${i + 1}/page_${i * 5 + k + 1}.md` }]),
  }));
  const f = await wall({ phase: 'seed', id: 'ses_long_words', turn, compaction: false });
  await open(p, f.id);
  for (const at of ['at work', 'finished']) {
    if (at === 'finished') await wall({ phase: 'finish', text: 'Nothing is missing.' });
    await until(p, `document.querySelector('.pane.focused .work-head') && !!document.querySelector('.pane.focused .turn-fold.live') === ${at === 'at work'}`);
    await sleep(300);
    await p.eval(`document.querySelector('.pane.focused .work-head').click()`);
    await until(p, `document.querySelector('.pane.focused .work-earlier')`);
    await frames(p);
    const h = await history(p, f.id);
    const { under, answer } = await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/transcript.ts')]).then(([m, t]) => {
      const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > .item')], more = rows.findIndex(r => r.matches('.work-more'));
      return { under: more < 0 ? 0 : rows.slice(more).filter(r => r.querySelector('.md-answer')).length, answer: t.answerParts(m.state.sessions['${f.id}'].entries).length };
    })`);
    check(inOrder(h) && (h.earlier || h.more) && under <= answer, `${tag}: a turn with long messages, ${at}: opened, each of them stands between the steps it was said between`, { ...h, under, answer });
    await p.eval(`document.querySelector('.pane.focused .work-head').click()`);
    await until(p, `!document.querySelector('.pane.focused .work-step')`);
  }
}

const DEVICES = [
  ["desktop", 1280, 860, false, 1],
  ["cover", 344, 780, true, 2],
  ["fold", 841, 701, true, 2],
];

run(async () => {
  let first = true;
  for (const [label, w, h, mobile, dpr] of DEVICES) {
    for (const theme of ["dark", "light"]) {
      const tag = `${label}-${theme}`;
      if (process.env.ONLY && process.env.ONLY !== tag) continue;
      await mock("/__mock/reset");
      const f = await wall({ phase: "seed", steps: 15 });
      const p = await device();
      await p.viewport(w, h, mobile, dpr);
      await signIn(p, `Live ${tag}`);
      await p.theme(theme);
      if (first) { await rules(p); await toolLabels(p); }

      // ── collapsed by default: the goal, the one line, the latest words, and nothing else ──
      const PLAN = ".turn-fold.live .plan-heading";
      await open(p, f.id);
      check(await until(p, `document.querySelector('.pane.focused ${LINE}') && document.querySelector('.pane.focused ${NOTE}')`), `${tag}: the running turn shows its line and the agent's latest words`);
      check((await text(p, `${PLAN} .plan-goal`)) === GOAL, `${tag}: …its goal stands above them`);
      // The label says what happens now, the clock beside it how long the agent has been at it.
      check(await until(p, `${CLOCK}.test(document.querySelector('.pane.focused ${TIME}')?.textContent ?? '')`, 3000) && VERB.test((await text(p, NOW)) ?? "") && !/\d+s\b/.test((await text(p, NOW)) ?? ""), `${tag}: …saying what it does now, and beside it for how long it has worked (${await text(p, NOW)}, ${await text(p, TIME)})`);
      check((await p.eval(`['${PLAN}', '${LINE}'].map(s => document.querySelector('.pane.focused ' + s).getAttribute('aria-expanded')).join()`)) === "false,false", `${tag}: …its plan and its work folded`);
      check((await count(p, WORK)) === 0, `${tag}: …and none of the work is drawn (${await count(p, WORK)})`);
      check((await text(p, NOTE))?.startsWith("I'll check every chapter"), `${tag}: what the agent said stays in view as its latest words`);
      const [user, plan, line, note] = [await rect(p, ".item-user"), await rect(p, PLAN), await rect(p, LINE), await p.eval(`${LETTERS}(document.querySelector('.pane.focused ${NOTE}'))`)];
      check(user && plan && line && plan.y > user.b && line.y >= plan.b && note >= line.b, `${tag}: from the top: the message, the goal, the line, the latest words`, { user, plan, line, note });
      await oneLine(p, `${tag} at rest`);
      if (mobile) {
        const hits = await p.eval(`['${PLAN}', '${LINE}'].map(s => { const e = document.querySelector('.pane.focused ' + s), a = getComputedStyle(e, '::after'), h = e.getBoundingClientRect().height; return Math.max(h, a.content !== 'none' ? h + parseFloat(a.top) * -2 : 0); })`);
        check(hits.every(h => h >= 44), `${tag}: …the goal and the line are both full-size targets for a finger (${hits.map(Math.round)} px)`);
      }
      check((await count(p, ".activity")) === 0, `${tag}: no line above the composer repeats it`);

      // ── updates in place ──
      await p.eval(`(() => {
        const t = document.querySelector('.pane.focused .transcript-inner');
        window.__was = ['.item-fold', '.work-head', '.work-note'].map(s => t.querySelector(s));
        window.__rows = 0;
        window.__rowObs = new MutationObserver((l) => { for (const r of l) for (const n of r.addedNodes) if (n.nodeType === 1 && n.classList.contains('item')) window.__rows++; });
        window.__rowObs.observe(t, { childList: true });
      })()`);
      for (let i = 0; i < 3; i++) {
        await wall({ phase: "step" });
        await sleep(350);
      }
      await frames(p);
      const after = await p.eval(`(() => { window.__rowObs.disconnect(); const t = document.querySelector('.pane.focused .transcript-inner'); return { same: ['.item-fold', '.work-head', '.work-note'].map((s, i) => t.querySelector(s) === __was[i]), rows: window.__rows }; })()`);
      check(after.same.every(Boolean) && after.rows === 0, `${tag}: three more steps update the turn in place (no new rows, same turn, same line, same place for its words)`, after);
      // The step now running reads the second parts list (mock step 17).
      check((await text(p, NOW)) === "Reading parts_list.md", `${tag}: …and the line names the step running now (${await text(p, NOW)})`);
      await oneLine(p, `${tag} after three steps`);
      check((await count(p, WORK)) === 0, `${tag}: …still nothing of the work drawn`);
      await wall({ phase: "prepare" });
      await sleep(700);
      check((await text(p, NOW)) === "Reading parts_list.md" && (await count(p, TIME)) === 0, `${tag}: a call is mostly written at once: the words of the step before it stay for that, its clock does not (${await text(p, NOW)}, ${await text(p, TIME)})`);
      check(await until(p, `document.querySelector('.pane.focused ${NOW}')?.textContent.trim() === 'Writing a command'`, 4500), `${tag}: a call being written for longer shows in the line (${await text(p, NOW)})`);
      await sleep(300);
      check((await count(p, WORK)) === 0, `${tag}: …without a row of its own`);

      // ── a tap opens the work in place, and it stays open for this turn until closed ──
      const tapped = await rect(p, LINE);
      await p.click(`.pane.focused ${LINE}`);
      await frames(p);
      await sleep(300);
      check((await p.eval(`['${PLAN}', '${LINE}'].map(s => document.querySelector('.pane.focused ' + s).getAttribute('aria-expanded')).join()`)) === "false,true", `${tag}: a tap on the line opens the work, not the plan`);
      const opened = await rect(p, LINE);
      const view = await rect(p, ".transcript");
      // It stays under the finger. Only where too little would be seen under it, it gives way for its first rows.
      const room = view.b - tapped.b, moved = opened.y - tapped.y;
      check(room > 170 ? Math.abs(moved) < 2 : moved <= 2 && opened.y >= view.y - 1, `${tag}: …where it is (${Math.round(moved)} px, ${Math.round(room)} px under it)`);
      const at = await place(p), shown = await history(p, f.id);
      check(inOrder(shown) && shown.rows >= 4 && at.seen, `${tag}: …into the newest messages, thoughts and steps, one row each and in order, the last of them in view (${shown.rows} rows, ${shown.earlier} earlier)`, { shown, at });
      check(/^Working · \d+ actions?$/.test((await text(p, NOW)) ?? ""), `${tag}: …and the line counts them: what runs now is said by its own row (${await text(p, NOW)})`);
      await oneLine(p, `${tag} work opened`, true);
      if (shown.earlier) await p.eval(`document.querySelector('.pane.focused .work-earlier button').click()`);
      check(await until(p, `!document.querySelector('.pane.focused .work-earlier')`, 2000) && inOrder(await history(p, f.id)) && (await count(p, ".thinking")) >= 2, `${tag}: …and with what came before, every one of them`, await history(p, f.id));
      await wall({ phase: "step" });
      await sleep(500);
      const longer = await history(p, f.id);
      check((await p.eval(`document.querySelector('.pane.focused ${LINE}')?.getAttribute('aria-expanded')`)) === "true" && inOrder(longer) && longer.rows > shown.told, `${tag}: …it stays open and grows as the work goes on`, longer);
      await p.eval(`(() => { const e = document.querySelector('.pane.focused ${LINE}'); e.scrollIntoView({ block: 'center' }); e.click(); })()`);
      await frames(p);
      await sleep(300);
      const closed = await place(p);
      check((await count(p, WORK)) === 0 && (await count(p, NOTE)) === 1 && closed.gap <= 2, `${tag}: a second tap folds it again and the view is at its end`, closed);

      // ── what needs the user, what it shares and draws stay outside ──
      await wall({ phase: "extras" });
      check(await until(p, `document.querySelector('.pane.focused .approval')`), `${tag}: an approval waits outside the turn`);
      check(await until(p, `document.querySelector('.pane.focused .ivis, .pane.focused .board-card')`), `${tag}: …a drawing shows in the chat`);
      check((await count(p, ".shared-file")) >= 1, `${tag}: …and the shared file`);
      check((await count(p, WORK)) === 0, `${tag}: …while the steps stay folded`);
      // Waiting for the person is not work: the line keeps to what was done before, and no clock runs.
      // For what it waits its card says, and the header where that has room for it.
      const waits = `(() => { const pane = document.querySelector('.pane.focused'), head = pane.querySelector('.pane-head .state-words')?.textContent; return pane.querySelector('${NOW}')?.textContent.trim() + '|' + (head ?? pane.querySelector('.chat').classList.contains('terse')); })()`;
      check(await until(p, `/^\\d+ actions?\\|(Delete files\\?|true)$/.test(${waits}) && /Deletes? files/.test(document.querySelector('.pane.focused .approval').textContent) && !document.querySelector('.pane.focused ${TIME}')`, 2000), `${tag}: …and the line says how much was done before it waited, without a clock (${await p.eval(waits)}, ${await text(p, TIME)})`);
      const order = await p.eval(`(() => { const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > *')]; const i = (sel) => rows.findIndex((r) => r.matches(sel) || r.querySelector(sel)); return [i('.turn-fold.live'), i('.ivis, .board-card'), i('.shared-file'), i('.approval')]; })()`);
      check(order.every((n, i) => n >= 0 && (!i || n > order[i - 1])), `${tag}: …all of it below the line, in order`, order);

      // ── the turn ends: the same row, in the same place, says so, and the answer follows ──
      await p.eval(`document.querySelector('.pane.focused .item-fold').__probe = 2`);
      // Where the turn's row is under the message, measured in one go (the view may move as the turn ends).
      const under = () => p.eval(`(() => { const f = document.querySelector('.pane.focused .item-fold').getBoundingClientRect(); const u = document.querySelector('.pane.focused .item-user').getBoundingClientRect(); return { gap: f.top - u.bottom, h: f.height }; })()`);
      await sleep(300);
      const before = await under();
      await wall({ phase: "finish" });
      check(await until(p, `!document.querySelector('.pane.focused .turn-fold.live') && document.querySelector('.pane.focused .item-foot')`, 5000), `${tag}: the turn ends`);
      await frames(p);
      await sleep(300);
      const done = await under();
      check((await p.eval(`document.querySelector('.pane.focused .item-fold')?.__probe`)) === 2, `${tag}: …the turn's row is the same one`);
      // (In this scene the second parts list is missing and the command written after it fails.)
      const [goal, sum, failed] = [await text(p, ".item-fold .plan-goal"), await text(p, ".work-head .turn-fold-sum"), await text(p, ".work-head .turn-fold-failed")];
      check(goal === null && /^Worked for (\d+m )?\d+s · audit\.md shared · 1 picture$/.test(sum ?? "") && failed === null, `${tag}: …its goal is in the turn now, as it is when the chat is opened again, and its line says how long it worked and what came out of it, not what failed on the way (${sum}, ${failed})`, { goal, sum, failed });
      check(Math.abs(done.gap - before.gap) < 1 && Math.abs(done.h - (mobile ? 44 : 38)) < 1 && (await count(p, `:is(${NOW}, ${TIME}, .work-note)`)) === 0, `${tag}: …one line in the same place, and nothing says any more that it works`, { before, done });
      check([...(await p.eval(`[...document.querySelectorAll('.pane.focused .msg-assistant')].map(e => e.textContent)`))].at(-1)?.startsWith("Two repairs are really missing"), `${tag}: …the answer right below what it drew and shared`);
      check((await count(p, WORK)) === 0, `${tag}: …and the work stays folded`);
      // What failed says so where it stands.
      await p.eval(`document.querySelector('.pane.focused .work-head').click()`);
      const failures = `[...document.querySelectorAll('.pane.focused .work-step')].filter((e) => e.querySelector('.step-failed') || /^Couldn’t /.test(e.querySelector('.step-words')?.textContent ?? '')).length`;
      check(await until(p, `${failures} === 2`), `${tag}: …opened, the two steps that failed say it (${await p.eval(failures)})`);
      await p.eval(`document.querySelector('.pane.focused .work-head').click()`);
      await until(p, `!document.querySelector('.pane.focused .work-step')`);
      if (first) await p.shot(`${process.env.E2E_OUT ?? "/tmp"}/shots/live-done-${tag}.png`);

      if (first) {
        // ── a reader scrolled up keeps their place while the turn updates ──
        const g = await wall({ phase: "seed", steps: 30, id: "ses_live_long", history: 8 });
        await open(p, g.id);
        await until(p, `document.querySelector('.pane.focused ${LINE}')`);
        await sleep(600);
        const ws = await place(p);
        check(ws.gap <= 2, `${tag}: following, the view is at the end (${ws.gap})`);
        const scrollUp = async () => {
          await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true })); t.scrollTop -= 400; })()`);
          await sleep(400);
        };
        await scrollUp();
        const top = () => p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); const tr = t.getBoundingClientRect(); const row = [...t.querySelectorAll('.transcript-inner > .item')].find((r) => r.getBoundingClientRect().bottom > tr.top + 1); row.__top = row.__top ?? 1; return { y: row.getBoundingClientRect().y, mark: row.__top }; })()`);
        const t0 = await top();
        for (let i = 0; i < 3; i++) {
          await wall({ phase: "step" });
          await sleep(300);
        }
        const jump = label => `document.querySelectorAll('.pane.focused .jump-latest').length === 1 && document.querySelector('.pane.focused .jump-latest').textContent.trim() === '${label}'`;
        check(await until(p, jump('Latest'), 2000), `${tag}: while only actions arrive, "Latest" is offered once`);
        await wall({ phase: "say", text: "Parts 1 to 9 are checked. Now the last two parts." });
        await sleep(500);
        const t1 = await top();
        check(Math.abs(t1.y - t0.y) < 2, `${tag}: a reader scrolled up stays where they were while the turn updates (${Math.round(t1.y - t0.y)} px)`);
        // One way back. What the agent says at work isn't a separate message.
        check(await until(p, jump('Latest'), 2000), `${tag}: the same control does not count what the agent says at work as a reply`);
        const status = await p.eval(`(() => {
          const said = (e, s) => e?.querySelector(s)?.textContent ?? '', minutes = t => Number(/(\\d+)m/.exec(t)?.[1] ?? 0);
          const pane = document.querySelector('.pane.focused'), head = pane.querySelector('.head-state'), row = document.querySelector('.srow.active');
          return { head: said(head, '.state-line'), list: said(row, '.state-line'), above: !!pane.querySelector('.activity'), apart: Math.abs(minutes(said(head, '.state-since')) - minutes(said(pane, '${TIME}'))) };
        })()`);
        check(status.head.length > 3 && status.head === status.list && !status.above && status.apart <= 1, `${tag}: …with the line out of view, the header goes on saying what the list says, with the turn's clock (${status.head})`, status);
        await p.click(".pane.focused .jump-latest");
        await sleep(500);
        const back = await place(p);
        check(back.gap <= 2, `${tag}: …which goes back to the end (${back.gap})`);
        check(((await text(p, NOTE)) ?? "").includes("Now the last two parts"), `${tag}: the newest words show under the line (${await text(p, NOTE)})`);

        // ── pressed, the header's words show the work at its end; what came before goes in above it ──
        await scrollUp();
        await p.click(".pane.focused .head-state");
        await until(p, `document.querySelector('.pane.focused .work-earlier')`, 2000);
        await sleep(400);
        const shown = await place(p);
        check(shown.seen && shown.gap <= 2 && inOrder(await history(p, g.id)) && (await count(p, ".activity")) === 0, `${tag}: pressed, the header's words show the work at its end, with the line in view again`, shown);
        const held = await p.eval(`(async () => {
          const rows = [...document.querySelectorAll('.pane.focused .work-history')], y = rows[0].getBoundingClientRect().top;
          document.querySelector('.pane.focused .work-earlier button').click();
          await new Promise(r => setTimeout(r, 300));
          window.__first = rows[0];
          return { moved: rows[0].getBoundingClientRect().top - y, same: rows.every(r => r.isConnected) };
        })()`);
        check(held.same && Math.abs(held.moved) < 2 && inOrder(await history(p, g.id)), `${tag}: "earlier" puts the rest in above the rows on the screen, which stay where they are (${Math.round(held.moved)} px)`, held);
        const said = await p.eval(`(() => { const t = [...document.querySelectorAll('.pane.focused .work-history')].map(e => e.textContent).join(' '); return [t.indexOf("I'll check every chapter"), t.indexOf("Now the last two parts")]; })()`);
        check(said[0] >= 0 && said[0] < said[1], `${tag}: …the newest words after what it said before, which stays in the turn while it works`, said);
        const y0 = await p.eval(`__first.getBoundingClientRect().top`);
        for (let i = 0; i < 3; i++) {
          await wall({ phase: "step" });
          await sleep(300);
        }
        const y1 = await p.eval(`__first.getBoundingClientRect().top`);
        check(Math.abs(y1 - y0) < 2 && await until(p, jump('Latest'), 2000), `${tag}: …they stay there as more steps arrive, and "Latest" is offered (${Math.round(y1 - y0)} px)`);
        await p.click(".pane.focused .jump-latest");
        await until(p, `!document.querySelector('.pane.focused .jump-latest')`, 2000);
        await p.click(".pane.focused .head-state");
        await sleep(400);
        const away = await place(p);
        check((await count(p, WORK)) === 0 && (await count(p, NOTE)) === 1 && away.gap <= 2 && (await count(p, ".activity")) === 0, `${tag}: …pressed at the end of the work, they put it away`, away);

        // Words between steps are read in full, here as in the opened work.
        await p.viewport(344, 882, false, 1);
        const note = 'Checking ' + 'WWW '.repeat(36) + 'now.';
        await wall({ phase: 'say', text: note });
        await until(p, `document.querySelector('.pane.focused ${NOTE}')?.textContent.trim() === '${note}'`);
        await frames(p); // The page follows what grew in the same frame, before it is painted.
        const whole = await p.eval(`(() => { const n = document.querySelector('.pane.focused ${NOTE}'), md = n.querySelector('.md'), v = n.closest('.transcript').getBoundingClientRect(); return { h: md.getBoundingClientRect().height, full: md.scrollHeight, text: n.textContent.trim(), end: v.bottom - n.getBoundingClientRect().bottom }; })()`);
        check(whole.text === note && whole.full <= whole.h + 1 && whole.end >= 0 && (await count(p, '.activity')) === 0, `${tag}: long words are there to the last one, and the line stays in view`, whole);
        await p.eval(`document.querySelector('.pane.focused ${LINE}').click()`);
        await frames(p);
        check(await p.eval(`[...document.querySelectorAll('.pane.focused .work-history')].some(row => row.innerText.includes('${note}'))`), `${tag}: the opened work has all of them`);
        await p.eval(`document.querySelector('.pane.focused ${LINE}').click()`);
        await frames(p);
        const words = await p.eval(`(() => { const n = document.querySelector('.pane.focused ${NOTE}'); return { y: n.getBoundingClientRect().y, text: n.textContent.trim() }; })()`);
        await wall({ phase: 'say', text: 'Checking one more.' });
        await until(p, `document.querySelector('.pane.focused ${NOTE}')?.textContent.trim() === 'Checking one more.'`);
        const next = await p.eval(`document.querySelector('.pane.focused ${NOTE}').getBoundingClientRect().y`);
        check(words.text === note && Math.abs(next - words.y) < 1, `${tag}: shorter words after them begin in the same place: the page does not come down`, { words, next });
        // Multiple paragraphs are prose, even when followed by another action: a report, all of it on the page.
        await wall({ phase: 'say', text: Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long update about the parts checked so far.`).join('\n\n') });
        check(await until(p, `document.querySelectorAll('.pane.focused .item-fold ~ .item:not(.work-note) .msg-assistant p').length === 40 && [...document.querySelectorAll('.pane.focused .msg-assistant p')].at(-1).textContent.startsWith('Line 40 ') && !document.querySelector('.pane.focused .work-note')`), `${tag}: all forty paragraphs are in a report, not clipped under the line`);
        await wall({ phase: 'say', text: 'Now the last part.' });
        check(await until(p, `document.querySelector('.pane.focused .item:has(p:nth-of-type(40)) + .work-note:not([hidden])')?.textContent.trim() === 'Now the last part.'`), `${tag}: what it says after a report stands under the report`);

        await p.viewport(w, h, mobile, dpr);
        await frames(p);
        await timeline(p, tag);
        await longNotePage(p);

        // ── a turn of 300 steps: only the newest page is loaded, and still one line, no hidden rows ──
        const big = await wall({ phase: "seed", steps: 300, id: "ses_live_big" });
        await open(p, big.id);
        check(await until(p, `document.querySelector('.pane.focused ${LINE}')`, 8000), `${tag}: a 300-step turn shows its line`);
        await sleep(500);
        const drawn = await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript-inner'); return { rows: t.querySelectorAll(':scope > .item').length, all: t.querySelectorAll('*').length }; })()`);
        check(VERB.test((await text(p, NOW)) ?? ""), `${tag}: …saying what it does now (${await text(p, NOW)})`);
        check((await count(p, WORK)) === 0 && drawn.rows <= 4 && drawn.all < 120, `${tag}: …with nothing of the work in the page (${drawn.rows} rows, ${drawn.all} elements)`);
        await p.eval(`document.querySelector('.pane.focused ${LINE}').click()`);
        await until(p, `document.querySelector('.pane.focused .work-earlier')`);
        await frames(p);
        const few = await history(p, big.id);
        check(inOrder(few) && few.rows <= 20 && few.earlier > 40, `${tag}: …and opened, only the rows the view has room for (${few.rows} rows, ${few.earlier} earlier)`, few);
        await longTurn(p, tag, mobile);
        await longWords(p, tag);

        // ── the same in a Claude Code chat, a bot's chat and a helper's transcript ──
        for (const [kind, opts] of [["Claude Code", { claude: true }], ["bot", { bot: true }], ["helper", { helper: true }]]) {
          await mock("/__mock/reset");
          const k = await wall({ phase: "seed", steps: 9, notes: 2, ...opts, id: `ses_live_${kind.replace(/\W/g, "").toLowerCase()}` });
          await open(p, k.id);
          check(await until(p, `document.querySelector('.pane.focused ${LINE}')`), `${tag}: ${kind}: the running turn shows its line`);
          await sleep(400);
          check((await count(p, WORK)) === 0 && VERB.test((await text(p, NOW)) ?? ""), `${tag}: ${kind}: …with its work folded (${await text(p, NOW)})`);
          await oneLine(p, `${tag}: ${kind}`);
          check(((await text(p, NOTE)) ?? "").startsWith("The lists are in a separate folder"), `${tag}: ${kind}: …with its latest words`);
          await p.shot(`${process.env.E2E_OUT ?? '/tmp'}/shots/live-${kind.toLowerCase().replace(/\W/g, '-')}-${tag}.png`);
          if (opts.bot) {
            const ord = await p.eval(`(() => { const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > .item')]; return [rows.findIndex((r) => r.matches('.item-speaker')), rows.findIndex((r) => r.matches('.item-fold'))]; })()`);
            check(ord[0] >= 0 && ord[0] < ord[1], `${tag}: ${kind}: who speaks sits above the line`, ord);
          }
          await wall({ phase: "finish" });
          check(await until(p, `!document.querySelector('.pane.focused .turn-fold.live') && document.querySelector('.pane.focused .turn-fold')`, 5000), `${tag}: ${kind}: …and becomes the finished line`);
        }

        // ── a bot's new reply: who speaks goes above the line while it streams, and stays there ──
        await mock("/__mock/reset");
        const c = await wsClient(`live ${tag}`);
        const dm = (await c.rpc("create_session", { kind: "chat", bot_id: "bot_nova01" }).catch(() => null))?.result;
        if (dm?.id) {
          await open(p, dm.id);
          await sleep(500);
          await c.rpc("send", { session_id: dm.id, content: [{ type: "text", text: "run the tests please" }], delivery: "auto", attachments: [] });
          check(await until(p, `document.querySelector('.pane.focused .item-speaker')`, 8000), `${tag}: a bot's reply streams in`);
          const sp = await p.eval(`(() => { const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > .item')]; const s = rows.findIndex((r) => r.matches('.item-speaker')), l = rows.findIndex((r) => r.matches('.item-fold')); rows[s].__probe = 3; return [s, l]; })()`);
          check(sp[1] < 0 || sp[0] < sp[1], `${tag}: …who speaks above the line`, sp);
          await until(p, `!document.querySelector('.pane.focused .send-btn.stop')`, 20000);
          await sleep(400);
          const sp2 = await p.eval(`(() => { const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > .item')]; const s = rows.findIndex((r) => r.matches('.item-speaker')); return [s, rows.findIndex((r) => r.matches('.item-fold')), rows[s]?.__probe]; })()`);
          check(sp2[0] < sp2[1] && sp2[2] === 3, `${tag}: …and stays there, the same row, once it is done`, sp2);
        }
        c.close?.();
      }
      if (theme === 'dark' && label !== 'fold') await statusHeight(p, tag);
      console.log(tag, "errors", p.errors);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      first = false;
      await p.close();
    }
  }
  await headSizes();
  finish();
});
