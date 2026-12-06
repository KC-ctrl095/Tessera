// A running turn folds its steps into a Working line and ends its notes with the current status:
// collapsed by default, open on a tap (and open until closed), updated in place, with what the
// agent says, what needs the user, what it shares and draws outside it; when the turn ends the same line
// becomes the finished one ("Worked for …") without moving. Native, Claude Code, bot and helper chats;
// desktop, cover screen (344 px) and Fold open, dark and light. ONLY=desktop-dark runs one.
import { headSizes } from './live-head.mjs';
import { check, device, finish, mock, run, signIn, sleep, wsClient } from "./cdp.mjs";

const open = (p, sid) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${sid}', { pane: m.workspace.focused() }))`);
const count = (p, sel) => p.eval(`document.querySelectorAll(${JSON.stringify(`.pane.focused ${sel}`)}).length`);
const text = (p, sel) => p.eval(`document.querySelector(${JSON.stringify(`.pane.focused ${sel}`)})?.textContent?.trim() ?? null`);
const rect = (p, sel) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(`.pane.focused ${sel}`)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom }; })()`);
const until = (p, expr, ms = 6000) => p.waitFor(expr, ms).then(() => true, () => false);
const frames = (p) => p.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
const wall = (body) => mock("/__mock/live-wall", body);
/** Rows of a turn's work: none of them is drawn while the line is folded. */
const WORK = ".tool, .steps, .thinking, .compaction, .learned";
const LINE = ".turn-fold.live .turn-fold-head";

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
    // Said something, then works: the line, then what it said.
    const work = [u(1, 0, 'go'), a(2, 1000, ['Looking.', call('c1', 'bash')]), r(3, 2000, 'c1', 'bash'), a(4, 3000, [{ type: 'thinking', text: 'hm' }, call('c2', 'read')]), r(5, 4000, 'c2', 'read'), { seq: 6, ts: 5000, kind: 'compaction', summary: 's', first_kept_seq: 1, tokens_before: 9, tokens_after: 1 }, a(7, 6000, [call('c3', 'grep')])];
    res.working = kinds(derive(work, true));
    // It says something new: that shows below what it said before, which stays (it folds in when the turn ends).
    const said = derive([...work, r(8, 7000, 'c3', 'grep'), a(9, 8000, ['Now the rest.', call('c4', 'bash')])], true);
    res.said = kinds(said.slice(1));
    res.saidText = said.filter((it) => it.k === 'narr').map((it) => it.text).join(' | ');
    // Woken again after it answered (a helper's report came in): its new words show, not only the answer before them.
    const report = { seq: 3, ts: 2000, kind: 'user', author: 'subagent:ses_r1', content: [{ type: 'text', text: '[Report from subagent "r" · 1 step · 1 s · session ses_r1]\\n\\nok' }] };
    res.woke = kinds(derive([u(1, 0, 'go'), a(2, 1000, ['Started a helper.']), report, a(4, 3000, ['The report is in, checking it.', call('c5', 'read')])], true));
    // Nothing yet: the line is there (drawn once something is in it).
    res.fresh = kinds(derive([u(1, 0, 'go')], true));
    // What it shared, drew or needs a secret for stays out; so does an error after its work.
    const shared = [u(1, 0, 'go'), a(2, 1000, [call('w1', 'whiteboard', { action: 'show', html: '<p>x</p>' }), call('f1', 'share_file', { path: 'a.txt' }), call('s1', 'save_secret', { action: 'save' }), call('b1', 'bash')]), r(3, 1100, 'w1', 'whiteboard'), r(4, 1200, 'f1', 'share_file'), r(5, 1300, 's1', 'save_secret'), r(6, 1400, 'b1', 'bash'), { seq: 7, ts: 1500, kind: 'notice', level: 'error', text: 'Model request failed' }];
    res.shared = kinds(derive(shared, true));
    // The same turn, finished: the same line (same key), now done, the answer below it.
    const done = [...work, r(8, 7000, 'c3', 'grep'), a(9, 9000, ['All done.'])];
    const live = derive(done.slice(0, 7), true).find((it) => it.k === 'fold');
    const fin = derive(done, false).find((it) => it.k === 'fold');
    res.handover = live.key === fin.key && live.live === true && !fin.live;
    res.finished = kinds(derive(done, false));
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
    res.headlessOff = kinds(m.deriveItems(tail, new m.ItemCache(), true, { fold: true }));
    return res;
  })`);
  check(out.working === "user,fold*,narr", `rules: a running turn is its message, a live line and what the agent said (${out.working})`);
  check(out.said === "fold*,narr,narr" && out.saidText === "Looking. | Now the rest.", `rules: …it says something new: that shows below what it said before, which stays while it works (${out.said}: ${out.saidText})`);
  check(out.woke === "user,fold*,text,narr", `rules: …also after an earlier answer in the same turn (${out.woke})`);
  check(out.fresh === "user,fold*", `rules: the line is there from the start (${out.fresh})`);
  check(out.shared === "user,fold*,board,file,tool,notice", `rules: a drawing, a shared file, a secure entry and an error stay out (${out.shared})`);
  check(out.handover && out.finished === "user,fold,text,turn", `rules: when it ends the same line is the finished one (${out.finished})`);
  check(out.opened === "user,fold*,narr,steps,compaction,tool", `rules: opened, the live line is the turn as it is so far (${out.opened})`);
  check(out.incremental, "rules: the live deriver agrees with a full pass at every step");
  check(out.headless === "fold*,narr partial", `rules: a running turn whose message isn't loaded folds too (${out.headless})`);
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
    ['machines', '{"action":"run","command":"sample', true, 'Preparing a machine action'],
    ['mcp__other__custom', {query: 'chapter titles'}, false, 'Running another step'],
    ['TaskStop', {}, false, 'Stopping a background job'],
  ];
  const tests = [...names.flatMap(name => [
    [name, {}, false], [name, '{"command":"sample', true],
  ]), ...samples];
  const phrases = await p.eval(`__mod('lib/liveToolLabel.ts').then(({liveToolLabel}) => ${JSON.stringify(tests)}.map(([name, args, preparing]) => liveToolLabel(name, args, preparing)))`);
  for (const [i, [name, , preparing, expected]] of tests.entries()) {
    const phrase = phrases[i];
    check(typeof phrase === 'string' && /^[A-Z][a-z]+ing .{2,55}$/.test(phrase) &&
      (preparing === phrase.startsWith('Preparing ')) && !/^(Preparing|Running|Editing) \w+ing\b/.test(phrase) &&
      !/\b(a|an|the|to|on|for|with|in|another)$|_|sample|chapter titles/.test(phrase) &&
      (!expected || phrase === expected), `${name || '(unknown)'} ${preparing ? 'preparing' : 'running'}: ${phrase}`);
  }
}

