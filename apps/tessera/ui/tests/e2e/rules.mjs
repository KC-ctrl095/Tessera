// What a chat may do and what it is after, seen by the person and taken back by them: "Allowed in this chat" in its
// permissions, the sign of a stricter mode in its head, the goal as a message and on its line, and a card that was
// answered on another device. The server's side: crates/core/tests/{allowed_here,goal}.rs.
import { SHOTS, check, device, finish, mock, optionsPage, run, signIn, sleep, wsClient } from './cdp.mjs';

const PANE = '.pane.focused', CARD = `${PANE} .approval`, MENU = '.tile-opts';
const SIZES = [['cover', 344, 882, true], ['fold', 693, 769, true], ['fold-wide', 769, 693, true], ['phone', 412, 915, true], ['tablet', 1316, 822, true], ['computer', 1440, 900, false]];
const yes = (p, expr, ms = 5000) => p.waitFor(expr, ms).then(() => true, () => false);

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('Kitchen laptop');
  const p = await device();
  await signIn(p, 'My phone');
  const open = (id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(id)}, { pane: m.workspace.focused() }))`);
  const info = async (id) => (await ws.rpc('get_session', { session_id: id })).result.info;
  const chat = async (title) => {
    const id = (await ws.rpc('create_session', { title })).result.id;
    await open(id);
    await sleep(300);
    return id;
  };
  const say = (id, text) => ws.rpc('send', { session_id: id, content: [{ type: 'text', text }] });
  const rest = async (id) => { for (let i = 0; i < 120 && (await info(id)).status !== 'idle'; i++) await sleep(250); };
  /** Its menu, by the button it has here: ⋯, or its name on a phone. */
  const menu = async () => {
    await p.eval(`(document.querySelector('${PANE} .opts-btn') ?? document.querySelector('${PANE} .title-btn')).click()`);
    await p.waitFor(`document.querySelector('${MENU}')`);
    await sleep(250);
  };
  const shut = async () => { for (let i = 0; i < 3 && await p.eval(`!!document.querySelector('${MENU}')`); i++) { await p.key('Escape'); await sleep(250); } };
  const rows = () => p.eval(`[...document.querySelectorAll('${MENU} .opt-allowed')].map((e) => e.querySelector('.menu-item').innerText.trim())`);
  const allow = async (id, text = 'delete the old previews please') => {
    await say(id, text);
    await p.waitFor(`document.querySelector('${CARD} [data-answer="allow_session"]')`, 15000);
    await sleep(400);
    await p.click(`${CARD} [data-answer="allow_session"]`);
    await p.waitFor(`!document.querySelector('${CARD}')`, 10000);
    await rest(id);
  };

  // ── Allowed in this chat ──
  const sid = await chat('Clean up the garden photos');
  await menu();
  await optionsPage(p, 'permission');
  check(!(await p.eval(`document.querySelector('${MENU}').innerText.includes('Allowed in this chat')`)), 'with nothing allowed the permissions say nothing of it');
  await shut();
  await allow(sid);
  await menu();
  await optionsPage(p, 'permission');
  check((await rows()).join() === 'Project folder deletes' && await p.eval(`document.querySelector('${MENU} .menu-heading')?.textContent === 'Allowed in this chat'`), 'what was allowed stands below the modes in the words its button had', await rows());
  await p.click(`${MENU} .opt-allowed .menu-item`);
  await sleep(150);
  const full = (await rows())[0];
  check(/Covers deleting folders in this project\./.test(full), 'pressed, it says all it covers', full);

  // A helper's own is under the chat it works for, and says whose it is. Another device sees both at once.
  const helper = { ...(await info(sid)), id: 'ses_rules_helper', title: 'Look through 2019', kind: 'subagent', parent_id: sid, allowed: [{ id: 'h1', words: 'project code', covers: 'every command that runs code from this project' }] };
  // (A branch of the chat has its own permissions, in its own menu.)
  const branch = { ...helper, id: 'ses_rules_branch', title: 'Branch', kind: 'chat' };
  await mock('/__mock/chats', [{ info: helper, entries: [] }, { info: branch, entries: [] }]);
  check(await yes(p, `document.querySelectorAll('${MENU} .opt-allowed').length === 2`), "a helper's own is in the list of the chat it works for", await rows());
  check(/For the helper “Look through 2019”/.test((await rows())[1]) && /Covers/.test((await rows())[0]), '…under its name, and the open one stays open', await rows());

  for (const [name, w, h, touch] of SIZES) {
    await shut();
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await sleep(300);
    await menu();
    await optionsPage(p, 'permission');
    await p.click(`${MENU} .opt-allowed .menu-item`);
    await sleep(300);
    for (const theme of ['dark', 'light']) {
      await p.theme(theme);
      await sleep(150);
      await p.shot(`${SHOTS}/rules-allowed-${name}-${theme}.png`);
    }
    const at = await p.eval(`(() => { const m = document.querySelector('${MENU}').closest('.popover'), x = [...m.querySelectorAll('.opt-allowed > .icon-btn')].map((e) => e.getBoundingClientRect());
      return { wide: m.scrollWidth <= m.clientWidth + 1 && x.every((r) => r.right <= innerWidth), high: x.every((r) => r.height >= ${touch ? 40 : 26}) }; })()`);
    check(at.wide && at.high, `${name}: every line and its X fit`, at);
  }

  // Taken back on another device it goes here at once, and here by its X.
  const id = (await info(sid)).allowed[0].id;
  await ws.rpc('take_back', { session_id: sid, id });
  check(await yes(p, `document.querySelectorAll('${MENU} .opt-allowed').length === 1`), 'taken back on another device, it goes here too', await rows());
  await p.click(`${MENU} .opt-allowed > .icon-btn`);
  check(await yes(p, `!document.querySelector('${MENU} .opt-allowed') && !document.querySelector('${MENU} .menu-heading')`), 'the X takes back the last one, and nothing is left of the list', await rows());
  check(await p.eval(`document.querySelector('${MENU}').contains(document.activeElement)`), 'the keyboard stays in the menu');
  await shut();
  await say(sid, 'delete the old previews please');
  check(await yes(p, `document.querySelector('${CARD}')`, 15000), 'the next time it asks again');
  await p.click(`${CARD} [data-answer="allow_session"]`);
  await rest(sid);

  // A stricter mode ends it for good.
  const pick = async (label) => { await menu(); await optionsPage(p, 'permission'); await p.clickText(`${MENU} [role=radio] .menu-label`, label); await sleep(400); };
  const signs = () => p.eval(`[...document.querySelectorAll('${PANE} .pane-head :is(.perm-sign, .title-perm, .yolo-badge, .title-yolo)')].filter((e) => { const r = e.getBoundingClientRect(), line = e.closest('.title-room')?.getBoundingClientRect(); return r.height && (!line || r.top < line.bottom - 2); }).map((e) => e.className.baseVal ?? e.className)`);
  check(!(await signs()).length, 'on Default the head says nothing of it', await signs());
  await pick('Ask me');
  check(!(await rows()).length && !(await info(sid)).allowed, '"Ask me" ends everything that was allowed', await rows());
  await shut();
  check((await signs()).join().includes('perm-sign'), 'its sign is in the head', await signs());
  await p.click(`${PANE} .perm-sign`);
  check(await yes(p, `document.querySelector('${MENU} [role=radio][aria-checked=true] .menu-label')?.textContent === 'Ask me'`), 'pressed, it opens the permissions');
  await p.clickText(`${MENU} [role=radio] .menu-label`, 'Default');
  await sleep(400);
  check(!(await rows()).length, 'back on Default nothing comes back', await rows());
  await shut();
  check(!(await signs()).length, '…and the sign is gone', await signs());

  // Everywhere there is room for it: after the name, which never gives way.
  for (const [mode, label] of [['read_only', 'Read-only'], ['ask', 'Ask me']]) {
    await ws.rpc('update_session', { session_id: sid, permission: mode });
    for (const [name, w, h, touch] of SIZES) {
      await p.viewport(w, h, touch, touch ? 2 : 1);
      for (const [title, shown] of [['Garden', true], ['Clean up the garden photos and sort them by year, month and place', name === 'computer' || name === 'tablet']]) {
        await ws.rpc('update_session', { session_id: sid, title });
        await sleep(350);
        const got = await signs();
        check(shown ? got.length === 1 : got.length <= 1, `${name}: ${label} has its sign${shown ? '' : ' where the name leaves room'}`, got);
        const cut = await p.eval(`(() => { const t = document.querySelector('${PANE} .title-text'); return t.scrollWidth > t.clientWidth; })()`);
        if (!shown) check(!(cut && got.some((c) => c.includes('title-perm'))), `${name}: a long name isn't cut for it`, { cut, got });
        const fits = await p.eval(`(() => { const h = document.querySelector('${PANE} .pane-head'); return h.scrollWidth <= h.clientWidth + 1 && [...h.querySelectorAll('button')].filter((b) => b.offsetWidth).every((b) => b.getBoundingClientRect().right <= innerWidth + 1); })()`);
        check(fits, `${name}: the head's buttons all stay in it`);
        if (title === 'Garden') for (const theme of ['dark', 'light']) { await p.theme(theme); await sleep(120); await p.shot(`${SHOTS}/rules-sign-${mode}-${name}-${theme}.png`); }
      }
    }
  }
  await p.viewport(412, 915, true, 2);
  await ws.rpc('update_session', { session_id: sid, title: 'Garden' });
  await sleep(300);
  await p.click(`${PANE} .title-perm`);
  check(await yes(p, `document.querySelector('${MENU} .perm-seg')`), 'on a phone the sign opens the permissions too');
  await shut();
  await ws.rpc('update_session', { session_id: sid, permission: 'default' });

  // ── one schedule that was allowed, in a tile low on the screen: its menu opens upwards ──
  await p.viewport(1440, 900, false, 1);
  await p.theme('dark');
  const frost = { ...(await info(sid)), id: 'ses_rules_frost', title: 'Frost', allowed: [{ id: 'f1', words: '0 18 * * * · Frost check', covers: 'exactly this and nothing else', asked: '0 18 * * * · Frost check' }] };
  await mock('/__mock/chats', [{ info: frost, entries: [] }]);
  await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession('${frost.id}', { zone: 'bottom' }))`);
  await sleep(500);
  await menu();
  await optionsPage(p, 'permission');
  const [listed] = await rows();
  check(listed === 'Every day at 6:00 PM · Frost check', 'a schedule is listed by when it comes and its name, as on its card', listed);
  for (const theme of ['dark', 'light']) { await p.theme(theme); await sleep(120); await p.shot(`${SHOTS}/rules-schedule-${theme}.png`); }
  await p.click(`${MENU} .opt-allowed .menu-item`);
  await sleep(150);
  const opened = (await rows())[0].replace(/\s+/g, ' ');
  check(opened === 'Every day at 6:00 PM · Frost check Covers exactly this and nothing else.', 'pressed, one exact thing says what it covers, and its own words once', opened);
  await p.click(`${MENU} .opt-allowed .menu-item`);
  await sleep(150);
  const places = () => p.eval(`[...document.querySelectorAll('${MENU} [role=radio]')].map((e) => Math.round(e.getBoundingClientRect().top)).join()`);
  const stood = await places();
  const x = await p.eval(`(() => { const r = document.querySelector('${MENU} .opt-allowed > .icon-btn').getBoundingClientRect(); return { at: [r.x + r.width / 2, r.y + r.height / 2], up: r.bottom < document.querySelector('${PANE} .opts-btn').getBoundingClientRect().top }; })()`);
  await p.mouse(...x.at);
  await yes(p, `!document.querySelector('${MENU} .opt-allowed')`);
  await sleep(300);
  await p.mouse(...x.at);
  await sleep(400);
  const now = { places: await places(), mode: (await info(frost.id)).permission, allowed: (await info(frost.id)).allowed };
  check(x.up && now.places === stood && now.mode === 'default' && !now.allowed, 'its X, pressed a second time at the same place, does nothing: no mode comes under the pointer', { x, stood, now });
  await p.shot(`${SHOTS}/rules-schedule-gone-light.png`);
  await shut();
  await p.eval(`__mod('lib/workspace.ts').then(m => m.closePane(m.workspace.focused()))`);
  await sleep(300);

  // ── a card that was answered elsewhere ──
  await p.viewport(1440, 900, false, 1);
  await p.theme('dark');
  for (const [first, then, words] of [['deny', 'allow', 'Already denied on Kitchen laptop.'], ['allow', 'deny', 'Already allowed on Kitchen laptop.']]) {
    await say(sid, 'delete the old previews please');
    await p.waitFor(`document.querySelector('${CARD}')`, 15000);
    const waiting = (await ws.rpc('get_session', { session_id: sid })).result.approvals[0];
    await ws.rpc('respond_approval', { session_id: sid, request_id: waiting.id, decision: first });
    await p.waitFor(`!document.querySelector('${CARD}')`, 5000);
    // The word that it is settled is still on its way here.
    await p.eval(`__mod('lib/store.ts').then(m => m.applyEvent(${JSON.stringify({ type: 'approval_requested', session_id: sid, request: waiting })}))`);
    await p.waitFor(`document.querySelector('${CARD}')`, 5000);
    await sleep(400);
    await p.click(`${CARD} [data-answer="${then}"]`);
    check(await yes(p, `[...document.querySelectorAll('.toast')].some((e) => e.innerText.includes(${JSON.stringify(words)}))`), `a card that comes too late says who decided what: “${words}”`, await p.eval(`[...document.querySelectorAll('.toast')].map((e) => e.innerText)`));
    check(!(await p.eval(`!!document.querySelector('${CARD} [role=alert]')`)), '…and not that the answer failed');
    await p.eval(`__mod('lib/store.ts').then(m => m.applyEvent(${JSON.stringify({ type: 'approval_resolved', session_id: sid, request_id: waiting.id, decision: first })}))`);
    await rest(sid);
  }

  // ── the goal ──
  const command = async (text) => { await p.eval(`document.querySelector('${PANE} .composer textarea').focus()`); await p.type(text); await sleep(150); await p.key('Enter', 'Enter', 0, 13); };
  await p.eval(`__mod('lib/workspace.ts').then(m => m.newChat())`);
  await sleep(500);
  await command('/goal Label all garden photos');
  check(await yes(p, `document.querySelector('${PANE} .bubble:has(.msg-goal)')?.innerText.trim() === 'Goal\\nLabel all garden photos'`), 'in a new chat /goal starts it: the goal stands there as the first message', await p.eval(`document.querySelector('${PANE}').innerText`));
  await yes(p, `__mod('lib/workspace.ts').then(m => !!m.paneSession(m.workspace.focused())?.info.task?.goal)`);
  const gid = await p.eval(`__mod('lib/workspace.ts').then(m => m.paneSession(m.workspace.focused())?.info.id)`);
  check(gid && (await info(gid)).entries !== 0 && (await info(gid)).task?.goal === 'Label all garden photos', 'the chat has it as its goal');
  await rest(gid);
  check((await ws.rpc('get_session', { session_id: gid })).result.entries.some((e) => e.kind === 'assistant'), 'and its agent went to work');
  check(await p.eval(`document.querySelectorAll('${PANE} .bubble').length`) === 1, 'it stands there once');
  const line = () => p.eval(`[document.querySelector('${PANE} .pane-head .state-line'), document.querySelector('.srow.active .state-line')].map((e) => e?.innerText.replace(/\\s+/g, ' ').replace(/ ?\\d+m$/, '').trim() ?? '')`);
  await yes(p, `document.querySelector('${PANE} .pane-head .state-words')?.textContent === 'Goal not reached yet'`);
  check((await line()).every((l) => l === 'Goal not reached yet'), 'at rest the list and the head say that it is not reached', await line());
  const steps = (settled) => ({ ...emptyTask, goal: 'Label all garden photos', plan: Array.from({ length: 5 }, (_, i) => ({ text: `Year ${2019 + i}`, status: i < settled ? 'done' : 'pending' })) });
  const emptyTask = (await info(gid)).task;
  const tell = async (settled) => { const now = await info(gid); await mock('/__mock/chats', [{ info: { ...now, revision: (now.revision ?? 0) + 1, task: steps(settled), now: { goal: { reached: settled === 5, steps: [settled, 5] } } }, entries: (await ws.rpc('get_session', { session_id: gid })).result.entries }]); };
  await tell(2);
  check(await yes(p, `document.querySelector('${PANE} .pane-head .state-more')?.textContent === '2 of 5'`), 'with a plan it says how far', await line());
  for (const [name, w, h, touch] of SIZES) for (const theme of ['dark', 'light']) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await p.theme(theme);
    await sleep(250);
    await p.shot(`${SHOTS}/rules-goal-${name}-${theme}.png`);
  }
  await p.viewport(1440, 900, false, 1);
  await p.theme('dark');
  await menu();
  await p.clickText(`${MENU} .menu-label`, 'Goal');
  check(await yes(p, `document.querySelector('${PANE} .goal-details')`), 'the chat\'s menu opens the goal');
  if (await p.eval(`!document.querySelector('${PANE} .goal-actions')`)) await p.click(`${PANE} .goal-summary`);
  check(await yes(p, `document.querySelector('${PANE} .goal-actions button')?.textContent === 'End this goal'`), '…with "End this goal" in it');
  await tell(5);
  check(await yes(p, `document.querySelector('${PANE} .pane-head .state-words')?.textContent === 'Goal reached'`), 'reached, it says so', await line());
  check(!p.errors.length, 'no page errors', p.errors);
  await p.close();
  ws.close();
  finish();
});
