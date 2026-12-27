// Real mock events drive the review scenes and one-shot movements of the running turn's line: what the
// agent does now, the turn's clock and the arrow in one control, the agent's latest words right under it,
// and the same line, in place, once the turn is done.
// REVIEW=1 SHOT_DIR=<folder> PREFIX=after sh tests/e2e/run.sh live-line
// BASE_REVIEW=1 captures the same stills on an older build. STILLS_ONLY=1 skips filmstrips.
import path from 'node:path';
import { check, device, finish, mock, run, signIn, signLooks, sleep } from './cdp.mjs';
import { LETTERS } from './live-head.mjs';

const pane = '.pane.focused';
// A turn has one line, running and finished.
const slot = `${pane} .item-fold .work-head`;
const done = slot;
const now = `${pane} .turn-fold-now`;
const note = `${pane} .item-fold + .work-note:not([hidden])`;
const q = sel => `document.querySelector(${JSON.stringify(sel)})`;
const text = sel => `${q(sel)}?.textContent.trim()`;
const wall = body => mock('/__mock/live-wall', body);
const review = process.env.REVIEW === '1';
const base = process.env.BASE_REVIEW === '1';
const devices = review ? [
  ['phone', 412, 915, true, 2.625, 'dark'], ['phone', 412, 915, true, 2.625, 'light'],
  ['desktop', 1440, 900, false, 1, 'dark'], ['desktop', 1440, 900, false, 1, 'light'],
] : [['cover', 344, 882, true, 2.625, 'dark']];
const out = process.env.SHOT_DIR ?? process.env.E2E_OUT ?? '/tmp';
const prefix = process.env.PREFIX ?? 'after';

async function waitText(p, sel, value) { await p.waitFor(`${text(sel)} === ${JSON.stringify(value)}`); }
/** What the line says it does now, word for word: its clock is not part of it. */
const waitLabel = (p, value) => waitText(p, now, value);
async function seed(p, id, opts = {}) {
  const f = await wall({ phase: 'seed', id: `ses_line_${id}`, notes: 0, ...opts });
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${f.id}', {pane:m.workspace.focused()}))`);
  await p.waitFor(`__mod('lib/store.ts').then(m => !!m.state.sessions['${f.id}']?.loaded)`);
}

async function scene(p, name, tag) {
  if (!review) return;
  await p.eval('document.fonts.ready.then(() => true)');
  await sleep(210);
  await p.shot(path.join(out, `${prefix}-${name}-${tag}.png`));
}

/** Animations in the transcript. (The working mark is none: one clock moves it, `signLooks`.) */
const moving = `[...document.querySelector('${pane} .transcript').getAnimations({subtree:true})]`;
const idleLoops = `${moving}.filter(a => a.effect.getTiming().iterations === Infinity)`;
const mark = `${pane} .item-fold .work-mark .tess`;

