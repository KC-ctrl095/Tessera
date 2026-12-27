// "Edit" on a message that was sent: its words come into the message box and nothing else happens, whatever comes
// next: another thought, a reload, another device. Sent, it takes the place of the old one in one request; refused,
// everything is as it was. Where files changed since, that is asked at Send.
import { SHOTS, check, device, finish, menuPick, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused', HEALTH = 'ses_7d3a91e5c4b2'; // "Add a /healthz endpoint": files changed there
const box = (p) => p.eval(`document.querySelector('${pane} .composer textarea').value`);
const bar = (p) => p.eval(`document.querySelector('${pane} .editing')?.innerText.trim() ?? null`);
const mine = (p) => p.eval(`[...document.querySelectorAll('${pane} .msg-user .bubble')].map((b) => b.innerText.trim())`);
/** The rows that are dimmed, and whether they are the last ones. */
const goes = (p) => p.eval(`(() => { const rows = [...document.querySelectorAll('${pane} .transcript .item:not(.unsent)')], at = rows.findIndex((r) => r.classList.contains('goes'));
  return at < 0 ? 0 : rows.slice(at).every((r) => r.classList.contains('goes') && +getComputedStyle(r).opacity < 0.6) ? rows.length - at : -1; })()`);
const files = (p) => p.eval(`[...document.querySelectorAll('${pane} .composer :is(.file-chip-name, .attachment-view)')].map((e) => e.textContent.trim() || 'picture')`);
const toasts = (p) => p.eval(`[...document.querySelectorAll('.toast')].map((t) => t.innerText.replace(/\\s+/g, ' ').trim())`);
const msg = (words) => `[...document.querySelectorAll('${pane} .msg-user')].find((m) => m.textContent.includes(${JSON.stringify(words)}))`;
/** The changes this device asked for since the last look. */
const asked = async () => (await (await fetch(`${process.env.MOCK ?? 'http://127.0.0.1:7891'}/__mock/requests`)).json()).filter((r) => ['edit_message', 'rewind', 'send', 'update_session', 'abort', 'abort_all', 'abort_turn'].includes(r.method));

async function edit(p, words, touch = false) {
  await p.waitFor(msg(words), 8000);
  // (As a person scrolls: else the chat goes on following its end.)
  const show = async () => {
    await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...(await p.eval(`(() => { const r = document.querySelector('${pane} .transcript').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`)), deltaX: 0, deltaY: -30 });
    await sleep(100);
    await p.eval(`${msg(words)}.scrollIntoView({ block: 'center' })`);
  };
  await show();
  await sleep(300);
  if (touch) {
    // (On its words: a file with them has a menu of its own.)
    const where = () => p.eval(`(() => { const r = [...${msg(words)}.querySelectorAll('.bubble, .bubble *')].filter((e) => e.textContent.includes(${JSON.stringify(words)})).at(-1).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    // (What the answer begins with moves it once more.)
    let at = await where();
    for (let same = 0, i = 0; same < 4 && i < 60; i++) { await sleep(100); let now = await where(); if (now.y < 60 || now.y > 700) { await show(); now = { y: NaN }; } same = now.y === at.y ? same + 1 : 0; at = now; }
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await sleep(650);
    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else await p.eval(`${msg(words)}.querySelector('.msg-more').click()`);
  await p.waitFor(`document.querySelector('.menu-pop .menu-item')`, 4000);
  await sleep(250);
  await menuPick(p, 'Edit', touch);
  await p.waitFor(`document.querySelector('${pane} .editing')`, 5000);
  await sleep(300);
}
const open = (p, id) => p.eval(`__mod('lib/workspace.ts').then((w) => w.openSession(${JSON.stringify(id)}, { pane: w.workspace.focused() }))`);
const change = (p, words) => p.eval(`(() => { const t = document.querySelector('${pane} .composer textarea'); t.focus(); t.value = ${JSON.stringify(words)}; t.dispatchEvent(new InputEvent('input', { bubbles: true })); })()`);
const send = (p) => p.click(`${pane} .composer [aria-label="Send"]`);
const idle = (p) => p.waitFor(`!document.querySelector('${pane} .composer.busy')`, 30000);

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  await mock('/__mock/edits?mode=new');
  const other = await wsClient('Laptop');
  const garden = async (title = 'Garden') => (await other.rpc('mock_session', { title, entries: [
    { kind: 'user', text: 'What grows in shade?' }, { kind: 'assistant', text: 'Ferns and hostas.' },
    { kind: 'user', text: 'And in full sun?' }, { kind: 'assistant', text: 'Lavender and thyme.' },
    { kind: 'user', text: 'How often do I water?' }, { kind: 'assistant', text: 'Twice a week.' },
  ] })).result.id;
  const said = async (id) => (await other.rpc('get_session', { session_id: id })).result.entries.filter((e) => e.kind === 'user' && !e.author).map((e) => e.content.map((c) => c.text ?? c.type).join(' '));
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, 'Desk');

  // ── nothing happens before Send ──
  const a = await garden();
  await open(p, a);
  await p.waitFor(msg('full sun'), 8000);
  await change(p, 'half a thought');
  let before = (await asked()).length;
  await edit(p, 'full sun');
  check(await box(p) === 'And in full sun?' && await bar(p) === 'Editing', 'Edit: the words are in the message box, and it says so', { box: await box(p), bar: await bar(p) });
  check((await mine(p)).length === 3 && await goes(p) >= 3, 'the message and all after it stand there, dimmed', { mine: await mine(p), goes: await goes(p) });
  check((await asked()).length === before && (await said(a)).length === 3, 'nothing was asked of the server');
  await p.shot(`${SHOTS}/edit-desktop-dark.png`);
  await p.click(`${pane} .editing button`);
  await sleep(250);
  check(await box(p) === 'half a thought' && await bar(p) === null && await goes(p) === 0, 'the X brings back exactly what was there, the half thought too', { box: await box(p) });
  await edit(p, 'full sun');
  await change(p, 'And in half shade?');
  await edit(p, 'How often');
  check(await box(p) === 'How often do I water?', 'Edit on another message: that one instead', await box(p));
  await p.key('Escape', 'Escape', 0, 27);
  await sleep(250);
  check(await box(p) === 'half a thought' && await bar(p) === null, 'Escape leads back to what was there first', await box(p));

  // ── a reload in the middle ──
  await edit(p, 'full sun');
  await change(p, 'And in half shade?');
  await sleep(700);
  await p.reload(500);
  await p.waitFor(`document.querySelector('${pane} .composer textarea') && __mod('lib/store.ts').then((m) => m.state.ready)`, 20000);
  await p.waitFor(`document.querySelector('${pane} .editing') && ${msg('full sun')}`, 20000);
  await sleep(500);
  check(await box(p) === 'And in half shade?' && await goes(p) >= 3 && (await said(a)).length === 3, 'after a reload it is still being changed, and nothing has happened', { box: await box(p), goes: await goes(p) });

  // ── sent: one request, no Undo, one line that leads to what was ──
  before = (await asked()).length;
  await send(p);
  await p.waitFor(`${msg('half shade')} && !${msg('full sun')}`, 8000);
  await idle(p);
  await sleep(400);
  const now = await said(a), did = (await asked()).slice(before).map((r) => r.method);
  check(now.join() === 'What grows in shade?,And in half shade?' && (await mine(p)).join() === now.join(), 'sent: it has taken the place of the old one, here and on the server', { now, mine: await mine(p) });
  check(did.join() === 'rewind,edit_message', 'one look at the files, one request for all of it', did);
  check(await bar(p) === null && await box(p) === 'half a thought' && await goes(p) === 0, 'the half thought is in the box again', await box(p));
  const told = (await toasts(p)).find((t) => /earlier version/.test(t));
  check(/^The earlier version is in the archive Open/.test(told ?? '') && !/Undo/.test(told), 'one line says where the earlier version is, with no Undo', await toasts(p));
  await p.shot(`${SHOTS}/edit-sent-dark.png`);
  await p.clickText('.toast .btn', 'Open');
  await p.waitFor(`${msg('How often')}`, 8000);
  check((await mine(p)).length === 3, 'Open: the whole chat as it was');
  await p.eval(`__mod('lib/workspace.ts').then((m) => m.closePane(m.workspace.focused()))`);
  await sleep(400);

  // ── refused: all is as it was ──
  const b = await garden('Refused');
  await open(p, b);
  await edit(p, 'full sun');
  await change(p, 'And on the roof?');
  await mock('/__mock/edits?mode=fail');
  await send(p);
  await p.waitFor(`document.querySelector('${pane} .msg-why')`, 8000);
  await sleep(400);
  check((await mine(p)).join('|') === 'What grows in shade?|And in full sun?|How often do I water?|And on the roof?' && (await said(b)).length === 3 && await p.eval(`!document.querySelector('${pane} .item.leaving')`),
    'refused: the chat is whole, and the message says why under it', await mine(p));
  await p.shot(`${SHOTS}/edit-refused-dark.png`);
  await mock('/__mock/edits?mode=new');
  await p.clickText(`${pane} .msg-do`, 'Retry');
  await p.waitFor(`!${msg('full sun')}`, 8000);
  await idle(p);
  check((await said(b)).join() === 'What grows in shade?,And on the roof?', 'Retry: now it takes the place', await said(b));

  // ── while the agent works ──
  const c = await garden('Busy');
  await open(p, c);
  await p.waitFor(msg('full sun'), 8000);
  await other.rpc('send', { session_id: c, content: [{ type: 'text', text: 'stream a long answer please' }], delivery: 'auto' });
  await p.waitFor(`document.querySelector('${pane} .composer.busy')`, 6000);
  await edit(p, 'full sun');
  check(await bar(p) === 'Editing. Sending it stops the agent' && await p.eval(`!document.querySelector('${pane} [aria-label="Queue after this turn"]')`), 'while the agent works Edit works too, and it says what Send does', await bar(p));
  await p.shot(`${SHOTS}/edit-busy-dark.png`);
  await change(p, 'And in a pot?');
  await send(p);
  await p.waitFor(`${msg('in a pot')} && !${msg('stream a long')}`, 10000);
  await idle(p);
  check((await said(c)).join() === 'What grows in shade?,And in a pot?', 'sent: the agent has stopped and answers the changed one', await said(c));

  // ── another device goes back meanwhile ──
  const d = await garden('Two devices');
  await open(p, d);
  await edit(p, 'How often');
  await change(p, 'How often in summer?');
  await other.rpc('rewind', { session_id: d, to_seq: 2, files: false, conversation: true, dry_run: false });
  await p.waitFor(`!document.querySelector('${pane} .editing')`, 8000);
  check(await box(p) === 'How often in summer?', 'the message went on another device: the words stay, as a new message', await box(p));
  await change(p, '');

  // ── files changed since ──
  const own = (await other.rpc('fork_session', { session_id: HEALTH })).result.id;
  await open(p, HEALTH);
  await edit(p, 'readiness probe');
  await change(p, 'Add a liveness probe instead');
  before = (await said(HEALTH)).length;
  await send(p);
  await p.waitFor(`document.querySelector('.rewind-dialog .rewind-group')`, 8000);
  await sleep(400);
  const dialog = await p.eval(`(() => { const d = document.querySelector('.rewind-dialog'); return { title: d.querySelector('.modal-title, h2')?.textContent, buttons: [...d.querySelectorAll('.rewind-foot button')].map((b) => b.textContent), files: d.querySelectorAll('.rewind-file').length }; })()`);
  check(dialog.title === 'The agent changed 2 files since' && dialog.buttons.join() === 'Undo the changes,Keep the changes' && dialog.files >= 2, 'Send asks what becomes of the files the agent changed since', dialog);
  await p.shot(`${SHOTS}/edit-files-dark.png`);
  await p.key('Escape', 'Escape', 0, 27);
  await sleep(400);
  check(await box(p) === 'Add a liveness probe instead' && await bar(p) === 'Editing' && (await said(HEALTH)).length === before, 'left without an answer, nothing is sent', await box(p));
  await send(p);
  await p.waitFor(`document.querySelector('.rewind-dialog .rewind-group')`, 8000);
  await sleep(300);
  await p.clickText('.rewind-foot button', 'Undo the changes');
  await p.waitFor(`${msg('liveness')} && !${msg('readiness probe')}`, 8000);
  await sleep(500);
  check((await toasts(p)).some((t) => /^1 file restored · 1 new file removed · the earlier version is in the archive/.test(t)), 'sent: the files are back, and one line says so', await toasts(p));
  await idle(p);

  // ── somebody writes in one of them while that is asked ──
  await open(p, own);
  await edit(p, 'readiness probe');
  await change(p, 'Add a liveness probe instead');
  await send(p);
  await p.waitFor(`document.querySelector('.rewind-dialog .rewind-group')`, 8000);
  await sleep(300);
  await other.rpc('mock_by_hand', { session_id: own, path: 'crates/server/src/router.rs' });
  await p.clickText('.rewind-foot button', 'Undo the changes');
  await p.waitFor(`${msg('liveness')} && !${msg('readiness probe')}`, 8000);
  await sleep(500);
  check((await toasts(p)).some((t) => /^router\.rs stays as it is: changed meanwhile, by a command or by hand · 1 new file removed · the earlier version is in the archive/.test(t)), 'that one stays, and the line says which and why', await toasts(p));
  await p.shot(`${SHOTS}/edit-files-by-hand-dark.png`);
  await idle(p);

  // ── a goal is a message too: changed, it is the goal ──
  {
    const g = (await other.rpc('mock_session', { title: 'Goal', entries: [{ kind: 'user', text: '[The user set the goal for this session]\nPlant the beds' }, { kind: 'assistant', text: 'I begin with the beds.' }] })).result.id;
    await open(p, g);
    await edit(p, 'Plant the beds');
    check(await box(p) === '/goal Plant the beds', 'a goal comes back as it was typed', await box(p));
    await change(p, '/goal Plant the beds and the pots');
    await send(p);
    await p.waitFor(msg('and the pots'), 8000);
    let info = {};
    for (let i = 0; i < 60 && !/pots/.test(info.task?.goal ?? ''); i++) { await sleep(100); info = (await other.rpc('get_session', { session_id: g })).result.info; }
    check(info.task?.goal === 'Plant the beds and the pots' && (await said(g)).length === 1, 'changed, it is the goal of the chat, once', { goal: info.task?.goal, said: await said(g) });
    await idle(p);
  }

  // ── a server from before: two steps, the same for the person ──
  await mock('/__mock/edits?mode=old');
  await p.reload(500);
  await p.waitFor(`document.querySelector('${pane} .composer textarea') && __mod('lib/store.ts').then((m) => m.state.ready)`, 20000);
  const e = await garden('Older server');
  await open(p, e);
  await edit(p, 'full sun');
  await change(p, 'And under a tree?');
  await send(p);
  await p.waitFor(`${msg('under a tree')} && !${msg('full sun')}`, 8000);
  await idle(p);
  check((await said(e)).join() === 'What grows in shade?,And under a tree?', 'an older server gets there in two steps', await said(e));
  await mock('/__mock/edits?mode=new');
  console.log('errors', p.errors);
  await p.close();

  // ── a file and a picture come along; small and large screens, by touch ──
  for (const [w, h, touch, theme] of [[344, 882, true, 'dark'], [344, 882, true, 'light'], [412, 915, true, 'dark'], [693, 769, true, 'dark'], [1316, 822, true, 'light']]) {
    await mock('/__mock/mosaics/reset');
    const q = await device();
    await q.viewport(w, h, touch, 2);
    await signIn(q, `Touch ${w}`);
    await q.theme(theme);
    const id = await garden(`At ${w}`);
    await other.rpc('send', { session_id: id, content: [{ type: 'text', text: 'What is on this list?' }], attachments: [{ name: 'plan.pdf', mime: 'application/pdf', data: 'JVBERi0xLjQK' }], delivery: 'auto' });
    await open(q, id);
    await q.waitFor(`document.querySelector('${pane} .turn-foot') && [...document.querySelectorAll('${pane} .item')].some((i) => /Got your attachment/.test(i.textContent))`, 20000);
    // (At the small size while the answer is still being written: its rows are drawn by another part.)
    if (w !== 344) {
      for (let i = 0; i < 200 && (await other.rpc('get_session', { session_id: id })).result.info.status !== 'idle'; i++) await sleep(100);
      await sleep(800);
    }
    await edit(q, 'on this list', true);
    check((await files(q)).join() === 'plan.pdf' && await box(q) === 'What is on this list?', `${w} ${theme}: its file comes along`, { files: await files(q), box: await box(q) });
    const fits = await q.eval(`(() => { const b = document.querySelector('${pane} .editing').getBoundingClientRect(), x = document.querySelector('${pane} .editing button').getBoundingClientRect(); return { inside: b.left >= 0 && b.right <= innerWidth, x: Math.min(x.width, x.height) }; })()`);
    check(await goes(q) >= 2, `${w} ${theme}: an answer that was just written is dimmed as well`, await q.eval(`[...document.querySelectorAll('${pane} .transcript .item')].slice(9).map((r) => [r.className, r.dataset.key, getComputedStyle(r).opacity, r.textContent.slice(0, 20)].join(' | '))`));
    check(fits.inside && fits.x >= 36, `${w} ${theme}: the line fits, and its X can be hit`, fits);
    await q.shot(`${SHOTS}/edit-${w}-${theme}.png`);
    await change(q, 'What is missing on this list?');
    await send(q);
    await q.waitFor(msg('missing on this list'), 8000);
    // (It stands in the chat at once: the server has it a moment later.)
    let last = '';
    for (let i = 0; i < 80 && !/missing/.test(last); i++) { await sleep(100); last = (await said(id)).at(-1); }
    await idle(q);
    check(/What is missing on this list\?.*plan\.pdf/s.test(last), `${w} ${theme}: it is sent with the changed message`, last);
    await q.close();
  }
  other.close();
  finish();
});
