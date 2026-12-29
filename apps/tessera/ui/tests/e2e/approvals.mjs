// The card a call waits behind for the person's yes: what it says, where everything stands, that nothing on it
// moves, its keys, and what is said once it was answered. On a computer and a phone, folded and unfolded.
import { SHOTS, check, device, finish, mock, run, signIn, sleep, unfold, wsClient } from './cdp.mjs';

const CARD = '.pane.focused .approval';
/** Where each part of the card starts and ends; `all`: within the card, wherever the chat stands. */
const parts = (p) => p.eval(`(() => {
  const card = document.querySelector('${CARD}'), box = card.getBoundingClientRect();
  const text = (el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getClientRects()[0]; };
  const at = (r, o = { left: 0, top: 0 }) => [r.left - o.left, r.top - o.top, r.right - o.left, r.bottom - o.top].map((n) => Math.round(n * 2) / 2);
  const answers = [...card.querySelectorAll('[data-answer]')];
  // The shield's drawing begins two pixels inside its box.
  return {
    card: at(box), title: card.querySelector('.need-title').innerText, own: card.innerText,
    left: [card.querySelector('.need-title .icon').getBoundingClientRect().left + 2, text(card.querySelector('.need-exact')).left, text(card.querySelector('.need-why')).left, answers[0].getBoundingClientRect().left].map((n) => Math.round(n - box.left)),
    exact: card.querySelector('.need-exact').textContent, why: card.querySelector('.need-why').innerText,
    all: [...card.querySelectorAll('.need-title, .need-exact, .need-why, .need-actions, .need-actions .btn')].filter((e) => !e.closest('.need-more')).map((e) => at(e.getBoundingClientRect(), box)).join(' | '),
    answers: answers.map((b) => ({ words: b.innerText.trim(), h: b.offsetHeight, off: b.disabled || b.ariaDisabled === 'true' })),
    seen: [card.querySelector('.need-exact'), ...answers].every((e) => { const r = e.getBoundingClientRect(), view = card.closest('.transcript').getBoundingClientRect(); return r.top >= view.top - 1 && r.bottom <= view.bottom + 1; }),
    wide: card.scrollWidth <= card.clientWidth && document.documentElement.scrollWidth <= innerWidth,
  };
})()`);

