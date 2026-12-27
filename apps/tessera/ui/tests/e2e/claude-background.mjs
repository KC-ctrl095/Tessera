// One of Claude Code's own agents works on while its chat is idle: it shows like any helper (bar and
// card, with Stop), also after a reload, and nothing about waiting is written to the chat. A turn that
// asks Claude's busy servers again says so on its running line only (`SessionInfo.waiting`).
import { SHOTS, check, device, finish, mock, run, signIn, sleep, unfold } from './cdp.mjs';

const pane = '.pane.focused';
const open = (p, id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${id}', { pane: m.workspace.focused() }))`);
const until = (p, expr, ms = 20000) => p.waitFor(expr, ms).then(() => true, () => false);
const card = `[...document.querySelectorAll('${pane} .subagents .subagent')].find(e => e.textContent.includes('Watch the build'))`;
const row = `document.querySelector('${pane} .agents-bar .helper-row')`;
const written = `[...document.querySelectorAll('${pane} .notice')].map(n => n.textContent)`;

run(async () => {
  for (const [label, w, h, touch] of [['cover', 344, 882, true], ['phone', 412, 915, true], ['fold', 693, 769, true], ['desktop', 1440, 900, false]]) {
    for (const theme of ['dark', 'light']) {
      const tag = `${label}-${theme}`;
      await mock('/__mock/reset');
      await mock('/__mock/claude-code?state=ready');
      const p = await device();
      await p.viewport(w, h, touch, touch ? 2 : 1);
      await signIn(p, `Claude background ${tag}`);
      await p.theme(theme);
      const f = await mock('/__mock/helper-display?mode=claude-background');
      await open(p, f.id);
      const working = `document.querySelector('${pane} .agents-sum')?.textContent === '1 working'`;
      check(await until(p, working), `${tag}: the idle chat's bar says one helper works`, await p.eval(`__mod('lib/store.ts').then(m => ({ loaded: m.state.sessions['${f.id}']?.loaded, err: m.state.sessions['${f.id}']?.loadError, conn: m.state.connection }))`));
      const idle = await p.eval(`({ stop: document.querySelector('${pane} .send-btn.stop')?.ariaLabel, written: ${written}, names: document.querySelector('${pane} .agents-names')?.textContent })`);
      check(idle.stop === 'Stop 1 helper and 1 command' && idle.written.length === 0, `${tag}: the chat itself is idle and says nothing about waiting, its Stop is for the helper and the command`, idle);
      const cardNow = `(() => { const c = ${card}; return c && { status: c.dataset.status, activity: c.querySelector('.subagent-activity').textContent, stats: c.querySelector('.subagent-stats').textContent, stop: !!c.querySelector('[aria-label="Stop Watch the build"]'), open: !!c.querySelector('button.subagent-open') }; })()`;
      await p.shot(`${SHOTS}/claude-background-${tag}.png`);
      await unfold(p, pane, { groups: true }); // the finished turn's steps, with the card
      check(await until(p, `(${cardNow})?.status === 'running'`), `${tag}: its card is at work`);
      const c = await p.eval(cardNow);
      check(c?.stop && c.open && /^1m \d+s$/.test(c.stats) && /^Follow the build log · 1m \d+s$/.test(c.activity), `${tag}: the card says what it does and how long, with Stop, and opens the helper's chat`, c);
      check(await p.eval(`document.querySelector('${pane} .qcard')?.textContent.includes('Also check the unit tests')`), `${tag}: a message held until the work ends waits as a card at the composer`);
      await p.shot(`${SHOTS}/claude-background-card-${tag}.png`);

      // A device that opens the chat only now sees the same.
      await p.reload();
      await p.waitFor(`document.querySelector('.workspace')`, 15000);
      await open(p, f.id);
      check(await until(p, working), `${tag}: the bar is there right after a reload`);
      await p.click(`${pane} .agents-head`);
      check(await until(p, row), `${tag}: the bar opens`);
      const r = await p.eval(`(() => { const e = ${row}, s = e.querySelector('[aria-label="Stop Watch the build"]'), b = s?.getBoundingClientRect(); return { name: e.querySelector('.agent-name').textContent, doing: e.querySelector('.agent-doing').textContent, time: e.querySelector('.agent-time').textContent, stop: !!b && b.width > 0 && b.right <= innerWidth, wide: document.documentElement.scrollWidth <= innerWidth }; })()`);
      // (With the clock its server has, from before this device knew of it.)
      check(r.name === 'Watch the build' && r.doing === 'Follow the build log' && /^1m \d+s$/.test(r.time) && r.stop && r.wide, `${tag}: its row has the name, what it does, how long and Stop`, r);
      await p.shot(`${SHOTS}/claude-background-open-${tag}.png`);

      // Stop ends that one alone; it leaves the bar and its card says so.
      await p.eval(`${row}.querySelector('[aria-label="Stop Watch the build"]').click()`);
      check(await until(p, `!document.querySelector('${pane} .agents-bar')`), `${tag}: stopped, it leaves the bar`);
      await unfold(p, pane, { groups: true });
      check(await until(p, `(${cardNow})?.activity === 'Stopped by you' && !(${cardNow}).stop`), `${tag}: its card says Stopped by you`);
      check((await p.eval(written)).length === 0, `${tag}: still no sentence in the chat`);

      // One that ends by itself leaves the bar too.
      const g = await mock('/__mock/helper-display?mode=claude-background');
      await open(p, g.id);
      check(await until(p, working), `${tag}: another one works`);
      await mock('/__mock/helper-display?mode=answer');
      check(await until(p, `!document.querySelector('${pane} .agents-bar')`), `${tag}: finished, it leaves the bar`);
      await unfold(p, pane, { groups: true });
      check(await until(p, `(${cardNow})?.status === 'ok' && !(${cardNow}).stop && !!${card}.querySelector('[role="img"][aria-label="Done"]')`), `${tag}: its card shows that it is done`, await p.eval(cardNow));

      // Busy servers: the running line says it, the chat keeps nothing.
      const busy = await mock('/__mock/helper-display?mode=claude-waiting');
      await open(p, busy.id);
      // (How often it was is nothing to the person.)
      const says = `document.querySelector('${pane} .turn-fold-now')?.textContent === 'Claude is busy, trying again'`;
      check(await until(p, says), `${tag}: the running line says Claude is asked again`, await p.eval(`document.querySelector('${pane} .turn-fold-now')?.textContent`));
      check((await p.eval(written)).length === 0, `${tag}: no notice for it`);
      await sleep(250);
      await p.shot(`${SHOTS}/claude-waiting-${tag}.png`);
      check(!(await p.eval(`!!document.querySelector('${pane} .turn-help')`)), `${tag}: nobody knows for how long, so there is nothing to decide`);
      await mock('/__mock/helper-display?mode=claude-answering');
      check(await until(p, `!(${says})`), `${tag}: it goes away when the answer comes`);
      // Claude Code says how long: so does the line. It asks again by itself, only another model is up to the person.
      await open(p, (await mock('/__mock/helper-display?mode=claude-waiting-long')).id);
      const when = `/^Claude is busy, trying again in (40|39|38)s$/.test(document.querySelector('${pane} .turn-fold-now')?.textContent)`;
      check(await until(p, when), `${tag}: when Claude is asked again stands in the line`, await p.eval(`document.querySelector('${pane} .turn-fold-now')?.textContent`));
      check((await p.eval(`[...document.querySelectorAll('${pane} .turn-help .btn')].map((b) => b.textContent).join()`)) === 'Use another model', `${tag}: with Use another model by it, and no Try now that would do nothing`);
      await p.shot(`${SHOTS}/claude-waiting-long-${tag}.png`);
      await mock('/__mock/helper-display?mode=claude-answering');
      check(await until(p, `!document.querySelector('${pane} .turn-help')`), `${tag}: it goes away too`);
      check(!p.errors.length, `${tag}: no page errors`, p.errors);
      await p.close();
    }
  }
  finish();
});
