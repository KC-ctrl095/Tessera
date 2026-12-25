import { SHOTS, check, device, finish, mock, optionsPage, run, signIn, sleep, wsClient } from './cdp.mjs';

const q = JSON.stringify;
const el = s => `document.querySelector(${q(s)})`;
const pane = '.pane.focused';
const sid = 'ses_7d3a91e5c4b2';
const opts = '.tile-opts:not(.tile-opts-loading)';
const ta = `${pane} .composer textarea`;
const fastSwitch = `${opts} [role="switch"][aria-label="Fast mode"]`;
const privacy = 'Kept in server memory, not on disk or on other devices. Closing the chat deletes it. The model provider still receives your messages.';
const inShort = 'Not saved, gone when closed';
const ws = (p, js) => p.eval(`__mod('lib/workspace.ts').then(m => ${js})`);
const escape = p => p.key('Escape', 'Escape', 0, 27);
const select = (p, selector) => p.eval(`[...document.querySelectorAll(${q(selector)})].find(b => b.offsetParent)?.click()`);
const command = async (p, cmd, send = true) => {
  await p.eval(`${el(ta)}.focus()`);
  await p.type(cmd);
  if (send) await p.click(`${pane} .composer .send-btn[aria-label="Send"]`);
};

async function scenario(w, h, touch, theme) {
  const tag = `${w}-${theme}`;
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device(), c = await wsClient(`Chat test ${tag}`);
  const rpc = async (method, params) => {
    const r = await c.rpc(method, params);
    if (r.error) throw Error(`${method}: ${q(r.error)}`);
    return r.result;
  };
  const open = id => ws(p, `m.openSession(${q(id)}, { pane: m.workspace.focused() })`);
  const options = async () => {
    await select(p, `${pane} .opts-btn, ${pane} .title-menu`);
    await p.waitFor(el(opts));
  };
  const shot = async name => {
    await sleep(250);
    await p.shot(`${SHOTS}/${name}-${tag}.png`);
  };
  try {
    await p.viewport(w, h, touch, touch ? 2.625 : 1);
    await signIn(p, `Chat ${tag}`);
    await p.theme(theme);
    const pencil = w < 640 && await p.box('.pane.focused .head-new');
    if (pencil) await p.hold(pencil.cx, pencil.cy);
    else await select(p, '.tb-new-more');
    await p.waitFor(el('.new-menu .menu-item'));
    await shot('new');
    check(await p.eval(`[...document.querySelectorAll('.new-menu .menu-item')].some(b => b.querySelector('.menu-label').textContent === 'Private chat' && b.querySelector('.menu-desc').textContent === ${q(inShort)} && b.querySelector('.menu-desc').scrollWidth <= b.querySelector('.menu-desc').clientWidth + 1 && b.querySelector('.menu-desc').getClientRects().length && b.querySelector('.menu-desc').offsetHeight < 24)`), `${tag}: New explains private chat before it opens`);
    await p.clickText('.new-menu .menu-item', 'Private chat');
    await p.waitFor(el(`${pane} .private-hero`));
    await shot('private');
    await command(p, 'A private question');
    await p.waitFor(el(`${pane} .msg-user`));
    await shot('private-active');
    check(await p.eval(`${el(`${pane} .composer-wrap .private-where`)}.textContent === ${q(privacy)}`), `${tag}: the composer keeps the privacy limits visible`);
    await options();
    await shot('private-options');
    check(await p.eval(`[...document.querySelectorAll('${opts} .act-btn .menu-label')].map(b=>b.textContent.trim()).filter(s=>/delete/i.test(s)).join() === 'Close & delete'`), `${tag}: private options have one delete action`);
    await p.clickText(`${opts} .act-btn`, 'Close & delete');
    await p.waitFor(el('.dialog-text'));
    await shot('private-close');
    const warning = await p.eval(`${el('.dialog-text')}.textContent`);
    await escape(p);
    await p.click(`${pane} .head-close`);
    await p.waitFor(el('.dialog-text'));
    check(!!warning && await p.eval(`${el('.dialog-text')}.textContent === ${q(warning)}`), `${tag}: header and menu use the same warning`);
    await escape(p);
    await options();
    await p.clickText(`${opts} .act-btn`, 'New chat here');
    await p.waitFor(el('.dialog-text'));
    check(await p.eval(`${el('.dialog-text')}.textContent === ${q(warning)}`), `${tag}: replacing the tile uses the same warning`);
    await escape(p);
    check(await p.eval(`!!${el(`${pane} .is-private .msg-user`)}`), `${tag}: cancelling leaves the private chat open`);

    await rpc('complete_oauth', { provider: 'openai-codex', input: 'code' });
    await open(sid);
    await p.waitFor(el(`${pane} .msg-user`));
    await p.eval(`(async () => {
      const w = await __mod('lib/workspace.ts'), a = await __mod('lib/actions.ts');
      await a.setPaneModel(w.workspace.focused(), { provider: 'openai-codex', model: 'gpt-6' });
      await a.patchPane(w.workspace.focused(), { permission: 'auto' });
    })()`);
    await shot('header');
    await options();
    await shot('options');
    const row = (page) => p.eval(`${el(`${opts} [data-page="${page}"]`)}?.textContent`);
    check(await row('permission') === 'PermissionsYOLO' && /^How full this chat is\d+%$/.test(await row('room')) && !(await p.eval(`/Starting folder|Helpers|may cost/.test(${el(opts)}.innerText)`)), `${tag}: the first view says what applies, in a word each`);
    await optionsPage(p, 'permission');
    check(await p.eval(`[...document.querySelectorAll('${opts} [role="radio"][aria-checked="true"] .menu-label')].map((e) => e.textContent).join() === 'YOLO'`), `${tag}: only the selected permission is checked`);
    await p.click(`${opts} .opt-back`);
    await optionsPage(p, 'settings');
    check(await p.eval(`${el(opts)}.innerText.includes('Quicker replies may cost extra.')`), `${tag}: what fast mode costs stands beside its switch`);
    const fit = await p.eval(`(() => { const o = ${el(opts)}, f = ${el(fastSwitch)}, r = f.getBoundingClientRect(); return { available:o.clientWidth, occupied:o.scrollWidth, width:r.width, height:r.height, hits:[-21.5, 21.5].map(dy => { const node = document.elementFromPoint(r.left+r.width/2,r.top+r.height/2+dy); return { inside:f.contains(node), node:node?.className }; }) }; })()`);
    check(fit.available + 1 >= fit.occupied && fit.width >= 44 && fit.hits.every(h => h.inside), `${tag}: options fit and the fast switch has a 44 px target`, fit);
    check(await p.eval(`/Starting folder[^]*Helpers/.test(${el(opts)}.innerText) && !/access limit/.test(${el(opts)}.innerText)`), `${tag}: folder and helpers are on the same page, the folder without a word about what it isn't`);
    await shot('options-more');
    await escape(p);
    check(await p.eval(`document.activeElement.matches('.title-menu, .opts-btn')`), `${tag}: Escape returns to the header shortcut`);
    const visibleModel = await p.eval(`[...document.querySelectorAll('${pane} .model-chip, ${pane} .model-sub')].filter(b => b.offsetParent).length`);
    if (visibleModel) await select(p, `${pane} .model-chip, ${pane} .model-sub`);
    else { await options(); await p.click(`${opts} .opt-model`); }
    await p.waitFor(el('.pop-model .model-menu'));
    check(visibleModel <= 1, `${tag}: one available route to the chat’s existing model picker`);
    const chat = () => rpc('get_session', { session_id: sid }).then(r => r.info);
    const pickerFast = '.pop-model .model-menu .model-fast[role="switch"]';
    await p.waitFor(el(`${pickerFast}[aria-checked="false"]`));
    await p.eval(`Promise.all(${el('.pop-model')}.getAnimations().map(a => a.finished.catch(() => {})))`);
    // (On a phone it stands where the chat's menu was.)
    await p.rested();
    for (const fast of [true, false]) {
      await p.click(pickerFast);
      await p.waitFor(el(`${pickerFast}[aria-checked="${fast}"]`));
      check((await chat()).fast === fast && await p.eval(`!!${el('.pop-model .model-group')}`), `${tag}: Fast saves ${fast ? 'on' : 'off'} without closing the picker`);
    }
    await escape(p);

    const kernel = await rpc('mock_security', { complete: false });
    await p.eval(`__mod('lib/freedom.ts').then(m => m.acceptChatFreedom(${q(kernel)}))`);
    await options();
    const capped = await row('permission');
    await optionsPage(p, 'permission');
    check(capped === 'PermissionsAsk me' && await p.eval(`[...document.querySelectorAll('${opts} [role="radio"][aria-checked="true"] .menu-label')].map((e) => e.textContent).join() === 'Ask me' && ${el(opts)}.innerText.includes('This server can’t protect commands fully, so it asks before each one.')`), `${tag}: the cap shows Ask me, not requested YOLO`, capped);
    await escape(p);

    const bad = 'Fast mode unchanged. Use /fast on (yes, 1, true) or /fast off (no, 0, false).';
    await command(p, '/fast onn');
    await p.waitFor(`${el('.toast-stack')}?.innerText.includes(${q(bad)}) || [...document.querySelectorAll('.toast-msg')].some(n=>n.textContent===${q(bad)})`);
    check(!(await chat()).fast, `${tag}: a typo never turns fast on`);
    await command(p, '/fast YES');
    await p.waitFor(`!!${el(`${pane} .fast-mark`)}`);
    check((await chat()).fast === true, `${tag}: a valid on alias saves fast on`);
    await command(p, '/fast of');
    await p.waitFor(`${el(ta)}.value === ''`);
    check((await chat()).fast === true, `${tag}: a typo never turns fast off`);
    await command(p, '/fast');
    await p.waitFor(el(fastSwitch));
    check(await p.eval(`${el(fastSwitch)}.getAttribute('aria-checked') === 'true'`), `${tag}: bare /fast opens the switch without changing it`);
    await escape(p);
    await command(p, '/fast off');
    await p.waitFor(`!${el(`${pane} .fast-mark`)}`);
    check((await chat()).fast === false, `${tag}: explicit off still saves`);
    await command(p, '/rew', false);
    await p.waitFor(el('.slash-name'));
    await shot('slash');
    await p.clickText('.slash-name', '/rewind');
    await p.click(`${pane} .composer .send-btn[aria-label="Send"]`);
    await p.waitFor(el('.rewind-preview'));
    await shot('rewind');
    check(await p.eval(`(() => { const d = ${el('.rewind-dialog')}; return ['Rewind conversation', 'Restore files', 'goes to the archive', 'Commands’ effects', 'changes on other computers', 'anything already sent out'].every(t => d.textContent.includes(t)) && d.querySelectorAll('.rewind-group').length === 3; })()`), `${tag}: dry run separates chat, tracked files and effects that stay`);
    await escape(p);

    await command(p, '/goal Review the menu labels');
    // The goal lives in the conversation, as a message of the person's.
    const said = await p.waitFor(`[...document.querySelectorAll('${pane} .msg-user .bubble')].some(e => e.querySelector('.msg-goal')?.textContent === 'Goal' && e.textContent.includes('Review the menu labels'))`).then(() => true, () => false);
    check(said, `${tag}: /goal still sets a chat goal, said in the conversation`);
    await p.waitFor(`!${el(`${pane} .send-btn.stop`)}`, 30000);
    await rpc('mock_composer', { hold_step: sid });
    await p.waitFor(el(`${pane} .send-btn.stop`));
    await p.eval(`${el(ta)}.focus()`);
    await p.type('Check after the turn');
    await p.click(`${pane} [aria-label="Queue after this turn"]`);
    const later = await p.waitFor(`${el(`${pane} .qcard`)}?.textContent.includes('Check after the turn') && !!${el(`${pane} .qcard [aria-label="Send now"]`)}`, 4000).then(() => true, () => false);
    check(later && await p.eval(`!!${el(`${pane} .send-btn.stop`)} && ![...document.querySelectorAll('${pane} .msg-user')].some(e => e.textContent.includes('Check after the turn'))`), `${tag}: a message for after the turn waits on a card and leaves the turn running`);
    await options();
    check(await p.eval(`${el(opts)}.innerText.includes('Stop agent')`), `${tag}: running chat options offer to stop the agent`);
    await escape(p);
    await p.click(`${pane} .send-btn.stop`);
    await p.waitFor(`!${el(`${pane} .send-btn.stop`)}`);

    const room = await rpc('mock_session', { title: 'Menu test room', kind: 'channel', members: ['bot_nova'] });
    await open(room.id);
    await p.waitFor(el(`${pane} .head-members`));
    await p.click(`${pane} .head-members`);
    await p.waitFor(el('.chat-members-menu'));
    await shot('room-members');
    check(await p.eval(`${el('.chat-members-menu')}.innerText.split('New members can read earlier messages.').length === 2`), `${tag}: channel membership warns once before giving access to past messages`);
    await escape(p);
    await options();
    check(await p.eval(`!${el(opts)}.querySelector('.perm-seg, .opt-model') && ![...${el(opts)}.querySelectorAll('button')].some(b => b.textContent.trim() === 'Members')`), `${tag}: no duplicate members or per-model permission controls for a channel`);
    await escape(p);

    const helper = await mock('/__mock/helper-display?mode=bridge');
    await open(helper.id);
    await p.waitFor(el(`${pane} .agents-head`));
    check(await p.eval(`!!${el(`${pane} .agents-head`)}`), `${tag}: working helpers remain visible on the chat`);
    // A tile reset in a bot chat must not reopen the latest chat or silently drop the bot.
    const original = 'ses_6f2c0a9d3e18';
    const before = await rpc('get_session', { session_id: original });
    await open(original);
    await p.waitFor(el(`${pane} .msg-user`));
    const tile = await ws(p, 'm.workspace.focused()');
    const content = () => ws(p, `JSON.parse(JSON.stringify(m.workspace.panes[${q(tile)}].content))`);
    const startHere = async () => {
      await options();
      await p.clickText(`${opts} .act-btn`, 'New chat here');
      await p.waitFor(`!${el(opts)} && !!${el(ta)} && !${el(`${pane} .msg-user`)}`);
    };
    await startHere();
    const draft = await content();
    check(before.info.bot_id === 'bot_nova01' && draft.sessionId === null && draft.draft?.botId === before.info.bot_id
      && await ws(p, 'm.workspace.focused()') === tile, `${tag}: fresh draft keeps the bot and tile`, draft);
    await startHere();
    check((await content()).draft?.botId === before.info.bot_id, `${tag}: a second reset before typing also keeps the bot`);
    await command(p, 'Start a different conversation.');
    await p.waitFor(el(`${pane} .msg-user`));
    const next = (await content()).sessionId;
    const fresh = await rpc('get_session', { session_id: next });
    const previous = await rpc('get_session', { session_id: original });
    check(next !== original && fresh.info.bot_id === before.info.bot_id && fresh.entries.filter(e => e.kind === 'user').length === 1
      && fresh.entries.some(e => e.kind === 'user' && e.content[0]?.text === 'Start a different conversation.'), `${tag}: first send creates a separate chat with the same bot`);
    check(!previous.info.archived && q(previous.entries) === q(before.entries), `${tag}: original chat and messages stay in history`);
    // In a bot's chat too the goal starts a turn. /goal alone opens it in that turn's work, on the edge of the bot's answers.
    await p.waitFor(`!!${el(`${pane} .msg-assistant .md`)} && !${el(`${pane} .send-btn.stop`)}`, 30000);
    await command(p, '/goal Review the menu labels');
    await p.waitFor(`[...document.querySelectorAll('${pane} .bubble:has(.msg-goal)')].some(e => e.textContent.includes('Review the menu labels'))`);
    await p.waitFor(`!${el(`${pane} .send-btn.stop`)}`, 30000);
    await command(p, '/goal');
    await p.waitFor(`${el(`${pane} .plan-inside .plan-goal`)}?.textContent === 'Review the menu labels'`, 4000).catch(() => {});
    const edge = await p.eval(`(() => {
      const left = e => { const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT); let n; do n = w.nextNode(); while (n && !n.textContent.trim()); const r = document.createRange(); r.selectNodeContents(n); return r.getClientRects()[0].left; };
      const pn = ${el(pane)}, line = pn.querySelector('.work-head:not([hidden]) .work-mark'), goal = pn.querySelector('.plan-inside .plan-goal');
      // (Of the sign what is painted: there is air on every side of it.)
      return { line: line ? Math.min(...[...line.querySelectorAll('svg > *, i')].map(e => e.getBoundingClientRect().left)) : null, goal: goal ? left(goal) : null, answer: left([...pn.querySelectorAll('.msg-assistant .md')].at(-1)), bot: !!pn.querySelector('.chat.is-bot, .chat.is-channel'), says: goal?.textContent ?? null };
    })()`);
    check(edge.bot && edge.says === 'Review the menu labels' && edge.line !== null && Math.abs(edge.line - edge.answer) < 1 && Math.abs(edge.goal - edge.answer) < 1, `${tag}: in a bot's chat a turn's line begins at the answers' edge, with its mark, and the goal inside it reads on it`, edge);
    await ws(p, 'm.newChat({ beside: true })');
    check(await ws(p, '!m.workspace.panes[m.workspace.focused()].content.draft?.botId'), `${tag}: normal New chat does not inherit the bot`);
    check(!p.errors.length, `${tag}: no page errors`, p.errors);
  } finally {
    c.close();
    await p.close();
  }
}

run(async () => {
  for (const [w, h, touch] of [[344,882,true], [412,915,true], [840,900,true], [1440,900,false]]) {
    for (const theme of ['dark', 'light']) await scenario(w, h, touch, theme);
  }
  finish();
});