async function separateControls(p, touch, tag) {
  await seed(p, 'controls', {steps: 16, notes: 8, activity: 'long'});
  // (A step has its clock once it lasts.)
  await p.waitFor(`${q(`${slot} .turn-time`)} && ${q(now)}?.title.startsWith('Reading WEST_HARBOUR')`);
  const g = await p.eval(`(() => {
    const h = ${q(slot)}, label = h.querySelector('.turn-fold-now'), time = h.querySelector('.turn-time'), arrow = h.querySelector('svg:last-child');
    h.scrollIntoView({block:'nearest'});
    // (The dot between the two belongs to the clock: what counts is where its letters begin.)
    const letters = new Range();
    letters.selectNodeContents(time);
    const r = h.getBoundingClientRect(), l = label.getBoundingClientRect(), t = time.getBoundingClientRect(), a = arrow.getBoundingClientRect();
    const hit = (e, x, y) => document.elementFromPoint(x, y)?.closest('button') === e;
    const px = n => Math.round(n * 100) / 100;
    return { height: r.height, timeGap: px(letters.getBoundingClientRect().left - l.right), arrowGap: px(a.left - t.right), whole: time.scrollWidth <= time.clientWidth + 1 && Math.abs(r.right - a.right) < 1,
      left: [l.left + 12, r.top + r.height / 2], right: [r.right - 4, r.top + r.height / 2],
      hits: hit(h, l.left + 12, r.top + 2) && hit(h, l.left + 12, r.bottom - 2) && hit(h, a.left + a.width / 2, r.top + r.height / 2),
      pressable: Array.from({ length: Math.round(r.height) }, (_, y) => hit(h, l.left + 12, r.top + y + .5)).filter(Boolean).length,
      noOverlays: getComputedStyle(h, '::after').content === 'none' && getComputedStyle(h, '::before').content === 'none',
      noteBelow: ${LETTERS}(${q(note)}) >= r.bottom,
    };
  })()`);
  // One control in its own box. A long file name gives way to the clock, never the other way round.
  check(g.hits && g.noOverlays && g.noteBelow && g.whole && g.timeGap >= 4 && g.arrowGap >= 4 && g.arrowGap <= 8.5 &&
    (touch ? g.height >= 44 : g.height <= 38), `${tag}: the line is one control with its own box, the clock whole after a long name and the chevron beside it${touch ? ', a full finger target' : ''}`, g);
  const open = sel => `${q(sel)}?.getAttribute('aria-expanded') === 'true'`;
  if (touch) await p.tap(...g.left);
  else await p.mouse(...g.right);
  check(await p.eval(open(slot)), `${tag}: the edge of the line still opens the steps`);
  const step = `[...document.querySelectorAll('${pane} .work-step .step-words')].at(-1)`;
  await p.waitFor(`${step}?.textContent === 'Reading WEST_HARBOUR_WAREHOUSE_REPORT.md'`);
  check(await p.eval(`${step}.title === 'Reading handbook/WEST_HARBOUR_WAREHOUSE_REPORT.md'`), `${tag}: the step's own row has the whole filename, also where it is cut, and where the file is`);
}

