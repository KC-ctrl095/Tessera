// A message always arrives: after half a minute without a network (the old client gave up after twenty
// seconds), after the app was closed, after an answer got lost, and into a chat the server has yet to make.
// It stays in the chat as the person's own words, goes out by itself, in order and once.
import { APP, MOCK, SHOTS, check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused';
const text = (p, selector) => p.eval(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
/** Every message of mine on the page: its words, whether it waits, and what stands under it. */
const mine = (p) => p.eval(`[...document.querySelectorAll('${pane} .msg-user')].map((m) => ({
  text: m.querySelector('.bubble-text')?.textContent ?? '', waits: m.classList.contains('pending'), under: m.querySelector('.msg-state')?.innerText.replace(/\\s+/g, ' ') ?? '',
  files: [...m.querySelectorAll('.shared-file-name, .file-chip-name')].map((f) => f.textContent), pictures: m.querySelectorAll('.bubble-img').length,
}))`);
const box = (p) => p.eval(`document.querySelector('${pane} .composer textarea')?.value`);
const write = async (p, words) => {
  await p.click(`${pane} .composer textarea`);
  await p.type(words);
};
const press = (p) => p.click(`${pane} .composer [aria-label="Send"]`);
const say = async (p, words) => { await write(p, words); await press(p); };
/** The network goes for `ms`, whatever tries; `back` ends that early. */
const away = (ms) => mock(`/__mock/drop?hard=1&for=${ms}`);
const back = () => mock('/__mock/drop?for=0');
const offline = (p) => p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state !== 'connected')`, 8000);
const online = (p) => p.waitFor(`__mod('lib/store.ts').then((m) => m.state.conn.state === 'connected')`, 40000);
/** Closed and opened again: what comes next is the new page's, not the old one's on its way out. */
const reopen = async (p) => {
  await p.eval('window.__closed = true');
  await p.reload(300);
  await p.waitFor(`!window.__closed && document.querySelector('.connect-screen, .pane.focused .composer')`, 20000);
};
const kept = (p) => p.eval(`new Promise((done) => {
  const open = indexedDB.open('tessera-unsent');
  open.onupgradeneeded = () => open.transaction.abort();
  open.onerror = () => done([]);
  open.onsuccess = () => {
    const all = open.result.transaction('messages').objectStore('messages').getAll();
    all.onsuccess = () => { open.result.close(); done(all.result.map((k) => k.message.content.map((c) => c.text ?? c.type).join(' '))); };
  };
})`);

const attach = `(() => { const files = new DataTransfer(); files.items.add(new File(['wheel barrow'], 'list.txt', { type: 'text/plain' }));
  const input = document.querySelector('${pane} .composer input[type=file][multiple]'); input.files = files.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`;

/** The Android app's shell: it owns the connection and tries again by itself. `__told`: what it heard about messages that
 *  wait. `__away()`: the app was put away, and the phone has stopped the page's timers. */
const shell = (token) => `(() => {
  const wait = window.setTimeout.bind(window), callbacks = {}, listeners = {}, calls = new Map();
  let id = 0, rid = 0, ws, epoch = 0;
  window.__told = [];
  window.__away = () => { window.setTimeout = window.setInterval = window.requestAnimationFrame = () => 0; };
  const emit = (event, payload) => (listeners[event] || []).forEach((n) => callbacks[n]?.({ event, id: 1, payload }));
  const status = (state) => emit('tessera://status', { state, serverId: 'srv_mock', endpoint: location.origin, error: null, encrypted: true, epoch: state === 'connected' ? epoch : null });
  const connect = () => {
    ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(${JSON.stringify(token)}));
    ws.onopen = () => { epoch++; status('connected'); };
    ws.onmessage = (e) => { const m = JSON.parse(e.data), c = calls.get(m.id); if (m.event) emit('tessera://event', m.event); else if (c) { calls.delete(m.id); m.error ? c.reject(m.error) : c.resolve(m.result ?? null); } };
    ws.onclose = () => { for (const c of calls.values()) c.reject({ code: 'internal', reason: 'connection', message: 'connection lost' }); calls.clear(); status('offline'); wait(connect, 300); };
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } }, transformCallback(cb) { callbacks[++id] = cb; return id; }, unregisterCallback() {}, async invoke(cmd, args = {}) {
    switch (cmd) {
      case 'plugin:event|listen': (listeners[args.event] ||= []).push(args.handler); return args.handler;
      case 'servers_get': return { servers: [{ id: 'srv_mock', name: 'Mock', endpoints: [location.origin], headers: {}, token: '', serverKey: '', deviceName: 'Phone' }], active: 'srv_mock' };
      case 'server_connect': if (!ws) connect(); return null;
      case 'rpc': return new Promise((resolve, reject) => { if (ws.readyState !== 1) return reject({ code: 'internal', reason: 'connection', message: 'not connected' }); calls.set(++rid, { resolve, reject }); ws.send(JSON.stringify({ id: rid, method: args.request.method, params: args.request.params })); });
      case 'messages_unsent': window.__told.push(args.count); return null;
      case 'plugin:event|unlisten': case 'servers_save': case 'app_resumed': case 'server_disconnect': case 'notifications_seen': case 'notifications_take_opened': return null;
      default: throw 'command ' + cmd + ' not found';
    }
  } };
})()`;

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  /** Another device's question: a connection of its own each time, because `away` cuts every one. */
  const ask = async (method, params) => {
    const other = await wsClient('The other device');
    const { result } = await other.rpc(method, params);
    other.close();
    return result;
  };
  const users = async (id) => (await ask('get_session', { session_id: id })).entries.filter((e) => e.kind === 'user' && !e.author);
  const said = async (id) => (await users(id)).map((e) => e.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'));
  const make = async (params = {}) => (await ask('create_session', { cwd: null, model: null, title: null, ...params })).id;
  const chats = async () => (await ask('list_sessions', { archived: false })).length;
  const show = async (p, id) => {
    await p.eval(`__mod('lib/workspace.ts').then((w) => w.openSession('${id}', { pane: w.workspace.focused() }))`);
    // An empty chat has its message box in the middle, once it is known to be empty.
    await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions['${id}']?.loaded && document.querySelector('${pane} .hero .composer textarea'))`);
    await sleep(100);
  };

  const p = await device();
  await p.viewport(344, 882, true, 2.625);
  await signIn(p, 'Cover screen');
  // The parts that come on demand: a cold Vite loads the page anew when it meets them.
  await p.eval(`Promise.all(['lib/outbox.ts', 'components/chat/Unread.tsx'].map((part) => __mod(part).catch(() => {}))).then(() => 1)`);
  await sleep(600);
  const shot = (name) => p.shot(`${SHOTS}/unsent-${name}.png`);

  // ── with a network: my words are there at once, and nothing else changes ───────────────────────────
  const id = await make();
  await show(p, id);
  await p.eval(`__mod('lib/store.ts').then(({ api }) => { const send = api.send; api.send = async (...args) => { await new Promise((r) => setTimeout(r, 400)); api.send = send; return send(...args); }; })`);
  await write(p, 'hello there');
  await press(p);
  let now = await mine(p);
  check(now.length === 1 && now[0].text === 'hello there' && !now[0].waits && !now[0].under, 'a sent message stands there in its own words before the server has it', now);
  check(await box(p) === '', 'the message box is free at once');
  await write(p, 'x');
  check(await p.eval(`!document.querySelector('${pane} .composer [aria-label="Send"]').disabled`), 'and so is Send');
  await p.key('Backspace', 'Backspace', 0, 8);
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await sleep(1300);
  check((await mine(p)).length === 1 && (await said(id)).join() === 'hello there', 'it is there once');
  await p.waitFor(`!document.querySelector('${pane} .send-btn.stop')`, 20000);

  // ── half a minute without a network ────────────────────────────────────────────────────────────────
  await away(60000);
  await offline(p);
  const gone = Date.now();
  await say(p, 'first, from the elevator');
  now = await mine(p);
  check(now.at(-1).text === 'first, from the elevator' && now.at(-1).waits, 'without a network my message is in the chat, dimmed', now);
  await write(p, 'second');
  check(await p.eval(`!document.querySelector('${pane} .composer [aria-label="Send"]').disabled`), 'another one can be written and sent');
  await press(p);
  await sleep(1800);
  now = (await mine(p)).slice(-2);
  check(now.map((m) => m.text).join() === 'first, from the elevator,second' && now.every((m) => m.waits), 'it joins the line', now);
  check(now[0].under === '' && now[1].under === 'Waiting for the network', 'that they wait for the network is said once, under the last', now);
  await shot('cover-waiting');
  /** What the chat's row says, with the list open. */
  const row = async (id) => {
    await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(true))`);
    await p.waitFor(`document.querySelector('.drawer .srow-chat')`);
    await sleep(400);
    const words = await p.eval(`document.querySelector('.drawer .srow-chat.active .state-line')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''`);
    await shot(`list-${id}`);
    await p.eval(`__mod('lib/ui.ts').then((m) => m.setDrawerOpen(false))`);
    await sleep(400);
    return words;
  };
  check(await row('waiting') === 'Message waits for the network', 'the list says it too, for whoever looks at another chat', await row('waiting'));
  await sleep(Math.max(0, 24000 - (Date.now() - gone)));
  now = (await mine(p)).slice(-2);
  check(now.map((m) => m.text).join() === 'first, from the elevator,second' && await box(p) === '', 'after 24 seconds they still wait, and nothing came back into the message box', { now, box: await box(p) });
  check(!/not sent|not connected/i.test(await text(p, 'body')), 'and nothing says they were given up');
  await back();
  await online(p);
  await p.waitFor(`document.querySelectorAll('${pane} .msg-user[data-seq]').length === 3`, 20000).catch(() => {});
  await sleep(1300);
  now = await mine(p);
  check((await said(id)).join() === 'hello there,first, from the elevator,second', 'with the network they go out by themselves, in order and once', await said(id));
  check(now.length === 3 && !now.some((m) => m.waits || /Sending|Waiting/.test(m.under)), 'and look like every other message', now);
  check(!/not sent/.test(await row('sent')), 'and the list says nothing of it any more');
  check(!(await kept(p)).length, 'what arrived is not kept on the device any more', await kept(p));
  // Both are answered at once, and that answer looks like any other.
  await p.waitFor(`!document.querySelector('${pane} .send-btn.stop')`, 30000);
  await sleep(600);
  const order = await p.eval(`[...document.querySelectorAll('${pane} .transcript-inner > .item:not([hidden])')].map((e) => e.matches('.item-fold') ? 'line' : e.querySelector('.msg-user') ? 'mine' : e.querySelector('.msg-assistant') ? 'answer' : '').filter(Boolean)`);
  check(order.slice(-4).join() === 'mine,mine,line,answer', 'what the agent did stands above the answer to them, as with every other', order);
  await shot('answered-together');

  // ── the answer to a message got lost ───────────────────────────────────────────────────────────────
  for (const old of [false, true]) {
    const name = old ? 'a server that takes a message as often as it comes' : 'this server';
    await mock(`/__mock/old-sends?on=${old ? 1 : 0}`);
    const chat = await make();
    await show(p, chat);
    await p.eval(`__mod('lib/store.ts').then(({ api }) => { const send = api.send; api.send = async (...args) => {
      api.send = send;
      await send(...args);
      await fetch('/__mock/drop?hard=1&for=1500', { method: 'POST' });
      throw Object.assign(new Error('Connection lost'), { code: 'transport' });
    }; })`);
    await say(p, 'only once, please');
    await online(p);
    await sleep(5000);
    check((await said(chat)).join('|') === 'only once, please' && (await mine(p)).length === 1, `${name}: a message whose answer got lost is there once`, await said(chat));
  }
  await mock('/__mock/old-sends?on=0');

  // ── the app is closed and opened again without a network ───────────────────────────────────────────
  const closed = await make();
  await show(p, closed);
  await away(60000);
  await offline(p);
  await p.eval(attach);
  await p.waitFor(`document.querySelector('${pane} .composer .file-chip')`);
  await say(p, 'written before the app was closed');
  await say(p, 'and one more');
  now = await mine(p);
  check(now[0]?.files.join() === 'list.txt', 'a waiting message shows the file that goes with it', now);
  await sleep(300);
  check((await kept(p)).length === 2, 'both are kept on the device', await kept(p));
  await reopen(p);
  await back();
  await p.waitFor(`document.querySelectorAll('${pane} .msg-user[data-seq]').length === 2`, 40000).catch(() => {});
  await sleep(1300);
  check((await said(closed)).map((t) => t.split('\n')[0]).join('|') === 'written before the app was closed|and one more', 'with the network both go out, in order and once', await said(closed));
  check(JSON.stringify((await users(closed))[0]).includes('list.txt') && !(await kept(p)).length, 'the file went along, and nothing is kept any more');

  // ── a new chat, written without a network ──────────────────────────────────────────────────────────
  const before = await chats();
  await p.eval(`__mod('lib/workspace.ts').then((w) => w.newChat({ pane: w.workspace.focused() }))`);
  await p.waitFor(`document.querySelector('${pane} .hero .composer textarea')`);
  await away(60000);
  await offline(p);
  await say(p, 'plan the garden');
  now = await mine(p);
  check(now.length === 1 && now[0].text === 'plan the garden' && now[0].waits && !await p.eval(`!!document.querySelector('${pane} .hero')`), 'a new chat begins with my message at once', now);
  await say(p, 'and the shed');
  await write(p, 'still writing');
  await sleep(1700);
  now = await mine(p);
  check(now.map((m) => m.text).join() === 'plan the garden,and the shed' && now[1].under === 'Waiting for the network', 'the next message joins it', now);
  await shot('cover-new-chat');
  await back();
  await online(p);
  await p.waitFor(`document.querySelectorAll('${pane} .msg-user[data-seq]').length === 2`, 20000).catch(() => {});
  await sleep(1300);
  const more = await chats() - before;
  const made = await p.eval(`__mod('lib/workspace.ts').then((w) => w.workspace.panes[w.workspace.focused()].content.sessionId)`);
  check(more === 1 && !!made && (await said(made)).join() === 'plan the garden,and the shed', 'one chat is made, and both messages are in it', { made, more, said: made && await said(made) });
  check(await box(p) === 'still writing' && await p.eval(`document.activeElement === document.querySelector('${pane} .composer textarea')`), 'what was being written goes on in the message box', await box(p));

  // ── second thoughts: a waiting message can be changed or taken back ────────────────────────────────
  const second = await make();
  await show(p, second);
  await away(60000);
  await offline(p);
  await p.eval(attach);
  await p.waitFor(`document.querySelector('${pane} .composer .file-chip')`);
  await say(p, 'by the wrong name');
  await say(p, 'not needed');
  /** Hold the newest message, then press a row of its menu. */
  const hold = async (label) => {
    await sleep(400);
    const at = await p.eval(`(() => { const r = [...document.querySelectorAll('${pane} .msg-user .bubble')].at(-1).getBoundingClientRect(); return { x: r.right - 12, y: r.top + r.height / 2 }; })()`);
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await sleep(650);
    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await p.waitFor(`[...document.querySelectorAll('.menu-item')].some((b) => b.innerText.trim() === '${label}')`);
    await sleep(350);
    if (label === 'Remove') await shot('cover-menu');
    await p.clickText('.menu-item', label);
    await sleep(300);
  };
  await hold('Remove');
  check((await mine(p)).map((m) => m.text).join() === 'by the wrong name' && await box(p) === '', 'held and removed, it is gone', await mine(p));
  await hold('Edit');
  check(!(await mine(p)).length && await box(p) === 'by the wrong name' && await p.eval(`document.querySelector('${pane} .composer .file-chip-name')?.textContent === 'list.txt'`), 'held and edited, it is back in the message box with its file', await box(p));
  check(!(await kept(p)).length, 'and nothing is kept of either', await kept(p));
  await p.click(`${pane} .composer textarea`);
  await p.eval(`document.querySelector('${pane} .composer textarea').select()`);
  await p.type('by the right name');
  await press(p);
  await back();
  await online(p);
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`, 20000).catch(() => {});
  await sleep(1300);
  check((await said(second)).map((t) => t.split('\n')[0]).join() === 'by the right name' && JSON.stringify((await users(second))[0]).includes('list.txt'), 'only the changed one goes out, with the file', await said(second));

  // ── the server says no: the chat is gone ───────────────────────────────────────────────────────────
  const lost = await make();
  await show(p, lost);
  await say(p, 'one that arrives');
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await away(4000);
  await offline(p);
  await say(p, 'one that comes too late');
  await say(p, 'and one more');
  await p.eval(`__mod('lib/store.ts').then(({ api }) => { const load = api.getSession; api.getSession = async (...args) => { if (args[0] !== '${lost}') return load(...args); throw Object.assign(new Error('No such session'), { code: 'not_found' }); }; })`);
  await online(p);
  await p.waitFor(`document.querySelectorAll('${pane} .msg-why').length === 2`, 8000).catch(() => {});
  const late = (await mine(p)).slice(-2);
  check(late.map((m) => m.text).join() === 'one that comes too late,and one more' && late.every((m) => m.under === 'This chat was deleted Edit Remove' && !m.waits), 'refused for good, each message says why, with Edit and Remove, and no Retry that can never work', late);
  check(await box(p) === '' && !(await p.eval(`document.querySelectorAll('.toast-pill, .toast').length`)), 'nothing jumps back into the message box, and no other note says it again');
  await shot('cover-refused');
  await p.clickText(`${pane} .msg-do`, 'Remove');
  await sleep(300);
  check(!(await mine(p)).some((m) => /too late/.test(m.text)) && (await kept(p)).join() === 'and one more', 'removed, it is gone from the device too', await kept(p));
  await write(p, 'half a thought');
  await p.clickText(`${pane} .msg-do`, 'Edit');
  await sleep(300);
  const shows = () => p.eval(`__mod('lib/workspace.ts').then(({ workspace }) => JSON.parse(JSON.stringify(workspace.panes[workspace.focused()].content)))`);
  check(await box(p) === 'and one more\n\nhalf a thought' && (await shows()).sessionId === null && !(await mine(p)).length && !(await kept(p)).length, 'edited, its words begin a new chat, before what was being written there', [await box(p), await shows()]);
  await reopen(p);
  await online(p);

  // ── what a private chat says is never written to the device ────────────────────────────────────────
  await p.eval(`__mod('lib/actions.ts').then((a) => a.newPrivateChat())`);
  await p.waitFor(`document.querySelector('${pane} .private-where') && !document.querySelector('.workspace.sliding')`);
  await away(4000);
  await offline(p);
  await say(p, 'between you and me');
  await sleep(500);
  check((await mine(p)).at(-1)?.waits && !(await kept(p)).length && !JSON.stringify(await p.eval('({ ...localStorage })')).includes('between you and me'), 'a private message waits in memory only', await kept(p));
  await online(p);
  await p.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`, 20000).catch(() => {});
  check((await mine(p)).length === 1 && (await mine(p))[0].text === 'between you and me', 'and goes out with the network like any other', await mine(p));
  // The server started anew and has forgotten the chat.
  await p.eval(`__mod('lib/store.ts').then(({ api }) => { api.send = async () => { throw Object.assign(new Error('No such session'), { code: 'not_found' }); }; })`);
  await say(p, 'only here');
  await p.waitFor(`document.querySelector('${pane} .msg-why')`, 8000).catch(() => {});
  await p.clickText(`${pane} .msg-do`, 'Edit');
  await sleep(700);
  check(await box(p) === 'only here' && !(await shows()).sessionId && (await shows()).draft?.private && !JSON.stringify(await p.eval('({ ...localStorage })')).includes('only here'), 'where its chat is gone the words begin another private one, and are not kept on the device either', [await box(p), await shows()]);

  check(!p.errors.length, 'no page errors', p.errors);
  await p.close();

  // ── the phone is put away right after Send ─────────────────────────────────────────────────────────
  // The app keeps trying as long as something waits, and says so in its notification: it has to hear of it at once.
  const { token } = await (await fetch(`${MOCK}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: '123456', device_name: 'Phone' }) })).json();
  const phone = await device();
  await phone.viewport(412, 915, true, 2);
  await phone.send('Page.addScriptToEvaluateOnNewDocument', { source: shell(token) });
  await phone.goto(APP);
  await phone.waitFor(`document.querySelector('${pane} .composer textarea')`, 20000);
  const pocket = await make();
  await show(phone, pocket);
  await say(phone, 'on the table');
  await phone.waitFor(`document.querySelector('${pane} .msg-user[data-seq]')`);
  await sleep(300);
  check(await phone.eval('__told.at(-1)') === 0, 'with a network nothing is left waiting', await phone.eval('__told'));
  await away(60000);
  await offline(phone);
  await say(phone, 'sent on the way out');
  await phone.waitFor('__told.at(-1) === 1', 1000).catch(() => {});
  check(await phone.eval('__told.at(-1)') === 1, 'the app hears at once that a message waits', await phone.eval('__told'));
  await say(phone, 'and one more');
  await phone.waitFor('__told.at(-1) === 2', 1000).catch(() => {});
  check(await phone.eval('__told.at(-1)') === 2, 'and how many', await phone.eval('__told'));
  await phone.eval('__away()');
  await back();
  for (const until = Date.now() + 15000; Date.now() < until && (await said(pocket)).length < 3;) await sleep(200);
  check((await said(pocket)).join() === 'on the table,sent on the way out,and one more', 'put away, with its timers stopped, the page sends both with the network, in order and once', await said(pocket));
  await sleep(300);
  check(await phone.eval('__told.at(-1)') === 0, 'and the app hears that nothing waits any more', await phone.eval('__told'));
  check(!phone.errors.length, 'no page errors', phone.errors);
  await phone.close();
  finish();
});