run(async () => {
  await mock('/__mock/reset');
  const ws = await wsClient('approval checks');
  const p = await device();
  await signIn(p, 'Approvals');
  const open = (id) => p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(id)}, { pane: m.workspace.focused() }))`);
  const chat = async (title, text, permission, cwd) => {
    const id = (await ws.rpc('create_session', { title, cwd })).result.id;
    if (permission) await ws.rpc('update_session', { session_id: id, permission });
    await open(id);
    await sleep(300);
    if (text) await ws.rpc('send', { session_id: id, content: [{ type: 'text', text }] });
    return id;
  };
  /** Where the sidebar's sections end: the chats begin right below. */
  const tabs = () => p.eval(`document.querySelector('.sb-tabs')?.getBoundingClientRect().bottom ?? 0`);

  for (const [name, w, h, touch] of [['computer', 1440, 900, false], ['cover', 344, 882, true], ['fold', 693, 769, true]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    for (const theme of ['dark', 'light']) {
      const at = `${name}/${theme}`;
      await p.theme(theme);
      const above = await tabs();
      const sid = await chat(`Clean up ${at}`, 'delete the old previews please');
      await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
      await sleep(400);
      if (!touch) {
        const list = [await tabs(), await p.eval(`document.querySelectorAll('.sidebar .srow .sq-approval').length`)];
        // (Its tab has a sign of its own only while another list is open.)
        await p.click('.sidebar .sb-tab[id$="-bots"]');
        const beside = [await tabs(), await p.eval(`document.querySelectorAll('.sb-tabs .sb-tab[id$="-chats"] .sq-approval').length`)];
        await p.click('.sidebar .sb-tab[id$="-chats"]');
        check(above > 0 && list[0] === above && list[1] && beside[0] === above && beside[1] === 1, `${at}: the chats beside it stay where they are when the sign of a waiting one appears`, { above, list, beside });
      }
      await p.shot(`${SHOTS}/approval-${name}-${theme}.png`);
      const a = await parts(p);
      check(!/approval needed|bash|session/i.test(a.own), `${at}: nothing on it is written for engineers`, a.own);
      check(a.exact.includes('previews') && a.why.length > 0 && a.seen, `${at}: the command in full, why it asks, and all three answers are in view`, a);
      check(new Set(a.left).size === 1, `${at}: everything starts on one left edge`, a.left);
      check(a.answers.map((b) => b.words).join() === 'Allow once,Allow project folder deletes in this chat,Deny' && new Set(a.answers.map((b) => b.h)).size === 1 && a.answers[0].h >= (touch ? 44 : 28), `${at}: three answers of one height`, a.answers);
      check(a.wide, `${at}: nothing is cut off at the side`);

      // Details opens below: what stands above it stays where it is.
      await p.click(`${CARD} .need-details`);
      await p.waitFor(`document.querySelector('${CARD} .need-more')`);
      await sleep(250);
      const b = await parts(p);
      check(a.all === b.all, `${at}: opening Details moves nothing above it`, { a: a.all, b: b.all });
      check(/can't be brought back/.test(b.own) && /Allowed in this chat, that covers deleting folders in this project\./.test(b.own), `${at}: Details say what stands behind it and what the chat's yes covers`, b.own);
      await p.shot(`${SHOTS}/approval-${name}-${theme}-details.png`);

      // Sent again after a quarter of an hour: the same card, open as it was, with one answer switched off.
      await p.eval(`window.cardThen = document.querySelector('${CARD}')`);
      const waiting = (await ws.rpc('get_session', { session_id: sid })).result.approvals[0];
      await p.eval(`__mod('lib/store.ts').then(m => m.applyEvent(${JSON.stringify({ type: 'approval_requested', session_id: sid, request: { ...waiting, once: true, covers: undefined } })}))`);
      await p.waitFor(`document.querySelector('${CARD} [data-answer="allow_session"]').ariaDisabled === 'true'`, 5000);
      const c = await parts(p);
      check(b.all === c.all && await p.eval(`window.cardThen === document.querySelector('${CARD}') && !!document.querySelector('${CARD} .need-more')`), `${at}: nothing on the card moved, and it wasn't built anew`, { b: b.all, c: c.all });

      await p.click(`${CARD} [data-answer="deny"]`);
      await p.waitFor(`!document.querySelector('.approval') && document.querySelector('.pane.focused .turn-fold-head')`, 15000);
      await p.waitFor(`document.body.textContent.includes('Understood: I left')`, 15000);
      const line = await p.eval(`document.querySelector('.pane.focused .turn-fold-head').innerText`);
      await unfold(p, '.pane.focused', { groups: true });
      await sleep(300);
      const after = await p.eval(`document.querySelector('.pane.focused .transcript').innerText`);
      check(/You said no/.test(after) && !/failed/i.test(after + line) && !after.includes('The user declined'), `${at}: a no is told as "You said no", not as a failure or an error for the agent`, { line, after });
      await p.shot(`${SHOTS}/approval-${name}-${theme}-denied.png`);
    }
  }

  // It begins with what happens, in the server's words. The command stays whole below, then what the agent calls it.
  for (const [name, w, h, touch] of [['computer', 1536, 864, false], ['cover', 344, 882, true], ['phone', 412, 915, true], ['fold', 769, 693, true], ['tablet', 822, 1316, true], ['tablet wide', 1316, 822, true]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    for (const theme of ['dark', 'light']) for (const size of ['', 'largest']) {
      const at = `what happens, ${name}/${theme}${size && ', largest text'}`;
      await p.theme(theme);
      await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('fontSize', ${size ? 22 : 14}))`);
      const id = await chat(at, 'look through my files', undefined, '/home/user');
      await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
      await sleep(400);
      const a = await parts(p);
      check(a.title === 'Looks through everything in your home folder. Changes nothing.' && a.own.startsWith(a.title), `${at}: it begins with what happens`, a.own);
      check(a.exact.startsWith('pwd; ls -la;') && a.exact.endsWith('head -n 100') && a.why === "“Check what's here”in your home folder on this server" && a.seen, `${at}: the whole command, then the agent's words and where`, a);
      check(a.answers.map((b) => b.words).join() === 'Allow once,Allow the same again in this chat,Deny' && a.wide && a.answers.at(-1).h >= (touch ? 44 : 28) && (touch || new Set(a.answers.map((b) => b.h)).size === 1), `${at}: the answers say what they allow, nothing is cut off`, a);
      await p.shot(`${SHOTS}/approval-says-${name.replace(' ', '-')}-${theme}${size && '-largest'}.png`);
      await ws.rpc('respond_approval', { session_id: id, request_id: (await ws.rpc('get_session', { session_id: id })).result.approvals[0].id, decision: 'deny' });
      await p.waitFor(`!document.querySelector('${CARD}')`, 8000).catch(() => {});
    }
  }
  await p.eval(`__mod('lib/prefs.ts').then((m) => m.setPrefs('fontSize', 14))`);

  // A tile can have any width: no answer breaks into two lines beside the others.
  await p.viewport(1440, 900, false, 1);
  await chat('Any width', 'delete the old previews please');
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  for (const w of [1440, 760, 700, 660, 620, 580, 540, 480]) {
    await p.viewport(w, 900, false, 1);
    await sleep(400);
    const { answers, wide } = await parts(p);
    check(answers.length === 3 && new Set(answers.map((b) => b.h)).size === 1 && wide, `a window ${w} wide: every answer is one line`, answers);
  }
  await p.viewport(1440, 900, false, 1);
  await sleep(300);
  await p.click(`${CARD} [data-answer="deny"]`);
  await p.waitFor(`!document.querySelector('.pane.focused .approval')`, 15000);

  // The next card of the same turn says that it is another one: it often looks like the one just answered.
  {
    const wish = 'delete the old previews please', sid = await chat('Twice', wish);
    const title = async () => { await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000); await sleep(300); return p.eval(`document.querySelector('${CARD} .need-title').innerText.trim()`); };
    const titles = [await title()], [first] = (await ws.rpc('get_session', { session_id: sid })).result.approvals;
    const now = (...events) => p.eval(`__mod('lib/store.ts').then(m => ${JSON.stringify(events)}.forEach(e => m.applyEvent({ ...e, session_id: ${JSON.stringify(sid)} })))`);
    const asked = (request) => ({ type: 'approval_requested', request }), over = (request_id) => ({ type: 'approval_resolved', request_id, decision: 'allow' });
    await now(asked({ ...first, id: 'apr_second' }), over(first.id));
    titles.push(await title());
    for (const theme of ['dark', 'light']) {
      await p.viewport(344, 882, true, 2);
      await p.theme(theme);
      await sleep(300);
      await p.shot(`${SHOTS}/approval-second-${theme}.png`);
      const { wide, seen } = await parts(p);
      check(wide && seen, `a second question on the cover, ${theme}: nothing is cut off`);
    }
    await now(over('apr_second'), asked(first));
    titles.push(await title());
    await p.click(`${CARD} [data-answer="deny"]`);
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions[${JSON.stringify(sid)}].info.status === 'idle')`, 15000);
    await ws.rpc('send', { session_id: sid, content: [{ type: 'text', text: wish }] });
    titles.push(await title());
    check(titles[0] && titles.join('|') === [titles[0], `Question 2: ${titles[0]}`, titles[0], titles[0]].join('|'), 'a second question of a turn says that it is one, the first never does, and the next turn begins anew', titles);
    await p.click(`${CARD} [data-answer="deny"]`);
    await p.waitFor(`!document.querySelector('.pane.focused .approval')`, 15000);
  }

  // A folder's own Claude Code setup: what starts and when, a yes or a no that both hold, and the way back in Permissions.
  await mock('/__mock/claude-code?state=ready');
  for (const [name, w, h, touch] of [['computer', 1440, 900, false], ['cover', 344, 882, true], ['phone', 412, 891, true], ['fold', 693, 769, true]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    for (const theme of ['dark', 'light']) {
      const at = `folder setup ${name}/${theme}`;
      await p.theme(theme);
      const sid = (await ws.rpc('create_session', { title: `Garden planner ${at}`, model: { provider: 'claude-code', model: 'opus' } })).result.id;
      await open(sid);
      await sleep(300);
      await ws.rpc('send', { session_id: sid, content: [{ type: 'text', text: theme === 'dark' ? 'folder setup' : 'changed folder setup' }] });
      await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
      await sleep(400);
      const a = await parts(p);
      check(a.title === `Use this folder's ${theme === 'dark' ? 'own' : 'changed'} Claude Code setup?` && /every edit:\n  npx prettier/.test(a.exact) && /MCP server “tickets”:\n  npx/.test(a.exact), `${at}: it asks about the folder's setup, with every command as it is`, a);
      check(a.answers.map((b) => b.words).join() === 'Use it,Not now' && a.seen && a.wide, `${at}: two answers, all of it in view`, a);
      // (Where the header has no line for it, the card's title in view is what says it in the window, and nothing says it again. The list's words are the same.)
      const said = await p.eval(`(async () => { const n = await __mod('lib/needs.ts'), { state } = await __mod('lib/store.ts'), pane = document.querySelector('.pane.focused');
        return pane.querySelector('.chat.terse') ? !pane.querySelector('.activity') && n.needsYouFor(state.sessions['${sid}']) : pane.innerText; })()`);
      check(/Use this folder's setup\?/.test(said), `${at}: the chat's own line says what it waits for`, said);
      await p.shot(`${SHOTS}/folder-setup-${name}-${theme}.png`);
      await p.click(`${CARD} .need-details`);
      await p.waitFor(`document.querySelector('${CARD} .need-more')`);
      const more = await p.eval(`document.querySelector('${CARD} .need-more').innerText`);
      check(/settings\.json/.test(more) && /\.mcp\.json/.test(more) && !/folder_setup|\{\}/.test(more), `${at}: Details name the files it comes from, nothing for engineers`, more);
      await p.click(`${CARD} [data-answer="deny"]`);
      await p.waitFor(`document.querySelector('.pane.focused .transcript').innerText.includes("without the folder's own setup")`, 15000);
      const row = `[...document.querySelectorAll('.pop-options .opt-line')].find((e) => e.innerText.includes('own setup'))`;
      const permissions = async () => {
        await p.eval(`Promise.all([__mod('lib/bus.ts'), __mod('lib/workspace.ts')]).then(([b, m]) => b.paneAction(m.workspace.focused(), 'permission'))`);
        await p.waitFor(row, 8000);
        await sleep(300);
      };
      await permissions();
      check(await p.eval(`!${row}.querySelector('[role="switch"], input').matches('[aria-checked="true"], :checked')`), `${at}: "Not now" stands in the chat's Permissions, switched off`);
      await p.shot(`${SHOTS}/folder-setup-${name}-${theme}-permissions.png`);
      await p.eval(`${row}.click()`);
      await sleep(400);
      check((await ws.rpc('folder_setup', { session_id: sid })).result === true && await p.eval(`${row}.querySelector('[role="switch"], input').matches('[aria-checked="true"], :checked')`), `${at}: switched on there, it is used from now on`);
      await p.key('Escape', 'Escape', 0, 27);
      await p.waitFor(`!document.querySelector('.pop-options')`, 5000);
    }
  }

  // The keys work on the card only, and never from a message box.
  await p.viewport(1440, 900, false, 1);
  await p.theme('dark');
  const typed = await chat('Typing', 'delete the old previews please');
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  await p.eval(`document.querySelector('.pane.focused .composer textarea').focus()`);
  for (const k of ['y', 'n']) { await p.key(k); await p.type(k); }
  await sleep(300);
  check(await p.eval(`!!document.querySelector('${CARD}') && document.querySelector('.pane.focused .composer textarea').value.startsWith('y')`), 'letters typed into the message box answer nothing');
  await p.eval(`(() => { const t = document.querySelector('.pane.focused .composer textarea'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); t.blur(); })()`);
  const says = await p.eval(`(() => { const s = document.querySelector('.pane.focused .pane-head button.head-state'); return { words: s?.querySelector('.state-words').innerText, full: s?.title }; })()`);
  check(says.words === 'Delete 2 folders?' && says.full === 'Needs you: Delete 2 folders?', 'the header says that it waits, and for what', says);
  const sign = await p.eval(`(() => { const at = (s) => document.querySelector('.pane.focused ' + s), line = at('.turn-fold-head'), colour = (e) => getComputedStyle(e).backgroundColor; return { head: colour(at('.pane-head .head-state .sq-approval')), line: line.checkVisibility({ visibilityProperty: true }) && colour(line.querySelector('.tess i')), words: line.querySelector('.turn-fold-now').textContent }; })()`);
  check(sign.line !== sign.head && !!sign.line === !!sign.words && /^(\d+ actions?)?$/.test(sign.words), "the header and the card say it: the turn's line has no such sign, only how much was done before, or it can't be seen", sign);
  // The header's word brings the card into view with the keyboard on it; it opens no sheet.
  await p.click('.pane.focused .pane-head .head-state');
  await p.waitFor(`document.activeElement?.matches('${CARD}')`, 3000).catch(() => {});
  check(await p.eval(`document.activeElement?.matches('${CARD}') && !document.querySelector('.modal, .popover, .menu-pop')`), "the header's word goes to the card and opens nothing over it");
  await p.shot(`${SHOTS}/approval-keys.png`);
  await p.eval(`document.activeElement.blur()`);
  await p.key('u', 'KeyU', 1);
  await sleep(300);
  await p.shot(`${SHOTS}/approval-keys-shown.png`);
  check(await p.eval(`document.activeElement?.matches('${CARD}') && [...document.querySelectorAll('${CARD} [data-answer] kbd')].filter((k) => k.offsetWidth).map((k) => k.innerText).join() === 'Y,A,N'`), 'Alt+U goes to the card too, and each answer shows its key');
  const off = await p.eval(`[...document.querySelectorAll('${CARD} [data-answer] kbd')].map((k) => { const r = document.createRange(); r.selectNodeContents(k); const t = r.getBoundingClientRect(), b = k.getBoundingClientRect(); return Math.max(Math.abs(t.left + t.width / 2 - b.left - b.width / 2), Math.abs(t.top + t.height / 2 - b.top - b.height / 2)); })`);
  check(off.length === 3 && off.every((d) => d <= 0.5), 'each letter stands in the middle of its key', off);
  await sleep(300);
  await p.key('n');
  await p.waitFor(`!document.querySelector('${CARD}')`, 5000).catch(() => {});
  check(!(await ws.rpc('get_session', { session_id: typed })).result.approvals.length, 'N on the card says no');

  // With the keyboard on a card Alt+U goes on to the next chat that waits, in a tile of its own beside this one. A key right
  // behind it was for what stood here: what has only just come can't have been read, and is answered by a key pressed a moment later.
  const other = await chat('Waits elsewhere', 'delete the old previews please');
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  const here = await chat('Waits here', 'delete the old previews please');
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  const waits = async (id) => (await ws.rpc('get_session', { session_id: id })).result.approvals.length;
  const shown = () => p.eval(`Promise.all([__mod('lib/workspace.ts'), __mod('lib/store.ts')]).then(([m, s]) => ({ chat: m.paneSession(m.workspace.focused())?.info.id, tiles: m.workspace.order().length, waiting: s.allNeeds().length, on: !!document.activeElement?.closest('${CARD}') }))`);
  await p.eval(`document.activeElement?.blur()`);
  await sleep(600);
  await p.key('u', 'KeyU', 1);
  const before = await shown();
  check(before.chat === here && before.on && before.waiting === 2, 'two chats wait, and the keyboard is on the card of this one', before);
  await sleep(600);
  await p.key('u', 'KeyU', 1);
  await p.key('y');
  await sleep(300);
  const after = await shown();
  check(after.chat === other && after.on && after.tiles === before.tiles + 1, 'Alt+U brings the other one beside it, with the keyboard on its card', { before, after });
  check(await waits(other) === 1 && await waits(here) === 1, 'a Y pressed as that card came allows nothing', [await waits(other), await waits(here)]);
  await sleep(700);
  await p.key('n');
  await p.waitFor(`!document.querySelector('${CARD}')`, 5000).catch(() => {});
  check(await waits(other) === 0 && await waits(here) === 1, 'a moment later its keys answer it', [await waits(other), await waits(here)]);
  await ws.rpc('respond_approval', { session_id: here, request_id: (await ws.rpc('get_session', { session_id: here })).result.approvals[0].id, decision: 'deny' });
  await sleep(300);

  // In a chat longer than its view a card stands right above the message box: the place kept for the row under an
  // answer isn't kept free under it, where it would push the question out of a small view. (That of the line which says
  // what the chat is doing is, where the header has no room for that: 28 px, always.)
  for (const [name, w, h, touch] of [['computer', 1440, 900, false], ['tablet', 1316, 822, true], ['cover', 344, 882, true]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    const long = await mock('/__mock/live-wall', { phase: 'seed', id: `ses_approval_${name}`, steps: 6, history: 8 });
    await open(long.id);
    await p.waitFor(`document.querySelector('.pane.focused .turn-fold.live')`);
    await sleep(600);
    await mock('/__mock/live-wall', { phase: 'approve' });
    await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 5000);
    await sleep(500);
    const under = await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); return { long: t.scrollHeight > t.clientHeight, under: Math.round(t.getBoundingClientRect().bottom - document.querySelector('${CARD}').getBoundingClientRect().bottom) }; })()`);
    check(under.long && under.under >= 6 && under.under <= (name === 'cover' ? 28 : 20), `${name}: the card stands right above the message box`, under);
    await mock('/__mock/live-wall', { phase: 'finish' });
  }
  await p.viewport(1440, 900, false, 1);
  await p.reload();
  await p.waitFor(`document.querySelector('.workspace')`, 20000);

  // Away from the card the window goes on saying it in the same words, which lead back to it: in the header, and on a
  // phone, where it has no room for them, in a line over the message box. With the card in view no line repeats it.
  await open('ses_2b7e91c04d5a');
  await sleep(400);
  await ws.rpc('send', { session_id: 'ses_2b7e91c04d5a', content: [{ type: 'text', text: 'delete the old previews please' }] });
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  const said = (where) => p.eval(`(() => { const e = document.querySelector('.pane.focused ${where}'); return e ? [e.title, e.querySelector('.state-words').innerText, !!e.querySelector('.sq-approval')].join('|') : ''; })()`);
  const asks = 'Needs you: Delete 2 folders?|Delete 2 folders?|true';
  for (const [name, w, h, touch] of [['computer', 1440, 900, false], ['phone', 412, 915, true]]) {
    await p.viewport(w, h, touch, touch ? 2 : 1);
    await sleep(700);
    const [here, other] = touch ? ['.activity', '.head-state'] : ['.head-state', '.activity'];
    check(await said(here) === (touch ? '' : asks) && await said(other) === '', `${name}: with the card in view, ${touch ? 'no line repeats it' : 'the header says it, and no line over the message box'}`, [await said(here), await said(other)]);
    await p.eval(`(() => { const t = document.querySelector('.pane.focused .transcript'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -1000, bubbles: true })); t.scrollTop = 0; })()`);
    await sleep(800);
    await p.shot(`${SHOTS}/approval-away-${name}.png`);
    check(!(await parts(p)).seen && await said(here) === asks && await said(other) === '', `${name}: scrolled away from it, ${touch ? 'the line over the message box' : 'the header'} says that it waits, and for what`, [await said(here), await said(other)]);
    if (!touch) {
      await p.key('u', 'KeyU', 1);
      await p.key('y');
      await sleep(700);
      check((await parts(p).catch(() => null))?.seen, `${name}: Alt+U brings it back into view, and a Y in that moment answers nothing`);
      await p.eval(`(() => { document.activeElement.blur(); const t = document.querySelector('.pane.focused .transcript'); t.dispatchEvent(new WheelEvent('wheel', { deltaY: -1000, bubbles: true })); t.scrollTop = 0; })()`);
      await sleep(800);
    }
    await p.click(`.pane.focused button${here}`).catch(() => {});
    await p.waitFor(`document.activeElement?.matches('${CARD}')`, 4000).catch(() => {});
    await sleep(700);
    check((await parts(p)).seen && await said(here) === (touch ? '' : asks), `${name}: pressing it brings the card back into view${touch ? ', and the line goes' : ''}`, await said(here));
  }
  await p.viewport(1440, 900, false, 1);
  await sleep(300);
  await p.click(`${CARD} [data-answer="deny"]`);
  await p.waitFor(`!document.querySelector('${CARD}')`, 5000).catch(() => {});

  // Six tiles in one mosaic: a small one still shows the command and all three answers.
  for (let i = 0; i < 5; i++) {
    const id = (await ws.rpc('create_session', { title: `Tile ${i}` })).result.id;
    await p.eval(`__mod('lib/workspace.ts').then(m => m.openSession(${JSON.stringify(id)}, { beside: true }))`);
    await sleep(200);
  }
  const small = await chat('Small tile', 'delete the old previews please');
  await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
  await sleep(500);
  await p.shot(`${SHOTS}/approval-tile.png`);
  const tile = await parts(p);
  check(await p.eval(`document.querySelectorAll('.pane').length`) >= 6 && tile.seen && tile.wide, 'one of six tiles: the command and all three answers are in view', { ...tile, pane: await p.box('.pane.focused') });
  await ws.rpc('respond_approval', { session_id: small, request_id: (await ws.rpc('get_session', { session_id: small })).result.approvals[0].id, decision: 'deny' });
  await p.eval(`__mod('lib/workspace.ts').then(m => { for (const id of m.workspace.orderOf(m.workspace.active()).slice(1)) m.closePane(id); })`);
  await sleep(300);

  // Another mode decides again what waits: YOLO runs it, Read-only refuses it.
  for (const [permission, words] of [['auto', /Done|removed|gone/i], ['read_only', /Not allowed/]]) {
    await sleep(600);
    const id = await chat(`Mode ${permission}`, 'delete the old previews please');
    await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
    await ws.rpc('update_session', { session_id: id, permission });
    await p.waitFor(`!document.querySelector('${CARD}')`, 5000).catch(() => {});
    check(await p.eval(`!document.querySelector('${CARD}')`), `${permission}: the card is gone, no button is left that says Allow`);
    await p.waitFor(`__mod('lib/store.ts').then(m => m.state.sessions[${JSON.stringify(id)}]?.info.status === 'idle')`, 15000);
    await unfold(p, '.pane.focused', { groups: true });
    await sleep(300);
    const said = await p.eval(`document.querySelector('.pane.focused .transcript').innerText`);
    check(words.test(said) && !/Not done:|You said no/.test(said), `${permission}: the call was decided by the new mode`, said);
  }
  check(!p.errors.length, 'no page errors', p.errors);

  // Without a connection an answer waits, says so, and can be changed. It goes out with the next connection, but not
  // after the app was closed: then the card asks again, and an old yes runs nothing.
  const away = async () => { await mock('/__mock/drop?hard=1&for=90000'); await p.waitFor(`document.querySelector('.offline')`, 12000); };
  const unanswered = async (id) => { const c = await wsClient('approval checks'); const r = (await c.rpc('get_session', { session_id: id })).result; c.close(); return r.approvals?.length ?? 0; };
  const pressed = () => p.eval(`(() => { const c = document.querySelector('${CARD}'); return c && { says: c.innerText.includes('Not sent yet'), off: [...c.querySelectorAll('[data-answer]')].filter((b) => b.disabled).length }; })()`);
  await p.viewport(344, 882, true, 2);
  const late = async (title) => {
    const c = await wsClient('approval checks');
    const { id } = (await c.rpc('create_session', { title })).result;
    await open(id); await sleep(300);
    await c.rpc('send', { session_id: id, content: [{ type: 'text', text: 'delete the old previews please' }] });
    c.close();
    await p.waitFor(`document.querySelector('${CARD} [data-answer="deny"]')`, 15000);
    await sleep(700);
    await away();
    await p.click(`${CARD} [data-answer="allow"]`);
    await sleep(900);
    return id;
  };
  let id = await late('Offline yes');
  let now = await pressed();
  check(now?.says && !now.off, 'pressed without a connection, the card says "Not sent yet" and can be answered otherwise', now);
  await p.shot(`${SHOTS}/approval-offline.png`);
  await sleep(21_000);
  now = await pressed();
  check(now?.says && !(await p.eval(`!!document.querySelector('${CARD} [role=alert]')`)), 'it goes on waiting, and is no error', now);
  await mock('/__mock/drop?for=0');
  await p.waitFor(`!document.querySelector('${CARD}')`, 15000).catch(() => {});
  check(!(await pressed()) && await unanswered(id) === 0, 'with the connection the answer arrives');

  id = await late('Closed meanwhile');
  await p.eval('window.__closed = true');
  await p.reload(500);
  await p.waitFor(`!window.__closed && document.querySelector('.connect-screen')`, 15000);
  await mock('/__mock/drop?for=0');
  await p.waitFor(`document.querySelector('${CARD} [data-answer="allow"]')`, 20000).catch(() => {});
  await sleep(1500);
  now = await pressed();
  check(now && !now.says && !now.off && await unanswered(id) === 1, 'after the app was closed the card stands there unanswered, and nothing was run', now);
  await p.click(`${CARD} [data-answer="deny"]`);
  await p.waitFor(`!document.querySelector('${CARD}')`, 8000).catch(() => {});
  check(await unanswered(id) === 0, 'and can be answered');
  finish();
});
