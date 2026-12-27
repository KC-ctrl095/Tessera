// What is being written is as clear as when it is done. What didn't work out says why in a person's words, in its opened
// step, with what the agent was told below. Whoever has no tool for a step has done nothing wrong, and a call that only
// turned its tool on is no step. A stopped answer goes on with one press, where it breaks off, and says once that it was
// stopped. A private chat says what it can't.
// ONLY=phone-dark runs one.
import { SHOTS, check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const pane = '.pane.focused';
const q = JSON.stringify;
const LARGEST = 22;
const SIZES = [
  ['cover', 344, 882, true, 2.625, 'dark'], ['cover', 344, 882, true, 2.625, 'light', LARGEST],
  ['phone', 412, 915, true, 2.625, 'dark', LARGEST], ['phone', 412, 915, true, 2.625, 'light'],
  ['fold', 769, 693, true, 2.625, 'dark'], ['tablet', 822, 1316, true, 1.75, 'light'], ['wide', 1316, 822, true, 1.75, 'dark'],
  ['laptop', 1536, 864, false, 1.25, 'dark'], ['laptop', 1536, 864, false, 1.25, 'light'],
];

/** How clear these words of the chat are: their colour beside the page's own, and what fades them. */
const ink = (p, said) => p.eval(`(() => {
  const chat = document.querySelector('${pane} .transcript'), walk = document.createTreeWalker(chat, NodeFilter.SHOW_TEXT);
  const own = document.body.appendChild(document.createElement('i'));
  own.style.color = 'var(--text)';
  const full = getComputedStyle(own).color;
  own.remove();
  for (let n; (n = walk.nextNode());) {
    if (!n.data.includes(${q(said)}) || !n.parentElement.checkVisibility()) continue;
    let shows = 1;
    for (let e = n.parentElement; e && e !== chat; e = e.parentElement) shows *= Number(getComputedStyle(e).opacity);
    return { color: getComputedStyle(n.parentElement).color, full, shows };
  }
  return null;
})()`);
const clear = (i) => !!i && i.color === i.full && i.shows === 1;
const openChat = async (p, id) => {
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${q(id)}, { pane: m.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${pane} .transcript .msg-user')`);
  await sleep(500);
};
/** The words of the chat's own text that are on the page, once for every place they stand in. */
const times = (p, words) => p.eval(`[...document.querySelectorAll('${pane} .transcript .small-line')].filter(e => e.checkVisibility() && ${words}.test(e.innerText)).length`);

run(async () => {
  for (const [size, w, h, touch, dpr, theme, text] of SIZES) {
    const name = `${size}-${theme}${text ? '-largest' : ''}`;
    if (process.env.ONLY && process.env.ONLY !== name) continue;
    await mock('/__mock/reset');
    await mock('/__mock/mosaics/reset');
    const p = await device();
    await p.viewport(w, h, touch, dpr);
    await signIn(p, `Why ${name}`);
    await p.theme(theme);
    if (text) await p.eval(`__mod('lib/prefs.ts').then(m => m.setPrefs('fontSize', ${text}))`);
    const shot = (what) => p.shot(`${SHOTS}/why-${name}-${what}.png`);
    const fits = () => p.eval(`(() => { const t = document.querySelector('${pane} .transcript'); return t.scrollWidth <= t.clientWidth + 1; })()`);

    // ── While it is written ──
    const FIRST = 'I’ll look at the beds first.', ANSWER = 'The upper bed gets the most sun, so the tomatoes go there.';
    const beds = [{ say: FIRST, calls: [['read', { path: 'beds.md' }, undefined, undefined, '[beds.md#11aa] 1 lines\n1:Three beds.']] }];
    const written = `ses_written_${name}`;
    await mock('/__mock/live-wall', { phase: 'seed', id: written, title: 'Where the tomatoes go', ask: 'Where should the tomatoes go?', turn: beds, elapsed: 9000 });
    await openChat(p, written);
    const saying = await ink(p, FIRST);
    check(clear(saying), `${name}: what it says while it works is as clear as the page`, saying);
    await mock('/__mock/live-wall', { phase: 'answer', text: `${ANSWER} The lower one stays` });
    await p.waitFor(`document.querySelector('${pane} .transcript').innerText.includes('stays')`);
    await sleep(900);
    const writes = await ink(p, ANSWER);
    check(clear(writes), `${name}: an answer is as clear from its first word on`, writes);
    await shot('writes');
    await p.click(`${pane} .turn-fold-head`);
    await sleep(500);
    const inside = await ink(p, ANSWER);
    check(clear(inside), `${name}: …also with its work opened above it`, inside);
    await p.click(`${pane} .turn-fold-head`);
    await mock('/__mock/live-wall', { phase: 'answer', text: ' in the shade.' });
    await mock('/__mock/live-wall', { phase: 'finish' });
    await p.waitFor(`document.querySelector('${pane} .turn-foot.last') && !document.querySelector('${pane} .turn-fold.live')`);
    await sleep(700);
    const done = await ink(p, ANSWER);
    check(clear(done) && done.color === writes?.color, `${name}: …and nothing about it changes when it is done`, [writes, done]);
    // An answer without any work has no other row around it.
    const plain = `ses_plain_${name}`;
    await mock('/__mock/live-wall', { phase: 'seed', id: plain, title: 'Sun and shade', ask: 'Which bed gets the most sun?', turn: [], between: true, elapsed: 3000 });
    await openChat(p, plain);
    await mock('/__mock/live-wall', { phase: 'answer', text: ANSWER });
    await p.waitFor(`document.querySelector('${pane} .transcript').innerText.includes('tomatoes go there')`);
    await sleep(900);
    const alone = await ink(p, ANSWER);
    check(clear(alone), `${name}: a short answer is as clear while it is written`, alone);

    // ── Stopped in the middle of it ──
    const GO = `[...document.querySelectorAll('${pane} .transcript button')].find(b => b.textContent === 'Continue')`;
    const stop = async () => {
      await p.click(`${pane} .send-btn.stop`);
      await p.waitFor(`document.querySelector('${pane} .turn-foot.last') && !document.querySelector('${pane} .send-btn.stop')`);
      await sleep(900);
    };
    check(!(await p.eval(`!!${GO}`)), `${name}: nothing offers to go on while it is at it`);
    await mock('/__mock/live-wall', { phase: 'answer', text: ' Leaves' });
    await sleep(200);
    await stop();
    check((await times(p, '/^Stopped/')) === 1, `${name}: a stopped answer says once that it was stopped`);
    const goes = () => p.eval(`(() => {
      const b = ${GO};
      if (!b) return null;
      const at = b.getBoundingClientRect(), said = [...document.querySelectorAll('${pane} .transcript .msg-assistant')].at(-1).getBoundingClientRect(), view = document.querySelector('${pane} .transcript').getBoundingClientRect();
      return { edge: Math.round(at.left - said.left), under: Math.round(at.top - said.bottom), seen: at.bottom <= view.bottom + 1 && at.top >= view.top, tall: Math.round(at.height) };
    })()`);
    const plainGo = await goes();
    check(plainGo && plainGo.edge === 0 && plainGo.under >= 0 && plainGo.under < 80 && plainGo.seen, `${name}: under its last words stands what lets it go on, on their edge`, plainGo);
    await shot('stopped');
    // With work before it the line on top says so.
    const worked = `ses_stopped_${name}`;
    await mock('/__mock/live-wall', { phase: 'seed', id: worked, title: 'Beds and paths', ask: 'Plan the beds', turn: beds, between: true, elapsed: 9000 });
    await openChat(p, worked);
    await mock('/__mock/live-wall', { phase: 'answer', text: `${ANSWER} The path` });
    await p.waitFor(`document.querySelector('${pane} .transcript').innerText.includes('The path')`);
    await sleep(400);
    await stop();
    check((await times(p, '/^Stopped/')) === 1, `${name}: …also with work before it`);
    const workGo = await goes();
    check(workGo && workGo.edge === 0 && workGo.under >= 0 && workGo.under < 80 && workGo.seen, `${name}: …and it can go on there too`, workGo);
    await shot('stopped-work');
    if (workGo) {
      await p.eval(`${GO}.click()`);
      await p.waitFor(`[...document.querySelectorAll('${pane} .transcript .msg-user')].at(-1).innerText.includes('Continue')`).catch(() => {});
      await p.waitFor(`document.querySelector('${pane} .send-btn.stop')`).catch(() => {});
      const after = await p.eval(`({ said: [...document.querySelectorAll('${pane} .transcript .msg-user')].map(e => e.innerText.trim().split('\\n')[0]), busy: !!document.querySelector('${pane} .send-btn.stop'), offers: !!${GO} })`);
      check(after.said.length === 2 && after.said[1] === 'Continue' && after.busy && !after.offers, `${name}: pressed, it is at work again with that word as the person's own, and the offer is gone`, after);
    } else check(false, `${name}: pressed, it is at work again`);

    // Before it said anything there is only that line.
    const early = `ses_early_${name}`;
    await mock('/__mock/live-wall', { phase: 'seed', id: early, title: 'The paths', ask: 'Measure the paths', turn: [{ calls: [['bash', { command: 'measure paths' }]] }], elapsed: 9000 });
    await openChat(p, early);
    await stop();
    const bare = await p.eval(`(() => {
      const b = ${GO}, line = document.querySelector('${pane} .turn-fold-head');
      if (!b || !line) return null;
      return { line: line.innerText.trim(), under: Math.round(b.getBoundingClientRect().top - line.getBoundingClientRect().bottom) };
    })()`);
    check(bare && /^Stopped/.test(bare.line) && bare.under >= 0 && bare.under < 40 && (await times(p, '/^Stopped/')) === 1, `${name}: stopped before it said anything, it can go on under its line`, bare);
    await shot('stopped-early');

    // ── What didn't work out ──
    const home = await p.eval(`__mod('lib/store.ts').then(m => m.state.server.home)`);
    const HOME = 'Commands can’t add or remove things right in your home folder.';
    const failed = `ses_failed_${name}`;
    await mock('/__mock/live-wall', { phase: 'seed', id: failed, title: 'A folder for the trip', ask: 'Make a folder for our trip and put the plan there', between: true, elapsed: 21000, turn: [
      { say: 'I’ll make the folder first.', calls: [
        ['bash', { command: `mkdir ${home}/Trip` }, `mkdir: cannot create directory ‘${home}/Trip’: Read-only file system\n[exit 1 · 0.1s]`, { exit_code: 1, duration_ms: 100 }],
        ['read', { path: 'notes/plan.md' }, 'Cannot read notes/plan.md: No such file or directory (os error 2)'],
        ['note', { action: 'list' }, '`note` was off to keep things simple. It is on now: call it again.'],
        ['str_replace_editor', { path: 'plan.md' }, 'Unknown tool `str_replace_editor`. Available tools: bash, read, write, edit.'],
        ['bash', { command: 'make plan' }, 'make: *** No rule to make target ‘plan’.\n[exit 2 · 0.1s]', { exit_code: 2, duration_ms: 100 }],
      ] },
    ] });
    await mock('/__mock/live-wall', { phase: 'finish', text: 'I put the plan into your documents instead.' });
    await openChat(p, failed);
    const line = () => p.eval(`(() => { const e = document.querySelector('${pane} .turn-fold-head'); return e.innerText.replace(/\\s+/g, ' ').trim(); })()`);
    const closed = await line();
    check(!/failed|failure/i.test(closed) && !(await p.eval(`!!document.querySelector('${pane} .transcript .badge-err')?.checkVisibility()`)), `${name}: a turn that ended with its answer counts no failures on its line`, closed);
    await p.click(`${pane} .turn-fold-head`);
    await p.waitFor(`document.querySelectorAll('${pane} .work-step').length > 3`);
    const rows = await p.eval(`[...document.querySelectorAll('${pane} .work-step')].map(e => ({ words: e.innerText.replace(/\\s+/g, ' ').trim(), status: e.querySelector('.tool').dataset.status }))`);
    check(rows.length === 4, `${name}: a call that only turned its tool on is no step`, rows);
    const step = (i) => `document.querySelectorAll('${pane} .work-step')[${i}]`;
    const reason = async (i) => {
      await p.eval(`(() => { const e = ${step(i)}.querySelector('.tool-head'); e.scrollIntoView({ block: 'center' }); e.click(); })()`);
      await p.waitFor(`${step(i)}?.querySelector('.tool-body')`);
      await sleep(500);
      return p.eval(`(() => {
        const row = ${step(i)}, body = row.querySelector('.tool-body'), why = body.querySelector('.step-why'), more = [...body.querySelectorAll('pre, .tool-pre, .tool-note, details, .tool-more, button')].filter(e => e.checkVisibility());
        const at = why?.getBoundingClientRect();
        return { why: why?.textContent ?? null, first: !why || body.firstElementChild.contains(why), below: !at || (more.length > 0 && more.every(e => e.getBoundingClientRect().top >= at.bottom - 1)), said: body.textContent.replace(/\\s+/g, ' '), wide: body.scrollWidth <= body.clientWidth + 1,
          sizes: ['.tool-audit > summary', '.tool-sec-head'].map(s => parseFloat(getComputedStyle(body.querySelector(s)).fontSize)) };
      })()`);
    };
    const trip = await reason(0);
    check(trip.why === HOME && trip.first && trip.below, `${name}: a folder it couldn't make says why, first of all`, trip);
    check(/Read-only file system/.test(trip.said), `${name}: …and what the agent was told stands below, word for word`, trip.said);
    check(trip.sizes[0] >= trip.sizes[1], `${name}: what leads to the details grows with the text like everything around it`, trip.sizes);
    await shot('home');
    const gone = await reason(1);
    check(gone.why === '“plan.md” isn’t there.' && gone.below, `${name}: a file that isn't there is named as missing`, gone);
    const none = await reason(2);
    check(none.why === 'The agent tried something Tessera doesn’t have.' && rows[2]?.status !== 'error' && !/failed/.test(rows[2]?.words), `${name}: a tool nobody has is no failure`, [none, rows[2]]);
    const rule = await reason(3);
    check(rule.why === null && /No rule to make target/.test(rule.said), `${name}: where nothing better is known, nothing is added`, rule);
    check([trip, gone, none, rule].every((s) => s.wide) && (await fits()), `${name}: all of it fits`);
    await p.eval(`${step(0)}.scrollIntoView({ block: 'start' })`);
    await sleep(300);
    await shot('steps');

    // A bot that may not run commands, and a private chat.
    const bot = `ses_limited_${name}`;
    await mock('/__mock/live-wall', { phase: 'seed', id: bot, bot: true, title: 'Tidy the folder', ask: 'Tidy up the folder', between: true, elapsed: 9000, turn: [
      { say: 'I’ll have a look.', calls: [['bash', { command: 'ls' }, 'Unknown tool `bash`. Available tools: read, grep, glob, docs.']] },
    ] });
    await mock('/__mock/live-wall', { phase: 'finish', text: 'I can only read here.' });
    await openChat(p, bot);
    const who = await p.eval(`__mod('lib/store.ts').then(m => m.botById(m.state.sessions[${q(bot)}].info.bot_id).name)`);
    await p.click(`${pane} .turn-fold-head`);
    await p.waitFor(`${step(0)}`);
    const row = await p.eval(`({ status: ${step(0)}.querySelector('.tool').dataset.status, words: ${step(0)}.innerText })`);
    const may = await reason(0);
    check(may.why === `${who} may not run commands.` && row.status !== 'error' && !/failed/.test(row.words), `${name}: a bot without the tool is told as one that may not, by its name`, [may, row]);
    await shot('bot');

    // Refused while the chat was on Read-only: that stays the reason when it is set to something else.
    const reading = `ses_reading_${name}`;
    const set = (permission) => p.eval(`__mod('lib/store.ts').then(m => m.api.updateSession(${q(reading)}, { permission: ${q(permission)} }).then(m.upsertSession)).then(() => 1)`);
    await mock('/__mock/live-wall', { phase: 'seed', id: reading, title: 'Old plans', ask: 'Clean up the old plans', between: true, elapsed: 9000, turn: [
      { say: 'I’d delete the folder.', calls: [['bash', { command: 'rm -r old', description: 'Delete the old plans' }, 'Unknown tool `bash`. Available tools: read, grep, glob, job, docs.']] },
    ] });
    await mock('/__mock/live-wall', { phase: 'finish', text: 'I can only read here.' });
    await openChat(p, reading);
    await set('read_only');
    const refused = await line();
    check(/^Worked for \d+s · 1 not done$/.test(refused), `${name}: what never ran is not counted as an action`, refused);
    await p.click(`${pane} .turn-fold-head`);
    await p.waitFor(`${step(0)}`);
    const then = await reason(0);
    await shot('read-only');
    await set('default');
    await sleep(300);
    const later = await p.eval(`${step(0)}.querySelector('.step-why')?.textContent ?? null`);
    check(then.why === 'This chat is set to Read-only.' && later === 'This chat was set to Read-only.', `${name}: what Read-only refused keeps that reason when the chat is set to something else`, [then, later]);
    await shot('read-only-later');

    await p.eval(`__mod('lib/actions.ts').then(m => m.newPrivateChat())`);
    await p.waitFor(`document.querySelector('${pane} .private-hero')`);
    await sleep(700);
    const facts = await p.eval(`(() => {
      const list = document.querySelector('${pane} .private-facts'), box = document.querySelector('${pane} .composer').getBoundingClientRect(), hero = document.querySelector('${pane} .private-hero').getBoundingClientRect(), at = list.getBoundingClientRect();
      return { first: list.checkVisibility() ? list.innerText.trim().split('\\n')[0] : null, inside: at.top >= hero.top - 1 && at.left >= hero.left && at.right <= hero.right, box: box.bottom <= innerHeight + 1 };
    })()`);
    check(facts.first === 'No files, no commands, only the web.' && facts.inside && facts.box, `${name}: a new private chat says first what it can't`, facts);
    await shot('private');

    // A room has its steps in one line: how many didn't work is told there as quietly as the rest.
    if (size === 'laptop' || size === 'cover') {
      const room = `ses_room_${name}`;
      await mock('/__mock/live-wall', { phase: 'seed', id: room, room: true, title: 'Garden room', ask: 'Who has the plan?', between: true, elapsed: 9000, turn: [
        { say: 'I’ll look.', calls: [['read', { path: 'plan.md' }, 'Cannot read plan.md: No such file or directory (os error 2)'], ['read', { path: 'beds.md' }, undefined, undefined, '1:Three beds.'], ['read', { path: 'seeds.md' }, undefined, undefined, '1:Peas.']] },
      ] });
      await mock('/__mock/live-wall', { phase: 'finish', text: 'I have it.' });
      await openChat(p, room);
      const group = await p.eval(`(() => {
        const says = [...document.querySelectorAll('${pane} .transcript *')].filter(e => e.checkVisibility() && !e.childElementCount && /\\b1 failed/.test(e.textContent)).at(-1), own = document.body.appendChild(document.createElement('i'));
        own.style.color = 'var(--err)';
        const red = getComputedStyle(own).color;
        own.remove();
        return says ? { words: says.textContent, color: getComputedStyle(says).color, red } : null;
      })()`);
      check(group && group.color !== group.red, `${name}: in a room, one of its steps that failed is told quietly`, group);
      await shot('room');
    }
    await p.close();
  }
  finish();
});