async function railEnd(p, tag, joined) {
  const g = await p.eval(`(() => {
    const label = document.querySelector('.pane.focused .turn-fold-now'), row = label?.parentElement;
    if (!row) return null;
    const rail = e => getComputedStyle(e, '::before');
    const mark = e => getComputedStyle(e, '::after');
    const prior = row.previousElementSibling;
    const r = row.getBoundingClientRect(), line = rail(row), square = mark(row);
    const note = prior.querySelector('.md'), words = label.getBoundingClientRect();
    const latest = [...row.parentElement.querySelectorAll('[data-note-rail]:not([data-note-rail~="status"])')].at(-1);
    return {
      tail: row.nextElementSibling?.matches('.transcript-end'),
      status: row.matches('[data-note-rail~="status"][data-note-rail~="current"]') && !row.closest('.turn-fold-head'),
      singleSquare: getComputedStyle(label, '::before').content === 'none' && parseFloat(square.width) === 5,
      quiet: !label.closest('[aria-live], [role="status"]'),
      railToMark: Math.abs(r.height - parseFloat(line.bottom) - parseFloat(square.top) - parseFloat(square.height)/2) <= 1,
      joined: row.matches('[data-note-rail~="joined"]'),
      aligned: !!note && rail(prior).left === line.left && mark(prior).left === square.left &&
        Math.abs(note.getBoundingClientRect().left - words.left) < .5 && getComputedStyle(note).fontSize === getComputedStyle(label).fontSize,
      sameGap: Math.abs(r.top - prior.getBoundingClientRect().bottom + parseFloat(line.top)) < .5 && parseFloat(rail(prior).bottom) === 0,
      noteBright: latest?.matches('[data-note-rail~="bright"]:not([data-note-rail~="current"])') && mark(latest).backgroundColor !== square.backgroundColor,
      start: parseFloat(line.top) === 0,
    };
  })()`);
  check(g?.tail && g.status && g.singleSquare && g.railToMark && g.quiet && g.joined === joined &&
    (joined ? g.aligned && g.sameGap && g.noteBright : g.start), `${tag}: the status is the last rail node and the only live mark`, g);
}

