// One look at the line over a turn says where the chat stands: what it does, how far its plan is and for how long;
// what it waits for and when that is tried again; why it stopped without an answer; and what came out of it.
// What helps stands right by the words, what the provider said is one tap deeper, and nothing is said twice.
// ONLY=cover-dark runs one. ALL=1 draws every size in both themes (the pictures for a review).
import { SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused';
const line = `${pane} .item-fold .work-head`;
const now = `${pane} .turn-fold-now`;
const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
const text = (sel) => `${q(sel)}?.textContent.trim()`;
const wall = (body) => mock('/__mock/live-wall', body);
const until = (p, expr, ms = 5000) => p.waitFor(expr, ms).then(() => true, () => false);
const SIZES = [['cover', 344, 882, true, 2.625], ['fold', 693, 769, true, 2.625], ['phone', 412, 915, true, 2.625], ['tablet', 1316, 822, true, 1.75], ['desktop', 1440, 900, false, 1]];
const PLAN = ['Read the repair rules', 'Match the parts lists', 'Compare every chapter', 'Count the missing repairs', 'Write the audit', 'Check the totals', 'Send the summary'];
const plan = (at) => ({ goal: 'Check the chapters', plan: PLAN.map((t, i) => ({ text: t, status: i < at ? 'done' : i === at ? 'in_progress' : 'pending' })), updated_at: Date.now() });
const TURN = [
  { say: 'I’ll check every chapter against the parts list.', calls: [['read', { path: 'handbook/rules.md' }]] },
  { calls: [['write', { path: 'handbook/audit.md', content: '# Audit\n' }]] },
  { calls: [['read', { path: 'handbook/part_11/repairs.md' }]] },
];
/** The parts of the line, left to right, as they are on the screen. */
const parts = `(() => {
  const h = ${q(line)}, box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, mid: r.top + r.height / 2 }; };
  const shown = [...h.querySelectorAll('.turn-fold-words > *, svg:last-child')].filter((e) => e.getClientRects().length);
  const at = shown.map(box), bar = h.closest('.turn-fold').querySelector('.plan-bar');
  return {
    // How far its plan is, and that its bar can be read right above the line (72 px: its step at hand stands between them).
    plan: bar?.getAttribute('aria-label') ?? null, above: !!bar && at[0].mid - box(bar).mid > 0 && at[0].mid - box(bar).mid <= 72,
    says: shown.map((e) => e.matches('svg') ? 'arrow' : e.textContent.trim()),
    order: at.every((b, i) => !i || b.left >= at[i - 1].right - .5) && at.at(-1).right <= h.getBoundingClientRect().right + .5,
    oneLine: at.every((b) => Math.abs(b.mid - at[0].mid) <= 1.5),
    whole: shown.every((e) => e.matches('svg') || e.scrollWidth <= e.clientWidth + 1),
    height: h.getBoundingClientRect().height,
    // The arrow: how far behind the words, and from the line's end.
    arrow: shown.at(-1).matches('svg') && shown.length > 1 ? [at.at(-1).left - at.at(-2).right, h.getBoundingClientRect().right - at.at(-1).right].map(Math.round) : null,
  };
})()`;
const help = `(() => {
  const view = document.querySelector('${pane} .transcript').getBoundingClientRect();
  return [...document.querySelectorAll('${pane} .turn-help .btn')].map((b) => {
    const r = b.getBoundingClientRect(), at = [r.left + r.width / 2, r.top + r.height / 2];
    return { says: b.textContent, at, left: r.left, right: r.right, height: r.height, seen: r.top >= view.top && r.bottom <= view.bottom && document.elementFromPoint(...at)?.closest('button') === b };
  });
})()`;
const helps = (g, words) => g.map((b) => b.says).join() === words.join() && g.every((b, i) => b.seen && (!i || b.left >= g[i - 1].right + 7));
/** How often the conversation says something, where it can be seen. */
const said = (words) => `(${q(`${pane} .transcript-inner`)}?.innerText.split(${JSON.stringify(words)}).length ?? 0) - 1`;
const open = async (p, id) => {
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.openSession('${id}', { pane: m.workspace.focused() }))`);
  await p.waitFor(`__mod('lib/store.ts').then((m) => !!m.state.sessions['${id}']?.loaded)`);
};
const seed = async (p, id, opts) => {
  const f = await wall({ phase: 'seed', id: `ses_state_${id}`, turn: TURN, elapsed: 72000, ...opts });
  await open(p, f.id);
  await p.waitFor(`${q(line)} && ${q(now)}`);
  return f.id;
};

run(async () => {
  const c = await wsClient('Turn line');
  for (const [name, w, h, touch, dpr] of SIZES) {
    for (const theme of process.env.ALL || name === 'cover' || name === 'desktop' ? ['dark', 'light'] : [name === 'phone' ? 'light' : 'dark']) {
      const tag = `${name}-${theme}`;
      if (process.env.ONLY && !tag.includes(process.env.ONLY)) continue;
      console.log(`— ${tag}`);
      await mock('/__mock/reset');
      await mock('/__mock/mosaics/reset');
      const p = await device();
      const errors = p.errors;
      const press = (at) => touch ? p.tap(...at) : p.mouse(...at);
      const shot = (what) => p.shot(`${SHOTS}/line-${what}-${tag}.png`);
      await p.viewport(w, h, touch, dpr);
      await signIn(p, `Turn line ${tag}`);
      await p.theme(theme);

      // ── at work: what it does, how far the plan is, for how long ──
      const id = await seed(p, 'plan', { title: 'Check the chapters', task: plan(2) });
      await p.waitFor(`${text(now)} === 'Reading repairs.md' && ${q(`${line} .turn-time`)}`);
      let g = await p.eval(parts);
      check(/^Reading repairs\.md\|\ds\|arrow$/.test(g.says.join('|')) && g.plan === 'step 3 of 7' && g.above, `${tag}: the line says what it does and for how long, and the bar of its plan right above it how far that is`, g);
      check(g.order && g.oneLine && g.whole && (touch ? g.height >= 44 : g.height <= 38), `${tag}: in one line, in that order, nothing cut or on top of another`, g);
      check(!(await p.eval(help)).length, `${tag}: nothing to decide, no buttons`);
      const arrows = [g.arrow];
      await sleep(250);
      await shot('plan');

      // ── opened: the plan stays above it, the words that its rows say do not ──
      await p.eval(`${q(line)}.click()`);
      await p.waitFor(`${q(line)}.getAttribute('aria-expanded') === 'true' && ${text(now)} === 'Working'`);
      g = await p.eval(parts);
      check(/^Working\|1m \d+s\|arrow$/.test(g.says.join('|')) && g.plan === 'step 3 of 7' && g.above, `${tag}: opened, how far it is stays above the line and for how long in it`, g);
      await shot('plan-open');
      await p.eval(`${q(line)}.click()`);

      // ── the model is busy: who, when it is asked again, and what helps ──
      const top = () => p.eval(`${q(line)}.getBoundingClientRect().top - ${q(`${pane} .transcript-inner`)}.getBoundingClientRect().top`);
      const before = await top();
      await wall({ phase: 'busy', wait: 40000, tried: 3 });
      check(await until(p, `/^Claude Sonnet 5\\.5 is busy, trying again in (40|39|38)s$/.test(${text(now)})`), `${tag}: the line says who is busy and when it is asked again`, await p.eval(text(now)));
      await sleep(250); // the arrow has turned
      g = await p.eval(parts);
      check(g.says.length === 2 && g.says[1] === 'arrow' && g.oneLine && g.order && g.whole, `${tag}: a wait is no work, so neither a step nor a time of work stands behind it`, g);
      let b = await p.eval(help);
      check(helps(b, ['Try now', 'Use another model']), `${tag}: Try now and Use another model stand by it, in view`, b);
      check(Math.abs((await top()) - before) < 1, `${tag}: the line stays where it is`, [before, await top()]);
      const first = await p.eval(text(now));
      check(await until(p, `${text(now)} !== ${JSON.stringify(first)} && / in 3\\ds$/.test(${text(now)})`, 3500), `${tag}: the seconds go down`, [first, await p.eval(text(now))]);
      await shot('busy');
      await p.eval(`${q(line)}.click()`);
      await sleep(200);
      check(await p.eval(`/is busy, trying again in \\d+s$/.test(${text(now)})`) && helps(await p.eval(help), ['Try now', 'Use another model']), `${tag}: also when the work is opened`);
      await p.eval(`${q(line)}.click()`);
      await sleep(200);
      b = await p.eval(help);
      await press(b[1].at);
      check(await until(p, `!!document.querySelector('.pop-model .model-menu')`), `${tag}: Use another model opens the models of this chat`);
      await p.key('Escape', 'Escape', 0, 27);
      await until(p, `!document.querySelector('.pop-model')`);
      await wall({ phase: 'busy' });
      check(await until(p, `!document.querySelector('${pane} .turn-help') && !/busy/.test(${text(now)})`), `${tag}: it answers, and both the wait and its buttons are gone`);

      // ── a short wait is over before anyone could decide ──
      await wall({ phase: 'busy', wait: 3000 });
      await p.waitFor(`/is busy, trying again in \\ds$/.test(${text(now)})`);
      check(!(await p.eval(help)).length, `${tag}: a wait of a few seconds offers nothing to press`);
      await wall({ phase: 'busy' });

      // ── it stopped without an answer: why, for the person ──
      const why = 'Claude Sonnet 5.5 is busy.', raw = 'HTTP 529: Overloaded (overloaded_error)';
      await wall({ phase: 'finish', error: `${why}\n${raw}` });
      await p.waitFor(`!!document.querySelector('${pane} .failed .turn-help')`);
      await sleep(300);
      const failed = () => p.eval(`(() => {
        const row = document.querySelector('${pane} .failed .notice'), icon = row.querySelector('svg').getBoundingClientRect(), t = row.querySelector('span').getBoundingClientRect(), head = ${q(line)}?.getBoundingClientRect();
        const mids = [...row.children].map(e => e.getBoundingClientRect()).map(r => r.top + r.height / 2);
        // Where the sign is painted: there is air on every side of it.
        const ink = Math.min(...[...row.querySelector('svg').children].map(e => e.getBoundingClientRect().left)) - parseFloat(getComputedStyle(row.querySelector('svg')).strokeWidth) / 2;
        return { level: mids.every(y => Math.abs(y - mids[0]) <= .6), says: row.innerText.trim(), button: row.matches('button'), arrow: !!row.querySelector('.chev'), left: ink - head?.left, height: row.getBoundingClientRect().height, size: getComputedStyle(row).fontSize, lineSize: getComputedStyle(${q(line)}).fontSize, words: t.left - icon.right };
      })()`);
      let f = await failed();
      check(f.says === why && f.button && f.arrow, `${tag}: it says why in plain words, with an arrow for the rest`, f);
      check(Math.abs(f.left) <= 1 && f.level && f.size === f.lineSize && (!touch || f.height > 43.9), `${tag}: on the edge of the turn's line and in its size, its sign, words and arrow at one height`, f);
      check(helps(await p.eval(help), ['Try again', 'Use another model']), `${tag}: Try again and Use another model stand by it`, await p.eval(help));
      check(await p.eval(`${said('is busy')} === 1 && ${said('HTTP')} === 0`), `${tag}: once, and without the provider's words`, await p.eval(q(`${pane} .transcript-inner`) + '.innerText'));
      await shot('failed');
      await press(await p.eval(`(() => { const r = document.querySelector('${pane} .failed .chev').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`));
      check(await until(p, `${text(`${pane} .failed-more`)} === ${JSON.stringify(raw)}`), `${tag}: they are behind the arrow`);
      await shot('failed-open');

      // The person goes on by themselves: what went wrong stays told, and there is nothing to press for it any more.
      await c.rpc('send', { session_id: id, content: [{ type: 'text', text: 'Go on with part twelve.' }] });
      check(await until(p, `!!document.querySelector('${pane} .failed') && !document.querySelector('${pane} .failed .turn-help')`), `${tag}: the buttons go with the next message`);

      // ── nothing behind it: no arrow. What it had said stays, and it is told once ──
      await seed(p, 'broke', { title: 'Compare the two lists' });
      await wall({ phase: 'answer', text: 'Both lists agree for parts one to six.\n\nPart seven has' });
      await p.waitFor(`${q(`${pane} .transcript-inner`)}.innerText.includes('Part seven has')`);
      await wall({ phase: 'finish', error: 'Claude Sonnet 5.5 didn’t answer.' });
      await p.waitFor(`!!document.querySelector('${pane} .failed .turn-help')`);
      f = await failed();
      check(f.says === 'Claude Sonnet 5.5 didn’t answer.' && !f.button && !f.arrow, `${tag}: with nothing behind it there is no arrow`, f);
      check(await p.eval(`${said('Part seven has')} === 1 && ${said('didn’t answer')} === 1`), `${tag}: a reply that broke off stays, and why is said once`, await p.eval(q(`${pane} .transcript-inner`) + '.innerText'));
      await shot('broke');

      // ── done: for how long, and what came out of it ──
      await seed(p, 'done', { title: 'Check the chapters again' });
      await wall({ phase: 'finish' });
      await p.waitFor(`!${q(now)} && ${q(line)}`);
      await sleep(300);
      g = await p.eval(parts);
      check(/^Worked for 1m \d+s · audit\.md changed\|arrow$/.test(g.says.join('|')) && g.oneLine && g.order && g.whole, `${tag}: done, the line says for how long and what came out of it`, g);
      arrows.push(g.arrow);
      await shot('done');

      // ── over with steps of its plan left, and something that failed on the way: one line all the same ──
      const FAILED = { calls: [['grep', { pattern: 'bolt', path: 'handbook/index.md' }, 'No such file: handbook/index.md']] };
      await seed(p, 'part', { title: 'Check the last chapters', task: plan(2), turn: [TURN[0], FAILED, ...TURN.slice(1)] });
      await wall({ phase: 'finish' });
      await p.waitFor(`!${q(now)} && ${q(line)}`);
      await sleep(300);
      g = await p.eval(parts);
      check(/^Worked for 1m \d+s · 2 of 7 done · audit\.md changed\|arrow$/.test(g.says.join('|')) && g.oneLine && g.order && g.whole && g.height <= (touch ? 44.5 : 38), `${tag}: it says what came out of it, and counts one kind of thing: what failed on the way is not on the line`, g);
      arrows.push(g.arrow);
      check(arrows.every(([words]) => words >= 0 && words <= 8), `${tag}: the arrow has one place in every line: right behind the words`, arrows);
      await shot('part');
      await p.eval(`${q(line)}.click()`);
      const marks = `[...document.querySelectorAll('${pane} .plan-inside .plan-mark')].map((e) => e.getAttribute('aria-label')).join()`;
      check(await until(p, `${marks} === 'Done,Done,Paused,Not started,Not started,Not started,Not started'`), `${tag}: opened, its plan shows the step it paused at, and none as being worked on`, await p.eval(marks));
      const couldnt = `[...document.querySelectorAll('${pane} .work-step .step-words')].map((e) => e.textContent).filter((t) => /^Couldn’t /.test(t))`;
      check(await until(p, `${couldnt}.length === 1`), `${tag}: …and the step that failed says so itself`, await p.eval(couldnt));
      await sleep(250);
      await shot('part-open');
      check(errors.length === 0, `${tag}: no page errors`, errors);
      await p.close();
    }
  }
  finish();
});