async function reviewDevice([name, width, height, touch, scale, theme]) {
  const tag = `${name}-${theme}`;
  await mock('/__mock/reset');
  const p = await device();
  await p.viewport(width, height, touch, scale);
  await signIn(p, `Live line ${tag}`);
  await p.theme(theme);
  await p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('accent', 'lapis'))`);

  await seed(p, 'fresh', {steps: 0});
  await p.waitFor(`${q(`${pane} .send-btn.stop`)} && ${q(`${pane} .item-user`)} && ${q(now)}`);
  // Nothing yet: the line at the turn's head says that it is at work, as the list does. No other heading and nothing under it.
  check(await p.eval(`${text(now)} === 'Working' && !${q(`${pane} .item-fold .turn-fold-head:not([hidden]):not(.work-head)`)} && !${q(`${pane} .work-note`)}`), 'Nothing yet: the line says that it is working, with no other heading and no words under it');
  await scene(p, 'start', tag);

  await seed(p, 'one', {steps: 1, activity: 'recall', elapsed: 54000});
  await waitLabel(p, 'Searching this chat');
  await p.eval(`${q(slot)}.click()`);
  await p.waitFor(q(`${pane} .work-history`));
  check(await p.eval(`[...document.querySelectorAll('${pane} .work-history')].map(e => e.querySelector('.step-words')?.textContent).join('|')`) === 'Searching this chat for “previous chapter checks”', 'The one-action chat search is one row, in words');
  await p.eval(`${q(slot)}.click()`);
  await scene(p, 'one-step', tag);
  if (!base) check(await p.eval(`${idleLoops}.length === 0`) && (await signLooks(p, mark)).length > 2, `${tag}: the running mark is the turn's only loop`);

  await seed(p, 'notes', {steps: 6, notes: 2, activity: 'job'});
  await waitLabel(p, 'Checking a running task');
  await p.waitFor(`${text(note)}?.startsWith('The lists are in a separate folder')`);
  await scene(p, 'two-notes', tag);
  if (!base) {
    const layout = () => p.eval(`(() => {
      const n = ${q(now)}, words = n, t = n.closest('.transcript'), row = n.closest('.item-fold');
      const left = e => e.getBoundingClientRect().left;
      return {x:[left(n.closest('.work-head')), left(${q(note)}.querySelector('p'))], y:row.offsetTop, h:row.offsetHeight, note:${q(note)}.getBoundingClientRect().top, width:t.scrollWidth - t.clientWidth};
    })()`);
    const before = await layout();
    check(Math.abs(before.x[0] - before.x[1]) < .5 && before.width <= 1, 'The line and what it said last begin at the same edge, without sideways scroll', before);
    await wall({phase:'prepare'});
    await waitLabel(p, 'Writing a command');
    const after = await layout();
    check(before.y === after.y && before.h === after.h && before.note === after.note, 'Changing the activity leaves the line and the words under it in place', {before, after});
    // A new label replaces the old one at once: no fade, no slide (the stability suite samples every frame).
    check(await p.eval(`${moving}.filter(a => a.effect.target.closest('.item-fold')).length === 0`), 'Changing the activity draws no movement in the line');
  } else {
    await wall({phase:'prepare'});
    await waitLabel(p, 'Writing a command');
  }

  await wall({phase:'approve'});
  // (The line keeps to how much was done before that.)
  await waitLabel(p, '7 actions');
  await p.waitFor(q(`${pane} .approval`));
  // Opened, it counts the same: what waits for a yes is no action yet.
  const pressed = (open) => p.eval(`${q(slot)}.click()`).then(() => p.waitFor(`${q(slot)}.getAttribute('aria-expanded') === '${open}'`));
  await pressed(true);
  await sleep(300);
  const opened = await p.eval(`({ says: ${q(slot)}.querySelector('.turn-fold-sum').textContent, steps: document.querySelectorAll('${pane} .work-step').length })`);
  check(opened.says === '7 actions' && opened.steps > 0, 'Opened while a card waits, the line says the same number', opened);
  await pressed(false);
  await waitLabel(p, '7 actions');
  check(await p.eval(`(card => /Changes files/.test(card?.textContent) && card.textContent.includes('mv handbook/draft.md handbook/checklist.md'))(${q(`${pane} .work-note ~ .approval`)})`), 'Approval still has its own control below the turn, which says for what');
  if (!base) {
    check(await p.eval(`!${q(`${pane} .turn-time`)} && ${idleLoops}.length === 0`) && (await signLooks(p, mark)).length === 1, 'The mark waits still while approval is needed');
    const details = `${pane} .approval .need-details`;
    const args = q(`${pane} .approval .need-more .need-exact`);
    const closed = `${q(details)}.getAttribute('aria-expanded') === 'false' && !${args}`;
    await waitText(p, details, 'Details');
    await p.waitFor(closed);
    await p.eval(`${q(details)}.click()`);
    check(await p.eval(`${text(details)} === 'Details' && ${q(details)}.getAttribute('aria-expanded') === 'true' && ${args}?.textContent.includes('mv handbook/draft.md handbook/checklist.md')`), 'Approval details show the command in one click');
    await p.eval(`${q(details)}.click()`);
    await p.waitFor(closed);
  }
  await scene(p, 'approval', tag);

  await seed(p, 'failure', {steps: 4, notes: 2});
  await wall({phase:'fail'});
  if (!base) {
    // While it runs, the failed step's outcome is inside the opened turn.
    await p.eval(`${q(slot)}.click()`);
    const failed = `[...document.querySelectorAll('${pane} .work-step')].filter(e => e.querySelector('.step-failed')?.textContent === 'failed').map(e => e.querySelector('.step-words').textContent)`;
    check(await p.waitFor(`${failed}.length`).then(() => true, () => false) && await p.eval(`${failed}.join() === 'date --iso-8601=seconds; ls handbook' && ${q(slot)}.getAttribute('aria-expanded') === 'true'`), 'The step that failed says so in its own row of the opened turn');
    await p.eval(`${q(slot)}.click()`);
  }
  // Once it ends, its line says what came of the turn. What failed on the way says so in its own row, as before.
  await wall({phase:'finish'});
  await p.waitFor(`/^Worked/.test(${text(done)} ?? '')`);
  check(await p.eval(`!/failed/.test(${text(done)})`), `${tag} the line of a turn that ended well counts no failure`);
  if (!base) {
    await p.eval(`${q(done)}.click()`);
    const own = `[...document.querySelectorAll('${pane} .work-step .step-failed')].filter(e => { const r = e.getBoundingClientRect(); return e.scrollWidth <= e.clientWidth + 1 && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.work-step') === e.closest('.work-step'); }).map(e => e.textContent).join()`;
    check(await p.waitFor(`${own} === 'failed'`).then(() => true, () => false), `${tag} …the step that failed still says it, whole and in view`, await p.eval(own));
    await p.eval(`${q(done)}.click()`);
  }
  await scene(p, 'failed', tag);
  if (!base) check(await p.eval(`(row => !row.querySelector('.turn-time') && row.querySelectorAll('.tess, .plan-mark').length === 1 && row.getAnimations({subtree:true}).every(a => a.effect.getTiming().iterations !== Infinity))(${q(done)})`) && (await signLooks(p, `${done} .tess`)).length <= 1, 'The finished line has no moving mark and no running clock, and one mark even with a failure');

  await seed(p, 'helper', {steps: 6, notes: 2, helper: true});
  await p.waitFor(`${q(now)} && ${q(slot)}`);
  await scene(p, 'helper', tag);

  await seed(p, 'end', {steps: 1, activity: 'recall', elapsed: 54000});
  await waitLabel(p, 'Searching this chat');
  await wall({phase:'prepare'});
  await waitLabel(p, 'Writing a command');
  // Nothing folds when the turn ends: its line keeps its place and height under the message
  // (the words under it give way to the answer, which arrives below).
  const rowUnder = `(() => {
    const f = ${q(slot)}, u = ${q(`${pane} .item-user`)};
    return [Math.round(f.getBoundingClientRect().top - u.getBoundingClientRect().bottom), f.offsetHeight];
  })()`;
  const initial = await p.eval(rowUnder);
  await p.eval(`${q(slot)}.__same = true`);
  await wall({phase:'finish'});
  await p.waitFor(`/^Worked/.test(${text(done)}) && !${q(now)}`);
  check(await p.eval(`${q(slot)}.__same`) && JSON.stringify(initial) === JSON.stringify(await p.eval(rowUnder)) &&
    await p.eval(`${moving}.filter(a => a.effect.target.closest('.item-fold')).length === 0`),
    'Ending keeps the same line, height and position under the user message, and nothing in it moves', { initial });
  await scene(p, 'ended', tag);

  if (!base) {
    await separateControls(p, touch, tag);
    await p.send('Emulation.setEmulatedMedia', { features:[{name:'prefers-reduced-motion', value:'reduce'}] });
    await seed(p, 'still', {steps: 1, activity: 'recall'});
    await waitLabel(p, 'Searching this chat');
    await wall({phase:'prepare'});
    await waitLabel(p, 'Writing a command');
    const still = async () => await p.eval(`${moving}.length === 0`) && (await signLooks(p, mark)).length <= 1;
    check(await still(), 'Reduced motion keeps the working mark and changed text still');
    await wall({phase:'finish'});
    await p.waitFor(`/^Worked/.test(${text(done)})`);
    check(await still(), 'Reduced motion keeps the finished line still');
  }
  check(!p.errors.length, 'No page errors', p.errors);
  await p.close();
}

