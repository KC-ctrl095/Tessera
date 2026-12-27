// The opened turn while things go on around it: older history arrives, a step's tall output is opened, the
// keyboard goes through it, a goal is long, a step's outcome is not known. What is read stays where it is.
import path from 'node:path';
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused';
const view = `${pane} .transcript`;
const SIZE = { desktop: [1440, 900, false, 1], phone: [412, 915, true, 2.625], cover: [344, 882, true, 2.625], fold: [793, 880, true, 2.625] };
const wall = (body) => mock('/__mock/live-wall', body);
const open = (p, id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
const files = (n, name = 'Read') => [name, { file_path: `docs/page-${n}.md` }, undefined, { duration_ms: 1200 }];
const para = (n) => `Part ${n}. The pages up to here agree with the handbook, apart from the two that were moved last spring. The next part looks at the tables, which were typed in by hand and are the likeliest place for a slip.`;

/** Press what `sel` finds, like a person: scrolled to where it is, then a finger or the mouse. Tells where that was. */
async function press(p, touch, sel, nth = 0) {
  const find = `[...document.querySelectorAll(${JSON.stringify(`${pane} ${sel}`)})].at(${nth})`;
  const out = `(() => { const v = document.querySelector('${view}').getBoundingClientRect(), r = ${find}.getBoundingClientRect(); return r.top < v.top ? -1 : r.bottom > v.bottom ? 1 : 0; })()`;
  const way = await p.eval(out);
  if (way) {
    // A chat that is followed goes back to its end, so the wheel comes first.
    const v = await p.eval(`(() => { const r = document.querySelector('${view}').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: v[0], y: v[1], deltaX: 0, deltaY: way * 60 });
    await sleep(200);
    await p.eval(`${find}.scrollIntoView({ block: 'center' })`);
    await sleep(300);
  }
  const at = await p.eval(`(() => { const r = ${find}.getBoundingClientRect(); return [r.left + Math.min(40, r.width / 2), r.top + r.height / 2]; })()`);
  await (touch ? p.tap(...at) : p.mouse(...at));
  await sleep(500);
  return at;
}
/** What the rows of the opened turn say, from top to bottom: a page's number, "Part n", or a line's own words.
 *  (What came from an older page stands in a box of its own.) */
const rows = (p) => p.eval(`[...document.querySelectorAll('${pane} :is(.transcript-inner, .item-page) > .item:not(.item-fold)')].slice(1).map(e => /page-(\\d+)\\.md/.exec(e.textContent)?.[1] ?? /^(Part \\d+)\\./.exec(e.textContent.trim())?.[1] ?? (e.matches('.work-earlier') ? e.textContent : '')).filter(Boolean)`);

async function scene(name, size, fn) {
  const [w, h, touch, dpr] = SIZE[size];
  await mock('/__mock/reset');
  const p = await device();
  try {
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `${name} ${size}`);
    await p.theme(touch ? 'dark' : 'light');
    await fn(p, touch, `${size}: `, [w, h]);
    check(!p.errors.length, `${size}: ${name}: no page errors`, p.errors.slice(0, 2));
  } finally {
    await p.close();
  }
}

run(async () => {
  // Its beginning is on an older page of the history, which arrives while the opened turn is read.
  for (const size of ['desktop', 'phone']) await scene('older history', size, async (p, touch, at, [w, h]) => {
    const f = await wall({ phase: 'seed', id: 'ses_open_old', claude: true, title: 'Long', ask: 'Read all of it', elapsed: 190000, turn: Array.from({ length: 84 }, (_, i) => ({ calls: [files(i + 1)] })) });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .work-head')`);
    await sleep(600);
    await press(p, touch, '.turn-fold.live .work-head');
    await press(p, touch, '.work-earlier button');
    const before = await rows(p);
    check(before.length >= 50 && before.length < 84 && !before.some((r) => /earlier/.test(r)), `${at}the turn is open as far as it is loaded`, before.length);
    // The reader goes up to its first row, where the older page comes in by itself.
    await p.eval(`(() => { const t = document.querySelector('${view}'); window.__seen = []; const look = () => { const n = t.querySelectorAll('.work-step').length; if (n !== __seen.at(-1)) __seen.push(n); }; new MutationObserver(look).observe(t, { childList: true, subtree: true }); look(); })()`);
    const loaded = `__mod('lib/store.ts').then(m => m.state.sessions['${f.id}'].hasOlderHistory)`;
    for (let i = 0; i < 40 && await p.eval(loaded); i++) {
      await p.eval(`(() => { const t = document.querySelector('${view}'); window.__read ??= t.querySelectorAll('.work-step')[1]; })()`);
      await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: w / 2, y: h / 2, deltaX: 0, deltaY: -600 });
      await sleep(120);
    }
    await sleep(900);
    const after = await rows(p);
    const seen = await p.eval('window.__seen');
    check(!(await p.eval(loaded)) && after.join() === Array.from({ length: 84 }, (_, i) => i + 1).join(), `${at}once the beginning has arrived the turn is still open, all of it in order`, { n: after.length, first: after.slice(0, 3) });
    check(Math.min(...seen) >= before.length, `${at}and at no moment were the rows gone`, seen);
    check(await p.eval(`window.__read.isConnected && /page-/.test(window.__read.textContent)`), `${at}the row that was read is the same one`);
    // It ends: nothing folds away under the reader either.
    await wall({ phase: 'finish', text: 'All 84 pages are read. Two of them need a new picture.' });
    await p.waitFor(`/^Worked/.test(document.querySelector('${pane} .work-head').textContent)`);
    await sleep(700);
    check((await rows(p)).length === 84, `${at}the end of the turn leaves it open`);
  });

  // The same turn when it ends before the older page arrives: its line is told by where the loaded part starts.
  await scene('ends unloaded', 'phone', async (p, touch, at) => {
    const f = await wall({ phase: 'seed', id: 'ses_open_end', claude: true, title: 'Long', ask: 'Read all of it', elapsed: 190000, turn: Array.from({ length: 84 }, (_, i) => ({ calls: [files(i + 1)] })) });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .work-head')`);
    await sleep(600);
    await press(p, touch, '.turn-fold.live .work-head');
    const n = (await rows(p)).length;
    await wall({ phase: 'finish', text: 'All 84 pages are read. Two of them need a new picture.' });
    await p.waitFor(`/^Worked/.test(document.querySelector('${pane} .work-head').textContent)`);
    await sleep(700);
    check((await rows(p)).length >= n, `${at}a turn that ends while it is read stays open, also without its beginning`, { before: n, after: (await rows(p)).length });
  });

  // Messages and steps in the order they happened, whatever part of a long turn is shown.
  await scene('order', 'phone', async (p, touch, at) => {
    const turn = Array.from({ length: 40 }, (_, i) => ({ ...(i % 5 === 0 ? { say: para(i / 5 + 1) } : {}), calls: [files(i + 1)] }));
    const f = await wall({ phase: 'seed', id: 'ses_open_order', claude: true, title: 'Order', ask: 'Read all of it', elapsed: 190000, turn });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .work-head')`);
    await sleep(600);
    await press(p, touch, '.turn-fold.live .work-head');
    const want = turn.flatMap((t, i) => [...(t.say ? [`Part ${i / 5 + 1}`] : []), String(i + 1)]);
    const some = await rows(p), cut = some.findIndex((r) => /earlier/.test(r)), left = some.slice(cut + 1);
    await p.shot(path.join(SHOTS, 'work-open-order.png'));
    check(cut >= 0 && left.join() === want.slice(-left.length).join(), `${at}an opened long turn shows its last rows, messages between their steps`, some);
    check(Number(/\d+/.exec(some[cut])) === want.length - left.length - cut, `${at}and says how many come before them, messages counted too`, some[cut]);
    await press(p, touch, '.work-earlier button');
    check((await rows(p)).join() === want.join(), `${at}all of it is one tap away, in order`, await rows(p));
  });

  // What a step opened at the end of the running turn holds is read from its beginning: with room under it, and (`foot`)
  // in a list longer than the view, where it stands at the very bottom.
  for (const size of ['desktop', 'phone']) for (const foot of [false, true]) await scene('tall step', size, async (p, touch, at) => {
    const tall = Array.from({ length: 160 }, (_, i) => `line ${i + 1} of the listing`).join('\n');
    const f = await wall({ phase: 'seed', id: 'ses_open_tall', claude: true, title: 'Tall', ask: 'List it', elapsed: 90000, turn: [
      ...Array.from({ length: foot ? 40 : 12 }, (_, i) => ({ calls: [files(i + 1)] })), { calls: [['Bash', { command: 'ls -la archive', description: 'List the archive' }, undefined, { duration_ms: 900 }, tall]] }, { calls: [files(50)] }] });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .work-head')`);
    await sleep(600);
    // The way there from the chat's end: the line above the composer, else the turn's own.
    await press(p, touch, '.turn-fold.live .work-head');
    await p.eval(`__mod('lib/workspace.ts').then(() => { const t = document.querySelector('${view}'); t.scrollTop = 1e7; })`);
    await sleep(300);
    const pressed = await press(p, touch, '.work-step .tool-head[aria-expanded="false"]', -2);
    await sleep(1800);
    const top = await p.eval(`(() => { const v = document.querySelector('${view}').getBoundingClientRect(), way = document.querySelector('${pane} .jump-latest')?.getBoundingClientRect(), s = document.querySelector('${pane} .work-step .tool.open'), h = s?.querySelector('.tool-head').getBoundingClientRect(), free = v.bottom - ${pressed[1]} - h?.height / 2; return { open: /List the archive/.test(s?.textContent), head: Math.round(h?.top - v.top), moved: Math.round(h?.top + h?.height / 2 - ${pressed[1]}), free: Math.round(free), shown: Math.round((way?.top ?? v.bottom) - h?.bottom), covers: Math.round(v.bottom - (way?.top ?? v.bottom)), way: !!way }; })()`);
    await p.shot(path.join(SHOTS, `work-open-tall-${size}${foot ? '-foot' : ''}.png`));
    // What was pressed stays under the finger. Only at the foot of the view it gives way, by what its first lines need
    // above the way back (which a phone has over the place of the line that says what the chat does).
    const needs = 124 + top.covers;
    check(top.open && top.head >= 0 && top.shown >= 116 && (foot ? top.free < needs && top.shown <= 132 : top.free >= needs && Math.abs(top.moved) <= 1), `${at}a step opened at the end of a turn at work is read from its first line, ${foot ? 'at the foot of the view too' : 'right where it was pressed'}`, top);
    check(top.way, `${at}and the way back to the end is there`);
    await wall({ phase: 'step', n: 3 });
    await sleep(700);
    const later = await p.eval(`Math.round(document.querySelector('${pane} .work-step .tool.open .tool-head').getBoundingClientRect().top - document.querySelector('${view}').getBoundingClientRect().top)`);
    check(Math.abs(later - top.head) <= 1, `${at}what the agent does next does not move it`, { before: top.head, after: later });
  });

  // What was opened of a turn's work is open when one comes back from another chat, its steps and thoughts as the turn itself: also the
  // step that runs, and what stands behind "Details". What was closed again stays closed.
  for (const size of ['desktop', 'phone']) await scene('another chat', size, async (p, touch, at) => {
    const bash = (command, description, text) => ['bash', { command, description }, undefined, { exit_code: 0, duration_ms: 900 }, text];
    const f = await wall({ phase: 'seed', id: 'ses_open_away', title: 'Away', ask: 'Build it', elapsed: 90000, output: '[1/45] Compiling part 1\n', turn: [
      { think: 'The old build is in the way.\n\nIt goes first.', calls: [bash('make clean', 'Clean up', 'removed build\n[exit 0 · 0.9s]')] }, { calls: [bash('make list', 'List the parts', '45 parts\n[exit 0 · 0.9s]')] },
      { calls: [bash('make all', 'Build the planner')] }] });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .work-head')`);
    await sleep(600);
    await press(p, touch, '.turn-fold.live .work-head');
    await press(p, touch, '.work-step .thinking-head');
    for (const nth of [0, 1, 2, 1]) await press(p, touch, '.work-step .tool-head', nth);
    await press(p, touch, '.work-step .tool-audit > summary');
    const steps = () => p.eval(`[...document.querySelectorAll('${pane} .work-step :is(.thinking, .tool)')].map((e) => (e.querySelector('.step-words') ?? e.querySelector('.thinking-preview')).textContent + (e.classList.contains('open') ? ', open' : '') + (e.querySelector('.tool-audit')?.open ? ', details' : ''))`);
    const left = await steps();
    check(left.join('|') === 'The old build is in the way., open|Clean up, open, details|List the parts|Build the planner, open', `${at}(a thought, a finished step with its details and the one that runs are open, one is closed again)`, left);
    await open(p, 'ses_7d3a91e5c4b2');
    await p.waitFor(`!document.querySelector('${pane} .turn-fold.live') && document.querySelector('${pane} .transcript [data-seq]')`);
    await wall({ phase: 'print', text: '[2/45] Compiling part 2\n' });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .work-step .tool-head')`);
    await sleep(700);
    const back = await steps();
    check(back.join('|') === left.join('|'), `${at}back from another chat every step is as it was left`, back);
    const live = await p.eval(`[...document.querySelectorAll('${pane} .work-step .tool.open .tool-live')].at(-1)?.textContent`);
    check(/part 1\n\[2\/45\] Compiling part 2/.test(live), `${at}and the one that runs shows what it printed meanwhile`, live);
    await p.shot(path.join(SHOTS, `work-open-away-${size}.png`));
  });

  // The step that runs, opened at the foot of the view before it says anything: its command can be read and, under it, that.
  for (const size of ['cover', 'phone', 'fold', 'desktop']) await scene('quiet step', size, async (p, touch, at) => {
    const f = await wall({ phase: 'seed', id: 'ses_open_quiet', title: 'Quiet', ask: 'Check the page numbers', elapsed: 90000, turn: [
      ...Array.from({ length: 14 }, (_, i) => ({ calls: [files(i + 1)] })), { calls: [['bash', { command: 'python3 pages.py --all --printed', description: 'Check the page numbers' }]] }] });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .turn-fold.live .work-head:not([hidden])')`);
    await sleep(900);
    await press(p, touch, '.turn-fold.live .work-head');
    await sleep(900);
    await press(p, touch, '.work-step .tool-head', -1);
    await sleep(900);
    const quiet = await p.eval(`(() => { const e = document.querySelector('${pane} .work-step .tool.open .tool-note'), way = document.querySelector('${pane} .jump-latest')?.getBoundingClientRect(); return e && { says: e.textContent, clear: Math.round((way?.top ?? document.querySelector('${view}').getBoundingClientRect().bottom) - e.getBoundingClientRect().bottom), way: !!way }; })()`);
    await p.shot(path.join(SHOTS, `work-open-quiet-${size}.png`));
    check(quiet?.says === 'No output yet' && quiet.clear >= 0, `${at}the step that runs, opened at the foot of the view, says whole that there is nothing yet`, quiet);
  });

  // Beside a plan, and with messages of several lines between its steps: what the agent does now is in view all the
  // same, clear of the way back, and the turn's line with it.
  for (const size of ['cover', 'phone', 'desktop']) await scene('beside a plan', size, async (p, touch, at) => {
    const task = (at) => ({ goal: 'Get the repair handbook ready for print', plan: ['Compare the chapters with the parts lists', 'Fix the links that lead nowhere', 'Check the page numbers', 'Write down what changed'].map((text, i) => ({ text, status: i < at ? 'done' : i === at ? 'in_progress' : 'pending' })), updated_at: Date.now() - 1000 });
    const run = (command, description, failed) => ['bash', { command, description }, failed, { duration_ms: 3900 }];
    const turn = [
      { think: 'The chapters are in two folders. The newer one counts.', say: 'I compare every chapter with its parts list first.', calls: [files(1), files(2), files(3)] },
      { say: 'Parts one to nine match. Part ten has a repair without its number, so I add it.', calls: [files(4, 'Edit'), run('python3 check_links.py handbook', 'Check every link', 'part_10: 2 links lead nowhere')] },
      { say: 'Two links were wrong. They lead to the new pages now.', calls: [files(5, 'Edit'), run('python3 check_links.py handbook', 'Check every link again')] },
      { think: 'The printed version has a title page, so its numbers are one higher.', say: 'All links work. Last I check the page numbers against the printed version.', calls: [run('python3 pages.py --all --printed', 'Check the page numbers')] }];
    const seed = (id, done) => wall({ phase: 'seed', id, title: 'Plan', ask: 'Please get the chapters ready for print: every one has to match its parts list, and no link may lead nowhere.', elapsed: 312000, history: 1, turn, task: task(done) });
    const f = await seed('ses_open_plan', 2);
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .plan-heading') && document.querySelector('${pane} .turn-fold.live .work-head:not([hidden])')`);
    await sleep(900);
    await press(p, touch, '.turn-fold.live .work-head');
    await sleep(900);
    const seen = () => p.eval(`(() => { const v = document.querySelector('${view}').getBoundingClientRect(), l = document.querySelector('${pane} .turn-fold.live .work-head').getBoundingClientRect(), all = [...document.querySelectorAll('${pane} .work-history')], way = document.querySelector('${pane} .jump-latest')?.getBoundingClientRect(); return { line: Math.round(l.top - v.top), rows: all.length, last: all.at(-1).textContent.trim().slice(0, 24), clear: Math.round((way?.top ?? v.bottom) - all.at(-1).getBoundingClientRect().bottom), way: !!way }; })()`);
    const first = await seen();
    await p.shot(path.join(SHOTS, `work-open-plan-${size}.png`));
    check(first.line >= 0 && first.rows >= 4 && first.clear >= 0, `${at}opened beside a plan, the turn shows its line and what the agent does now, with nothing over it`, first);
    await wall({ phase: 'step', n: 2 });
    await sleep(900);
    const next = await seen();
    // (With the line at the top of the view there is no more room to make.)
    check(next.line >= 0 && next.last !== first.last && (next.clear >= 0 || next.line <= 16), `${at}and so it stays as the agent goes on, as long as the turn's line can give way`, next);
    // Its end: the sign in front of the line stands on the middle of the words behind it.
    const g = await seed('ses_open_sign', 4);
    await open(p, g.id);
    await wall({ phase: 'finish', text: 'The chapters are ready for print.' });
    const sign = `document.querySelector('${pane} .turn-fold:not(.live) .work-mark .plan-mark[data-state="done"]')`;
    await p.waitFor(sign);
    await sleep(700);
    const off = await p.eval(`(() => { const mid = (r) => r.top + r.height / 2, words = document.createRange(); words.selectNodeContents(document.querySelector('${pane} .turn-fold:not(.live) .turn-fold-sum')); return Math.round((mid(${sign}.firstElementChild.getBoundingClientRect()) - mid(words.getClientRects()[0])) * 10) / 10; })()`);
    check(Math.abs(off) <= 1, `${at}the sign of a finished turn stands on the middle of its words`, off);
  });

  // The keyboard goes on where it was when what it pressed gives way to something else.
  await scene('keyboard', 'desktop', async (p, touch, at) => {
    const f = await wall({ phase: 'seed', id: 'ses_open_keys', claude: true, title: 'Keys', ask: 'Read all of it', elapsed: 190000, turn: Array.from({ length: 28 }, (_, i) => ({ calls: [files(i * 3 + 1), files(i * 3 + 2), files(i * 3 + 3)] })) });
    await wall({ phase: 'finish', text: 'All 84 pages are read.' });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .turn-fold-head:not([hidden])')`);
    await sleep(500);
    const focus = () => p.eval(`(() => { const e = document.activeElement; return { on: e.className, row: e.closest('.item')?.textContent.trim().slice(0, 30), ring: e.matches(':focus-visible') }; })()`);
    await p.key('Tab', 'Tab', 0, 9); // The keyboard is in use from here on.
    await p.eval(`document.querySelector('${pane} .turn-fold-head:not([hidden])').focus()`);
    await p.key('Enter', 'Enter', 0, 13);
    await p.waitFor(`document.querySelector('${pane} .work-step')`);
    await sleep(500);
    const line = await focus();
    check(/work-head/.test(line.on), `${at}the first turn opened with the keyboard keeps it on its line`, line);
    await p.eval(`document.querySelector('${pane} .work-more button').focus()`);
    await p.key('Enter', 'Enter', 0, 13);
    await sleep(500);
    const row = await focus();
    check(/tool-head/.test(row.on) && /page-61/.test(row.row), `${at}“Show 24 more” hands it to the first of them`, row);
  });

  // A plan's name is read in full once the plan is open, however long and without any break in it.
  for (const size of ['cover', 'phone']) await scene('long goal', size, async (p, touch, at) => {
    const goal = 'Make sure that every blueprint of the repair manual has a parts list which was checked by somebody who did not write it and has no open question left in it';
    const f = await wall({ phase: 'seed', id: 'ses_open_goal', claude: true, title: 'Goal', ask: 'Check it', elapsed: 90000, turn: [{ calls: [files(1)] }, { calls: [files(2)] }],
      task: { goal, plan: [{ text: 'Collect the lists', status: 'done' }, { text: 'Read them', status: 'in_progress' }], done_criteria: ['No open question is left'], updated_at: Date.now() - 1000 } });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .plan-heading')`);
    await sleep(500);
    const name = () => p.eval(`(() => { const e = document.querySelector('${pane} .plan-goal'); return { text: e.textContent, whole: e.scrollHeight <= e.clientHeight + 1, lines: Math.round(e.clientHeight / parseFloat(getComputedStyle(e).lineHeight)) }; })()`);
    const closed = await name();
    check(closed.lines === 2 && !closed.whole, `${at}closed, a long goal takes two lines`, closed);
    await press(p, touch, '.plan-heading');
    const opened = await name();
    check(opened.text === goal && opened.whole && opened.lines > 2, `${at}opened, all of it is there`, opened);
    await p.shot(path.join(SHOTS, `work-open-goal-${size}.png`));
  });

  // How a step ended is said when it is not simply done.
  await scene('outcome', 'phone', async (p, touch, at) => {
    const f = await wall({ phase: 'seed', id: 'ses_open_outcome', claude: true, title: 'Outcome', ask: 'Do it', elapsed: 90000, turn: [
      { calls: [files(1), files(2, 'Edit')] }, { calls: [['Edit', { file_path: 'docs/a.md' }, 'No such text', {}]] }, { calls: [['Bash', { command: 'make', description: 'Build it' }, undefined, { interrupted: true }]] },
      { calls: [['Bash', { command: 'make all', description: 'Build all of it' }, undefined, { background: true }], ['Bash', { command: 'make up', description: 'Put it online' }, 'Not executed: the user sent a message.', { stopped: true, not_run: true }], ['Edit', { file_path: 'docs/b.md' }, 'Not executed: the user sent a message.', { stopped: true, not_run: true }]] },
      { calls: [files(3)] }] });
    await open(p, f.id);
    await p.waitFor(`document.querySelector('${pane} .work-head')`);
    await sleep(600);
    await press(p, touch, '.turn-fold.live .work-head');
    const told = await p.eval(`[...document.querySelectorAll('${pane} .work-step .tool-head')].map(e => e.querySelector('.step-words').textContent + '|' + [...e.children].filter(c => c.matches('.step-failed, .step-ended')).map(c => c.textContent).join())`);
    check(told.includes('Couldn’t edit a.md|') && told.includes('Build it|outcome unknown') && told.includes('Edited page-2.md|') && told.includes('Read page-1.md|'), `${at}a step says so when it failed or when its outcome is not known`, told);
    check(told.includes('Build all of it|went on in the background') && told.includes('Put it online|not run') && told.includes('Editing b.md|not run'), `${at}…and when it never began, since the reader wrote while the one before it ran`, told);
    await p.shot(path.join(SHOTS, 'work-open-outcome.png'));
    await wall({ phase: 'finish', text: 'Done.' });
    await p.waitFor(`document.querySelector('${pane} .turn-fold:not(.live) .work-head')`);
    const over = await p.eval(`({ line: document.querySelector('${pane} .work-head').textContent, failed: [...document.querySelectorAll('${pane} .tool[data-status="error"]')].map((e) => e.querySelector('.step-words').textContent) })`);
    check(!/failed/.test(over.line) && over.failed.join() === 'Couldn’t edit a.md', `${at}a step that never began is no failed one`, over);
  });

  // The reader's time at a card is not the agent's: its clock stands still, and the turn's time leaves it out.
  await scene('waiting', 'phone', async (p, touch, at) => {
    const ws = await wsClient('waiting');
    const sid = (await ws.rpc('create_session', { title: 'Waiting' })).result.id;
    await ws.rpc('update_session', { session_id: sid, permission: 'ask' });
    await open(p, sid);
    const line = `document.querySelector('${pane} .turn-fold')`;
    const seconds = (words) => { const [, m, s] = /(?:(\d+)m )?(\d+)s/.exec(words ?? '') ?? []; return s === undefined ? null : (m ?? 0) * 60 + +s; };
    const sent = Date.now();
    await ws.rpc('send', { session_id: sid, content: [{ type: 'text', text: 'delete the build cache please' }] });
    const card = `__mod('lib/store.ts').then(m => m.state.sessions['${sid}']?.approvals[0]?.id)`;
    await p.waitFor(card);
    const asked = Date.now(), id = await p.eval(card);
    await sleep(7000);
    await p.shot(path.join(SHOTS, 'work-open-waiting.png'));
    await ws.rpc('respond_approval', { session_id: sid, request_id: id, decision: 'allow' });
    const waited = Date.now() - asked;
    // Opened, the line counts the whole turn: closed, just the step that runs.
    await press(p, touch, '.turn-fold.live .work-head');
    await p.waitFor(`/^Working|^Worked/.test(${line}?.querySelector('.turn-fold-now')?.textContent) || /action/.test(${line}?.querySelector('.turn-fold-now')?.textContent)`);
    await p.waitFor(`/\\d+s/.test(${line}?.querySelector('.turn-time')?.textContent)`);
    const live = seconds(await p.eval(`${line}.querySelector('.turn-time').textContent`)), work = (Date.now() - sent - waited) / 1000;
    await p.shot(path.join(SHOTS, 'work-open-answered.png'));
    check(Math.abs(live - work) <= 2, `${at}the clock goes on from where it stood when the card opened`, { live, work, waited });
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions['${sid}'].info.status === 'idle')`);
    const all = (Date.now() - sent - waited) / 1000;
    await sleep(600);
    const words = await p.eval(`${line}.querySelector('.turn-fold-head').textContent`);
    check(/^Worked for/.test(words) && seconds(words) <= all + 1, `${at}and the finished turn says how long it worked, not how long it waited`, { words, all, waited });
  });
  finish();
});