async function statusHeight(p, tag) {
  const f = await wall({ phase: 'seed', id: 'ses_live_height', steps: 9, notes: 2 });
  await open(p, f.id);
  await p.waitFor(`document.querySelector('.pane.focused .turn-fold-now') && document.querySelectorAll('.pane.focused .live-note').length === 2`);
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
    const status = () => t.querySelector('[data-note-rail~="status"]:not([hidden])');
    // A queued message is real text below the running turn that does not change between steps.
    set('pending', [{ id: 'height-message', content: [{ type: 'text', text: 'Please show the totals too.' }], delivery: 'auto', at: Date.now() }]);
    const note = t.querySelector('.current-note').parentElement;
    const pending = t.querySelector('.msg-user.pending');
    const head = t.querySelector('.turn-fold-head');
    const top = e => e.getBoundingClientRect().top;
    const size = e => e.getBoundingClientRect().height;
    const sample = () => ({ content: size(t), below: top(pending), relative: top(pending) - top(note), head: size(head),
      row: !!status(), current: note.matches('[data-note-rail~="current"]') });
    await document.fonts.ready;
    await frames();
    await Promise.all(pending.getAnimations().map(a => a.finished));
    const row = status(), pitch = row.getBoundingClientRect().bottom - note.getBoundingClientRect().bottom;
    const before = sample(), flicker = [];
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if ([...record.removedNodes].includes(row)) flicker.push('row removed');
        if (record.target === row && record.attributeName === 'hidden') flicker.push('row hidden');
      }
    });
    observer.observe(t, { childList: true });
    observer.observe(row, { attributes: true, attributeFilter: ['hidden'] });
    // Apply a result and the new call separately, within one frame as on the wire.
    await new Promise(resolve => requestAnimationFrame(() => {
      const call = Object.values(s.running)[0];
      m.applyEvent({ type: 'entry_added', session_id, entry: { kind: 'tool_result', seq: s.info.last_seq + 1,
        ts: Date.now(), call_id: call.call_id, tool: call.name, content: [{ type: 'text', text: 'Done.' }], is_error: false } });
      if (!status()) flicker.push('blank after result');
      queueMicrotask(() => { prepare(); resolve(); });
    }));
    await frames();
    observer.disconnect();
    const swapped = { ...sample(), same: status() === row && status()?.textContent === 'Preparing a command' };
    stop();
    await frames();
    const off = sample();
    prepare();
    await frames();
    const on = sample();
    stop();
    start();
    stream({ part: 'text', index: 0, text: 'The totals match.' });
    await frames();
    return { pitch, before, swapped, off, on, flicker, streaming: !!t.querySelector('.md.streaming') && !status() };
  })`);
  console.log('STATUS HEIGHT', tag, JSON.stringify(g));
  const near = (a, b) => Math.abs(a - b) < 1;
  check(g.swapped.same && g.flicker.length === 0 && near(g.before.relative, g.swapped.relative) && near(g.before.content, g.swapped.content), `${tag}: a result and the next call do not blink or change height`, g);
  check(!g.off.row && g.off.current && g.on.row && !g.on.current && g.streaming && near(g.on.relative, g.before.relative) && near(g.on.head, g.off.head) &&
    near(g.on.content - g.off.content, g.pitch) && near(g.on.relative - g.off.relative, g.pitch) && Math.abs(g.on.below - g.off.below) <= g.pitch + 1,
    `${tag}: no empty row, and text below moves at most one row when the status changes`, g);
}

async function timeline(p, tag) {
  const f = await wall({ phase: 'seed', id: 'ses_live_timeline', steps: 60, notes: 12 });
  await open(p, f.id);
  check(await until(p, `document.querySelector('.pane.focused .earlier-notes')?.textContent.trim() === '8 earlier notes'`), `${tag}: only the newest four notes are drawn`);
  check((await count(p, '.live-note')) === 4 && (await count(p, '.current-note')) === 1, `${tag}: only the newest note is bright`);
  const notes = await p.eval(`[...document.querySelectorAll('.pane.focused .live-note')].map(e => ({details: e.textContent, color: getComputedStyle(e.previousElementSibling.querySelector('.md')).color}))`);
  check(notes.slice(0, 3).every(n => /^(\w+ \d+ [\w ]+)( · \w+ \d+ [\w ]+)?( · \+\d+)?$/.test(n.details)) && !notes[3]?.details && notes[0]?.color !== notes[3]?.color, `${tag}: only past notes show safe, counted step summaries`, notes);
  await p.waitFor(`document.querySelector('.pane.focused .turn-fold-now')`);
  await railEnd(p, `${tag} collapsed`, true);
  await p.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
  check(await p.eval(`getComputedStyle(document.querySelector('.pane.focused .turn-fold-now').parentElement, '::after').animationName === 'none'`), `${tag}: reduced motion stops the indicator`);
  await p.send('Emulation.setEmulatedMedia', {features: []});
  check(await p.eval(`(() => {
    const mark = document.querySelector('.pane.focused .turn-fold-now').parentElement;
    const animation = () => getComputedStyle(mark, '::after').animationName;
    const visible = animation();
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      return visible !== 'none' && animation() === 'none';
    } finally {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    }
  })()`), `${tag}: the live mark rests in a hidden tab`);
  const head = `.pane.focused ${LINE}`;
  await p.eval(`document.querySelector('${head}').__timelineLine = 1`);
  const click = () => p.eval(`document.querySelector('.pane.focused .earlier-notes').click()`);
  await click();
  check(await until(p, `document.querySelectorAll('.pane.focused .live-note').length === 12`), `${tag}: earlier notes open without showing the tools`);
  await wall({ phase: 'step' });
  await wall({ phase: 'say', text: 'The checks are complete. I’ll make one last pass.' });
  check(await until(p, `document.querySelectorAll('.pane.focused .live-note').length === 13 && document.querySelector('.pane.focused .earlier-notes').getAttribute('aria-expanded') === 'true'`), `${tag}: earlier notes stay open through incoming steps and notes`);
  check((await count(p, WORK)) === 0, `${tag}: earlier notes still leave the work hidden`);
  await railEnd(p, `${tag} earlier notes open`, true);
  await click();
  check(await until(p, `document.querySelectorAll('.pane.focused .live-note').length === 4`), `${tag}: earlier notes collapse again`);
  await wall({ phase: 'finish' });
  const answer = '.pane.focused .msg-assistant';
  check(await until(p, `!document.querySelector('${head}') && document.querySelector('${answer}')?.textContent.startsWith('Two exercises')`), `${tag}: finishing replaces the timeline with the answer`);
  check((await count(p, '.live-note, .earlier-notes')) === 0 && await p.eval(`document.querySelector('.pane.focused .turn-fold-head').__timelineLine === 1`), `${tag}: the fold line itself survives the timeline`);
  const at = await rect(p, '.msg-assistant');
  await frames(p);
  const later = await rect(p, '.msg-assistant');
  check(at && later && Math.abs(later.y - at.y) < 1, `${tag}: once the finished answer appears, it stays put`);
}

async function longNotePage(p) {
  const tag = '80-note turn';
  const f = await wall({ phase: 'seed', id: 'ses_live_80_notes', steps: 80, notes: 80, batch: 4, compaction: false });
  await open(p, f.id);
  const control = '.pane.focused .earlier-notes';
  check(await until(p, `document.querySelector('${control}')?.textContent.trim() === '76 earlier notes' && !!document.querySelector('.pane.focused ${LINE}')`), `${tag}: the fold line and disclosure are on the page`);
  check((await count(p, '.live-note')) === 4, `${tag}: only four notes use the page by default`);
  await p.eval(`document.querySelector('${control}').click()`);
  check(await until(p, `document.querySelectorAll('.pane.focused .live-note').length === 80 && document.querySelector('${control}')?.getAttribute('aria-expanded') === 'true'`), `${tag}: opening the disclosure shows all 80 notes on the same page`);
  await p.eval(`document.querySelector('${control}').click()`);
  check(await until(p, `document.querySelectorAll('.pane.focused .live-note').length === 4 && !!document.querySelector('${control}')`), `${tag}: closing the disclosure restores the four-note view`);
  const caret = `getComputedStyle(document.querySelector('.pane.focused .current-note').previousElementSibling.querySelector('.md > p:last-child'), '::after').content !== 'none'`;
  await p.eval(`__mod('lib/store.ts').then(m => {
    for (const id of Object.keys(m.state.sessions['${f.id}'].running)) m.setState('sessions', '${f.id}', 'running', id, undefined);
    m.applyEvent({ type: 'stream_started', session_id: '${f.id}', model: 'mock/m', after_seq: m.state.sessions['${f.id}'].info.last_seq });
    m.applyEvent({ type: 'stream_delta', session_id: '${f.id}', delta: { part: 'text', index: 0, text: ' ' } });
  })`);
  await frames(p);
  await frames(p);
  check(await p.eval(caret), `${tag}: spaces alone do not take the current note's caret`);
  await p.eval(`__mod('lib/store.ts').then(m => m.applyEvent({ type: 'stream_delta', session_id: '${f.id}', delta: { part: 'text', index: 0, text: 'Checking the totals.' } }))`);
  check(await until(p, `document.querySelector('.pane.focused .md.streaming') && !(${caret})`), `${tag}: the caret moves to the streaming reply`);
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

      // ── collapsed by default ──
      await open(p, f.id);
      check(await until(p, `document.querySelector('.pane.focused ${LINE}')`), `${tag}: the running turn shows one live line`);
      await sleep(400);
      const sum = await text(p, ".turn-fold.live .turn-fold-sum");
      check(/^Working for (\d+m )?\d+s · 1[34] steps$/.test(sum), `${tag}: …saying how long and how many steps (${sum})`);
      check(await p.eval(`getComputedStyle(document.querySelector('.pane.focused .turn-fold-count')).display !== 'none'`), `${tag}: the count stays visible`);
      check((await p.eval(`document.querySelector('.pane.focused ${LINE}').getAttribute('aria-expanded')`)) === "false", `${tag}: …folded`);
      check((await count(p, WORK)) === 0, `${tag}: …and none of the work is drawn (${await count(p, WORK)})`);
      check((await text(p, ".msg-assistant"))?.startsWith("I'll check every chapter"), `${tag}: what the agent said stays in view`);
      const user = await rect(p, ".item-user");
      const line = await rect(p, ".turn-fold.live");
      const said = await rect(p, ".msg-assistant");
      check(user && line && said && line.y > user.b && line.b < said.y, `${tag}: the line sits between the message and what the agent said`, { user, line, said });
      check(line.h <= 31, `${tag}: …Working stays on one line (${Math.round(line.h)} px)`);
      if (mobile) {
        const hit = await p.eval(`(() => { const e = document.querySelector('.pane.focused ${LINE}'); const a = getComputedStyle(e, '::after'); return a.content !== 'none' ? e.getBoundingClientRect().height + parseFloat(a.top) * -2 : 0; })()`);
        check(hit >= 44, `${tag}: …with a full-size target for a finger (${Math.round(hit)} px)`);
      }
      check((await count(p, ".activity")) === 0, `${tag}: the status line above the composer doesn't repeat it`);

      // ── updates in place ──
      await p.eval(`(() => {
        const t = document.querySelector('.pane.focused .transcript-inner');
        t.querySelector('.item-fold').__probe = 1;
        t.querySelector('.msg-assistant').__probe = 1;
        window.__rows = 0;
        window.__rowObs = new MutationObserver((l) => { for (const r of l) for (const n of r.addedNodes) if (n.nodeType === 1 && n.classList.contains('item')) window.__rows++; });
        window.__rowObs.observe(t, { childList: true });
      })()`);
      for (let i = 0; i < 3; i++) {
        await wall({ phase: "step" });
        await sleep(350);
      }
      await frames(p);
      const after = await p.eval(`(() => { window.__rowObs.disconnect(); const t = document.querySelector('.pane.focused .transcript-inner'); return { line: t.querySelector('.item-fold')?.__probe === 1, said: t.querySelector('.msg-assistant')?.__probe === 1, rows: window.__rows }; })()`);
      const sum2 = await text(p, ".turn-fold.live .turn-fold-sum");
      check(after.line && after.said && after.rows === 0, `${tag}: three more steps update the line in place (no new rows, same line, same words below)`, after);
      check(sum2 !== sum && /1[67] steps$/.test(sum2), `${tag}: …its count follows (${sum2})`);
      check(/^(Reading|Finding|Searching|Running|Editing|Preparing) /.test((await text(p, ".turn-fold-now")) ?? ""), `${tag}: …and it says what is happening now (${await text(p, ".turn-fold-now")})`);
      await railEnd(p, `${tag} after three steps`, true);
      check((await count(p, ".turn-fold-head .sq")) <= 6, `${tag}: the squares stay capped`);
      check((await count(p, WORK)) === 0, `${tag}: …still nothing of the work drawn`);
      await wall({ phase: "prepare" });
      check(await until(p, `document.querySelector('.pane.focused .turn-fold-now')?.textContent === 'Preparing a command'`, 3000), `${tag}: a call being written shows at the end of the rail (${await text(p, ".turn-fold-now")})`);
      await sleep(300);
      check((await count(p, WORK)) === 0, `${tag}: …without opening the tool card`);

      // ── a tap opens it where it is, and it stays open for this turn until closed ──
      const tapped = await rect(p, LINE);
      await p.click(`.pane.focused ${LINE}`);
      await frames(p);
      await sleep(300);
      check((await p.eval(`document.querySelector('.pane.focused ${LINE}').getAttribute('aria-expanded')`)) === "true", `${tag}: a tap opens the line`);
      const opened0 = await rect(p, LINE);
      check(Math.abs(opened0.y - tapped.y) < 2, `${tag}: …where it is (${Math.round(opened0.y - tapped.y)} px)`);
      const opened = await count(p, ".tool");
      check(opened >= 10 && (await count(p, ".thinking")) >= 2, `${tag}: …into every step and thought so far (${opened} steps)`);
      check((await count(p, ".tool .sq-preparing, .tool .tess")) >= 1, `${tag}: …the call being written included`);
      await railEnd(p, `${tag} work opened`, false);
      await wall({ phase: "step" });
      await sleep(500);
      check((await p.eval(`document.querySelector('.pane.focused ${LINE}')?.getAttribute('aria-expanded')`)) === "true" && (await count(p, ".tool")) > opened, `${tag}: …it stays open as the work goes on`);
      await p.eval(`(() => { const e = document.querySelector('.pane.focused ${LINE}'); e.scrollIntoView({ block: 'center' }); e.click(); })()`);
      await frames(p);
      check((await count(p, WORK)) === 0, `${tag}: a second tap folds it again`);

      // ── what needs the user, what it shares and draws stay outside ──
      await wall({ phase: "extras" });
      check(await until(p, `document.querySelector('.pane.focused .approval')`), `${tag}: an approval waits outside the line`);
      check(await until(p, `document.querySelector('.pane.focused .ivis, .pane.focused .board-card')`), `${tag}: …a drawing shows in the chat`);
      check((await count(p, ".shared-file")) >= 1, `${tag}: …and the shared file`);
      check((await count(p, WORK)) === 0, `${tag}: …while the steps stay folded`);
      const order = await p.eval(`(() => { const rows = [...document.querySelectorAll('.pane.focused .transcript-inner > .item')]; const i = (sel) => rows.findIndex((r) => r.matches(sel) || r.querySelector(sel)); return [i('.turn-fold.live'), i('.ivis, .board-card'), i('.shared-file')]; })()`);
      check(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], `${tag}: …below the line, in order`, order);

      // ── the turn ends: the same line, now "Worked for", nothing moves ──
      await p.eval(`document.querySelector('.pane.focused .item-fold').__probe = 2`);
      // Where the line is under the message, measured in one go (the view may move as the turn ends).
      const under = () => p.eval(`(() => { const f = document.querySelector('.pane.focused .item-fold').getBoundingClientRect(); const u = document.querySelector('.pane.focused .item-user').getBoundingClientRect(); return { gap: f.top - u.bottom, h: f.height }; })()`);
      await sleep(300);
      const before = await under();
      await wall({ phase: "finish" });
      check(await until(p, `!document.querySelector('.pane.focused .turn-fold.live') && document.querySelector('.pane.focused .item-foot')`, 5000), `${tag}: the turn ends`);
      await frames(p);
      await sleep(300);
      const done = await under();
      check((await p.eval(`document.querySelector('.pane.focused .item-fold')?.__probe`)) === 2, `${tag}: …the line is the same one`);
      check(/^Worked for (\d+m )?\d+s · \d+ steps/.test((await text(p, ".turn-fold-head")) ?? ""), `${tag}: …now saying it worked (${await text(p, ".turn-fold-head")})`);
      check(Math.abs(done.gap - before.gap) < 1 && Math.abs(done.h - before.h) < 1, `${tag}: …in the same place, with no activity row left once finished`, { before, done });
      check((await text(p, ".msg-assistant:not(.narr)"))?.startsWith("Two exercises are really missing"), `${tag}: …the answer right below what it drew and shared`);
      check((await count(p, WORK)) === 0 && (await count(p, ".turn-fold-now")) === 0, `${tag}: …and the work stays folded`);
      if (first) await p.shot(`${process.env.E2E_OUT ?? "/tmp"}/shots/live-done-${tag}.png`);

      if (first) {
        // ── a reader scrolled up keeps their place while the line updates ──
        const g = await wall({ phase: "seed", steps: 12, id: "ses_live_long", history: 8 });
        await open(p, g.id);
        await until(p, `document.querySelector('.pane.focused ${LINE}')`);
        await sleep(600);
        const ws = await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); return { gap: t.scrollHeight - t.clientHeight - t.scrollTop }; })()`);
        check(ws.gap <= 2, `${tag}: following, the view is at the end (${ws.gap})`);
        await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true })); t.scrollTop -= 400; })()`);
        await sleep(400);
        const top = () => p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); const tr = t.getBoundingClientRect(); const row = [...t.querySelectorAll('.transcript-inner > .item')].find((r) => r.getBoundingClientRect().bottom > tr.top + 1); row.__top = row.__top ?? 1; return { y: row.getBoundingClientRect().y, mark: row.__top }; })()`);
        const t0 = await top();
        for (let i = 0; i < 3; i++) {
          await wall({ phase: "step" });
          await sleep(300);
        }
        await wall({ phase: "say", text: "Weeks 1 to 9 are checked. Now the last two weeks." });
        await sleep(500);
        const t1 = await top();
        check(Math.abs(t1.y - t0.y) < 2, `${tag}: a reader scrolled up stays where they were while the line updates (${Math.round(t1.y - t0.y)} px)`);
        check(await until(p, `document.querySelector('.pane.focused .activity-jump')`, 2000), `${tag}: …and "Jump to live" is offered`);
        await p.click(".pane.focused .activity-jump");
        await sleep(500);
        const gap = await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); return t.scrollHeight - t.clientHeight - t.scrollTop; })()`);
        check(gap <= 2, `${tag}: …which goes back to the end (${gap})`);
        const lastSaid = await p.eval(`[...document.querySelectorAll('.pane.focused .transcript-inner > .item .msg-assistant')].at(-1)?.textContent ?? ''`);
        check(lastSaid.includes("Now the last two weeks"), `${tag}: the newest words show (${lastSaid.slice(0, 60)})`);
        const saidOrder = await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript').textContent; return [t.indexOf("I'll check every chapter"), t.indexOf("Now the last two weeks")]; })()`);
        check(saidOrder[0] >= 0 && saidOrder[0] < saidOrder[1], `${tag}: …below what it said before, which stays while it works`, saidOrder);

        // A long message pushes the line out of view: the status line above the composer says what it does.
        await wall({ phase: "say", text: Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long update about the weeks checked so far.`).join("\n\n") });
        await until(p, `document.querySelector('.pane.focused .activity')`, 3000);
        await sleep(800);
        const status = await p.eval(`document.querySelector('.pane.focused .activity')?.textContent ?? null`);
        check(/^(Running|Reading|Finding|Searching|Editing|Using)/.test(status ?? ""), `${tag}: with the line out of view, the status line says what the agent does (${status})`);
        // What it said stays until the turn ends, so the line comes back into view in a taller pane (a Fold opened).
        await wall({ phase: "say", text: "Short again." });
        await sleep(300);
        const need = await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'), l = document.querySelector('.pane.focused .turn-fold.live').getBoundingClientRect(); return Math.ceil(t.scrollHeight - (l.top - t.getBoundingClientRect().top + t.scrollTop) + innerHeight - t.clientHeight + 120); })()`);
        await p.viewport(w, Math.max(h, need), mobile, dpr);
        check(await until(p, `!document.querySelector('.pane.focused .activity')`, 3000), `${tag}: …and stops once the line is back in view (${need} px pane)`);
        await p.viewport(w, h, mobile, dpr);

        await timeline(p, tag);
        await longNotePage(p);

        // ── a turn of 300 steps: only the newest page is loaded, and still one line, no hidden rows ──
        const big = await wall({ phase: "seed", steps: 300, id: "ses_live_big" });
        await open(p, big.id);
        check(await until(p, `document.querySelector('.pane.focused ${LINE}')`, 8000), `${tag}: a 300-step turn shows its live line`);
        await sleep(500);
        const bigSum = await text(p, ".turn-fold.live .turn-fold-sum");
        const drawn = await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript-inner'); return { rows: t.querySelectorAll(':scope > .item').length, all: t.querySelectorAll('*').length }; })()`);
        check(/^Working · \d+\+ steps$/.test(bigSum ?? ""), `${tag}: …counting what is loaded (${bigSum})`);
        check((await count(p, WORK)) === 0 && drawn.rows <= 4 && drawn.all < 120, `${tag}: …with nothing of the work in the page (${drawn.rows} rows, ${drawn.all} elements)`);

        // ── the same in a Claude Code chat, a bot's chat and a helper's transcript ──
        for (const [kind, opts] of [["Claude Code", { claude: true }], ["bot", { bot: true }], ["helper", { helper: true }]]) {
          await mock("/__mock/reset");
          const k = await wall({ phase: "seed", steps: 9, notes: 2, ...opts, id: `ses_live_${kind.replace(/\W/g, "").toLowerCase()}` });
          await open(p, k.id);
          check(await until(p, `document.querySelector('.pane.focused ${LINE}')`), `${tag}: ${kind}: the running turn shows its live line`);
          await sleep(400);
          check((await count(p, WORK)) === 0 && /^Working/.test((await text(p, ".turn-fold.live .turn-fold-sum")) ?? ""), `${tag}: ${kind}: …with its work folded (${await text(p, ".turn-fold.live .turn-fold-sum")})`);
          check((await count(p, ".live-note")) === 2 && (await count(p, ".current-note")) === 1, `${tag}: ${kind}: the same timeline, with one current note`);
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