async function localModelWait() {
  await mock('/__mock/reset');
  const p = await device();
  await signIn(p, 'Local queue');
  const message = 'Waiting for the local model';
  for (const [width, height] of [[344, 882], [412, 915], [860, 905], [1440, 900]]) {
    await p.viewport(width, height, width < 1000, 1);
    for (const theme of ['light', 'dark']) {
      await p.theme(theme);
      const steps = theme === 'dark' ? 2 : 0;
      await seed(p, `wait_${width}_${theme}`, { steps });
      await wall({ phase: 'local_wait', waiting: true });
      await waitLabel(p, message);
      // The words, not the small mark before them.
      const fits = await p.eval(`(() => {
        const line = ${q(now)}, words = line, r = line.getBoundingClientRect(), text = new Range();
        text.selectNodeContents(words);
        return text.getClientRects().length === 1 && r.height > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
          words.scrollWidth <= words.clientWidth + 1 && !!${q(`${pane} .send-btn.stop`)};
      })()`);
      check(fits, `${width} ${theme}: the local wait fits and Stop is available after ${steps} steps`);
      await wall({ phase: 'local_wait', waiting: false });
      await p.waitFor(`!${q(pane)}.textContent.includes(${JSON.stringify(message)})`);
      check(await p.eval(`!!${q(`${pane} .send-btn.stop`)}`), `${width} ${theme}: the wait clears before the reply`);
    }
  }
  check(!p.errors.length, 'No local wait page errors', p.errors);
  await p.close();
}

run(async () => {
  if (!review && !base) await localModelWait();
  for (const d of devices) await reviewDevice(d);
  finish();
});
