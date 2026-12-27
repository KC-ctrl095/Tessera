// The goal lives inside the conversation: its line says the state in plain words, opening it lays
// out every step and the checks with their evidence, and nothing the reader is looking at moves.
// (The strip above the composer and its card are gone on purpose.)
import { check, device, finish, mock, run, signIn } from './cdp.mjs';
import { condition, evidence, goal, head, scenes, seedGoal } from './goal-scenes.mjs';

const sel = (s) => JSON.stringify(`.pane.focused ${s}`);
const el = (s) => `document.querySelector(${sel(s)})`;
const text = (p, s) => p.eval(`${el(s)}?.textContent.trim() ?? ''`);
const count = (p, s) => p.eval(`document.querySelectorAll(${sel(s)}).length`);
const line = '.item-fold .turn-fold-head:not([hidden])';
const H = `document.querySelector('${head}')`;
const expanded = (p) => p.eval(`${H}?.getAttribute('aria-expanded')`);
const focusHead = (p) => p.eval(`${H}.focus({ preventScroll: true })`);
const onHead = (p) => p.eval(`document.activeElement === ${H}`);
const enter = (p) => p.key('Enter', 'Enter', 0, 13);
const top = (p) => p.eval(`${H}.getBoundingClientRect().top`);
const stops = (p) => p.eval(`[...document.querySelectorAll(${sel('.plan-stop')})].map(e => ({ state: e.dataset.state, name: e.querySelector('.step-name')?.textContent, mark: e.querySelector('.plan-mark')?.getAttribute('aria-label'), active: e.classList.contains('active') }))`);
// The goal's details are one tap deeper: a line with each check's mark opens to them.
const openDetails = async (p) => {
  await p.eval(`document.querySelectorAll(${sel('.goal-summary[aria-expanded="false"]')}).forEach(b => b.click())`);
  await p.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
};
const checks = async (p) => (await openDetails(p), p.eval(`[...document.querySelectorAll(${sel('.goal-details .plan-check')})].map(e => ({ mark: e.querySelector('.plan-mark')?.getAttribute('aria-label'), evidence: e.querySelector('p')?.textContent ?? '' }))`));
const firstStep = 'Compare the labels with the inventory';
const toggle = async (p, want) => {
  await focusHead(p);
  await enter(p);
  await p.waitFor(`${H}.getAttribute('aria-expanded') === '${want}'`);
  await p.eval('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
};

run(async () => {
  await mock('/__mock/reset');
  const p = await device();
  await p.viewport(344, 882, true, 2.625);
  await signIn(p, 'Goal checks');
  //  name       words on the closed line                      mark                      steps  check mark              evidence
  for (const [name, words, mark, all, crit, proof] of [
    ['working', `${goal} · step 4 of 8`, null, 8, 'Not checked yet', ''],
    ['blocked', `Stopped at “${firstStep}”`, 'Stopped', 8, 'Not checked yet', ''],
    ['checking', '1 check not checked yet', 'Not checked yet', 8, 'Not checked yet', ''],
    ['unmet', '1 check failed', 'Failed', 8, 'Failed', 'The proof for the smallest stand is two lines too long.'],
    ['done', '7 done · 1 skipped', 'Done', 8, 'Passed', evidence],
    ['plan', 'Paused at “Check the names and dates”', 'Paused', 3, null, ''],
    ['twelve', `${goal} · step 4 of 12`, null, 12, 'Not checked yet', ''],
    ['mixed', '1 check could not be checked', 'Could not be checked', 8, 'Could not be checked', 'The floor plan has not arrived.'],
    ['set', goal, null, 0, null, ''],
  ]) {
    await seedGoal(p, name);
    const live = name === 'working' || name === 'twelve';
    // At work the plan names the goal and its bar says at which step it is. The turn's own line under it doesn't say it again.
    const said = live ? `${await text(p, `${line} .plan-goal`)} · ${await p.eval(`document.querySelector(${sel(`${line} .plan-bar`)})?.getAttribute('aria-label')`)}` : await text(p, `${line} .turn-fold-sum`);
    if (live) check(!await count(p, '.turn-step'), `${name}: how far it is stands there once`);
    check(said === words, `${name}: the closed line explains the state in plain words (${said})`);
    check(await p.eval(`${H}.querySelector(':scope > .work-mark > .plan-mark')?.getAttribute('aria-label') ?? null`) === mark, `${name}: the goal's mark has a name that matches its words`);
    check(!await count(p, '.goal-details') && await expanded(p) === 'false', `${name}: closed, no checks or ledger details on the first screen`);
    const closed = await stops(p);
    if (live) {
      // Closed, the plan says its goal, how far along it is and the step at hand: no list, no step that has not begun.
      const now = await p.eval(`({ words: ${H}.innerText.split('\\n').map(t => t.trim()).filter(Boolean), steps: [...${H}.querySelectorAll('.plan-step')].map(e => e.dataset.state + ' ' + e.querySelector('.plan-mark').getAttribute('aria-label')), bar: [...${H}.querySelectorAll('.plan-bar i')].map(e => e.dataset.state) })`);
      check(!closed.length && now.steps.join() === 'in_progress In progress' && now.bar.join() === scenes[name].plan.join(), `${name}: the current step is shown once, under the goal`, now);
      check(now.words.join('|') === `${goal}|${firstStep}`, `${name}: no upcoming steps before they start`, now.words);
    } else check(!closed.length, `${name}: a finished turn's plan stays folded in its line`, closed);
    // Keyboard: the line is the one control; it opens in place and keeps focus.
    const before = await top(p);
    await toggle(p, 'true');
    check(await onHead(p) && Math.abs(await top(p) - before) < 1, `${name}: Enter opens the plan where the line is and keeps focus`);
    if (live) check(await p.eval(`document.querySelector(${sel('.work-head')}).getAttribute('aria-expanded')`) === 'false' && !await count(p, '.work-history'), `${name}: opening the plan leaves the work folded`);
    const open = await stops(p);
    const names = open.map(s => s.name);
    check(open.length === all && new Set(names).size === all && open.every(s => s.mark), `${name}: all ${all} steps are reachable once, each mark named`, open);
    check(open.filter(s => s.state === 'done').length === (name === 'working' || name === 'twelve' || name === 'blocked' ? 3 : name === 'plan' ? 1 : name === 'done' || name === 'mixed' ? 7 : all), `${name}: only completed steps count as done`);
    if (name === 'blocked') check(open.find(s => s.name === firstStep)?.mark === 'Stopped', 'blocked: the step it stopped at is marked as stopped, without an invented reason');
    if (name === 'done' || name === 'mixed') check(open.find(s => s.name === 'Make an optional large-print sample')?.mark === 'Skipped', `${name}: the skipped step is marked`);
    // One quiet line under the steps names what is behind it. With nothing more to read there is no line, only the way to clear a goal.
    const behind = await p.eval(`({ lines: [...document.querySelectorAll(${sel('.goal-summary')})].map(e => e.getAttribute('aria-expanded') + ' ' + e.textContent.trim()), rest: ${el('.goal-details')}?.innerText.trim() })`);
    check(behind.lines.join() === (crit ? 'false Checks' : '') && behind.rest === (crit ? 'Checks' : name === 'set' ? 'End this goal' : ''), `${name}: ${crit ? 'the checks wait behind one quiet line that names them' : 'with nothing more behind the plan no line opens to nothing'}`, behind);
    const c = await checks(p);
    check(crit ? c.length === 1 && c[0].mark === crit && c[0].evidence === proof : !c.length, `${name}: the check has a named mark and its evidence in full`, c);
    await openDetails(p);
    const details = await text(p, '.goal-details');
    if (name === 'done') check(['Done when', 'Notes', 'Decisions', 'Limits', 'Files and results', 'End this goal'].every(s => details.includes(s)), 'done: all ledger details and End this goal are one step deeper', details);
    if (name === 'set') check(await p.eval(`document.querySelector(${sel('.item-fold')}).innerText.split(${JSON.stringify(goal)}).length`) === 2, 'set: a goal without steps is named once');
    if (name === 'twelve') check(await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); return t.scrollWidth <= t.clientWidth + 1 && document.documentElement.scrollWidth === innerWidth; })()`), 'cover: twelve steps fit without sideways scrolling');
    await toggle(p, 'false');
    check(await onHead(p) && Math.abs(await top(p) - before) < 1 && !await count(p, '.goal-details'), `${name}: a second Enter closes it in place and keeps focus`);
  }

  // A finger gets a full-size target on the line.
  await seedGoal(p, 'done', { id: 'ses_goal_target' });
  const hit = await p.eval(`(() => { const e = ${H}; const a = getComputedStyle(e, '::after'); return a.content !== 'none' ? e.getBoundingClientRect().height + parseFloat(a.top) * -2 : e.getBoundingClientRect().height; })()`);
  check(hit >= 44, `the line has a 44 px tap target (${Math.round(hit)} px)`);

  // Work goes on while the plan is open: it stays open, counts on, and focus stays put.
  await seedGoal(p, 'working', { id: 'ses_goal_live' });
  await toggle(p, 'true');
  await seedGoal(p, 'checking', { id: 'ses_goal_live', replace: true, running: true });
  await p.waitFor(`document.querySelectorAll(${sel('.plan-bar i[data-state="done"]')}).length === 8`);
  check(await expanded(p) === 'true' && await onHead(p) && (await stops(p)).every(s => s.state === 'done'), 'a live update keeps the plan open, ticks every step and leaves focus where it was');
  await toggle(p, 'false');

  // Evidence is literal text that wraps.
  const long = 'ExhibitInventory'.repeat(24);
  const literal = '<label>North room</label>';
  await seedGoal(p, 'done', { id: 'ses_goal_mixed_detail', task: { done_criteria: [condition, 'Room labels agree with the floor plan.'], criteria: [{ status: 'met', evidence: `${literal}\n${long}` }, { status: 'unverifiable', evidence: 'The floor plan has not arrived.' }] } });
  check(await text(p, `${line} .turn-fold-sum`) === '1 check could not be checked · 1 check passed', 'only checked evidence counts as a pass');
  await toggle(p, 'true');
  const [met] = await checks(p);
  check(met?.evidence === `${literal}\n${long}` && !await count(p, '.goal-details label'), 'evidence is literal text, not markup');
  check(await p.eval(`(() => { const e = ${el('.goal-details .plan-check p')}, t = document.querySelector('.pane.focused .transcript'); return e.scrollWidth <= e.clientWidth + 1 && t.scrollWidth <= t.clientWidth + 1; })()`), 'long evidence wraps without sideways scrolling');
  await toggle(p, 'false');

  // A long goal and a long step go by their short names. All of their words are one tap away, and only there.
  const rest = 'Walk through both rooms with the printed list, tick off every object and write down what is missing.';
  const whole = `${goal}. The opening is on Friday, so the print desk needs the final set by Thursday noon.`;
  await seedGoal(p, 'working', { id: 'ses_goal_words', task: { goal: whole, plan: [{ status: 'done', text: 'Collect the draft labels' }, { status: 'in_progress', text: `${firstStep}. ${rest}` }, { status: 'pending', text: 'Pack the labels by room' }] } });
  check(await text(p, `${line} .plan-goal`) === goal && await text(p, `${line} .plan-now .step-name`) === firstStep, 'a long goal and a long step are shown by their short names');
  await toggle(p, 'true');
  const worded = () => p.eval(`[...document.querySelectorAll(${sel('.plan-stop')})].map(e => { const row = e.querySelector('.plan-step'); return { name: row.querySelector('.step-name').textContent, opens: row.matches('button') ? row.getAttribute('aria-expanded') : null, words: e.querySelector('.step-text')?.textContent ?? '' }; })`);
  const quiet = await worded();
  check(quiet.map(r => r.opens).join() === ',false,' && quiet[1].name === firstStep && quiet.every(r => !r.words), 'only the step whose name leaves something out can be opened', quiet);
  await p.eval(`document.querySelector(${sel('button.plan-step')}).click()`);
  const told = await worded();
  check(told[1].opens === 'true' && told[1].words === `${firstStep}. ${rest}` && !told[0].words && !told[2].words, 'one tap on it shows all of its words', told);
  await p.eval(`document.querySelector(${sel('button.plan-step')}).click()`);
  check((await worded()).every(r => !r.words), '…and the next one takes them away');
  await openDetails(p);
  check(await text(p, '.goal-details .goal-text') === whole, 'the whole goal is behind its line');
  await toggle(p, 'false');

  // The line says what it opens to, whatever the agent wrote down.
  for (const [label, task, inside] of [
    ['Checks', { goal: '' }, condition],
    ['Whole goal', { goal: whole, done_criteria: [], criteria: [] }, whole],
    ['Notes', { goal: '', done_criteria: [], criteria: [], notes: ['The print desk has a spare copy.'] }, 'The print desk has a spare copy.'],
  ]) {
    await seedGoal(p, 'working', { id: `ses_goal_${label.toLowerCase().replace(' ', '_')}`, task });
    await toggle(p, 'true');
    const shut = await text(p, '.goal-details');
    await openDetails(p);
    check(shut === label && (await text(p, '.goal-details')).includes(inside), `a line that says “${label}” opens to them`, { shut, open: await text(p, '.goal-details') });
    await toggle(p, 'false');
  }

  // A goal without steps: its finished turn has the line of every other turn, and the goal's name once, inside.
  const wall = (phase, opts) => mock('/__mock/live-wall', { phase, ...opts });
  await wall('seed', { id: 'ses_goal_only', title: 'Exhibit labels', ask: 'Prepare the labels for the exhibit.', task: { goal, plan: [], updated_at: Date.now() }, turn: [{ calls: [['read', { path: 'labels.csv' }]] }, { calls: [['read', { path: 'inventory.csv' }]] }] });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('ses_goal_only', { pane: m.workspace.focused() }))`);
  await p.waitFor(`${el('.plan-heading .plan-goal')}?.textContent === ${JSON.stringify(goal)}`);
  await wall('answer', { text: 'All labels match the inventory. The two spare copies are packed with the first set, and the print desk has the proof for the last six labels.' });
  await wall('finish');
  await p.waitFor(`!${el('.turn-fold.live')} && !!${el('.turn-fold-sum')} && !${el('.plan-heading')}`);
  const only = await p.eval(`({ line: ${H}.innerText.trim(), mark: !!${H}.querySelector('.plan-mark') })`);
  check(/^Worked for (\d+m )?\d+s · 2 actions$/.test(only.line) && !only.mark, 'a goal without steps leaves the finished line as it is for every turn', only);
  await toggle(p, 'true');
  const named = await p.eval(`({ names: document.querySelector(${sel('.item-fold')}).innerText.split(${JSON.stringify(goal)}).length - 1, rows: document.querySelectorAll(${sel('.work-step')}).length })`);
  check(named.names === 1 && named.rows === 2, '…and names the goal once, above what was done for it', named);
  await toggle(p, 'false');

  // Reduced motion: opening and closing draw no animation.
  await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await focusHead(p);
  await enter(p);
  check(await p.eval(`${H}.getAttribute('aria-expanded') === 'true' && document.querySelector(${sel('.item-fold')}).getAnimations({ subtree: true }).length === 0`), 'reduced motion: the plan opens without animation');
  await enter(p);
  check(await p.eval(`${H}.getAttribute('aria-expanded') === 'false' && document.querySelector(${sel('.item-fold')}).getAnimations({ subtree: true }).length === 0`), 'reduced motion: and closes without animation');
  await p.send('Emulation.setEmulatedMedia', { features: [] });

  // Clearing the goal from inside the plan.
  await seedGoal(p, 'set');
  await toggle(p, 'true');
  await openDetails(p);
  await p.eval(`[...document.querySelectorAll(${sel('.goal-actions button')})].find(b => b.textContent === 'End this goal').click()`);
  await p.waitFor(`!document.querySelector('${head}')`);
  check(await p.eval(`document.activeElement === ${el('.composer textarea')}`), 'clearing the goal returns focus to the composer');
  check(!p.errors.length, 'no browser errors', p.errors);
  await p.close();
  finish();
});
