// With the first letter of a message the app tells the server that one is being written, where Claude Code answers: it
// starts meanwhile. Said once for a message, with the first letter or the first file, and again after another choice; not for
// other models, not while the agent works, not of a private chat, and never to a server that doesn't know it. Nothing shows
// of it.
import { check, device, finish, mock, run, signIn, sleep, wsClient } from './cdp.mjs';

const pane = '.pane.focused', box = `${pane} .composer textarea`;
let seen = 0;
/** What the server was asked since the last look: the names, and how long the longest of them was. */
const asked = async (p) => {
  await sleep(250);
  const all = await (await fetch(`${process.env.MOCK ?? 'http://127.0.0.1:7891'}/__mock/requests`)).json(), now = all.filter((r) => r.id > seen && /^get_(new_chat_)?ready$/.test(r.method));
  seen = all.at(-1)?.id ?? seen;
  return Object.assign(now.map((r) => r.method).join(' '), { bytes: Math.max(0, ...now.map((r) => r.bytes)) });
};
const type = async (p, text) => { await p.eval(`document.querySelector('${box}').focus()`); await sleep(60); await p.type(text); };
const clear = async (p) => { await p.eval(`document.querySelector('${box}').select()`); await p.key('Backspace', 'Backspace', 0, 8); };
const choose = (p, what) => p.eval(`Promise.all([__mod('lib/actions.ts'), __mod('lib/workspace.ts')]).then(([a, w]) => a.patchPane(w.workspace.focused(), ${JSON.stringify(what)}))`);
const send = (p) => p.key('Enter', 'Enter', 0, 13);
const idle = (p) => p.waitFor(`!document.querySelector('${pane} .composer.busy')`, 30000);
/** A new chat in this tile, on Claude Code. */
const fresh = async (p) => {
  await p.eval(`__mod('lib/workspace.ts').then((w) => (w.newChat({ pane: w.workspace.focused() }), true))`);
  await p.waitFor(`document.querySelector('${pane} .hero textarea')`);
  await choose(p, { model: { provider: 'claude-code', model: 'opus' } });
  await sleep(400);
  await asked(p);
};
const attach = (p, name) => p.eval(`(() => { const files = new DataTransfer(); files.items.add(new File(['wheel barrow'], '${name}', { type: 'text/plain' }));
  const input = document.querySelector('${pane} .composer input[type=file][multiple]'); input.files = files.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
const files = (p, n) => p.waitFor(`document.querySelectorAll('${pane} .composer .attachments > *').length === ${n}`);
const knows = (p, it) => p.eval(`__mod('lib/store.ts').then((m) => m.setState('server', 'gets_ready', ${it}))`);
const open = async (p, id) => {
  await p.eval(`__mod('lib/workspace.ts').then((w) => w.openSession(${JSON.stringify(id)}, { pane: w.workspace.focused() }))`);
  await p.waitFor(`__mod('lib/store.ts').then((m) => m.state.sessions[${JSON.stringify(id)}]?.loaded)`);
  await sleep(500);
};

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  await mock('/__mock/claude-code?state=ready');
  const other = await wsClient('Laptop');
  const made = async (title, provider, model) => {
    const { id } = (await other.rpc('mock_session', { title, entries: [{ kind: 'user', text: 'Hello' }, { kind: 'assistant', text: 'Hello.' }] })).result;
    if (provider) await other.rpc('update_session', { session_id: id, model: { provider, model } });
    return id;
  };
  const claude = await made('Garden', 'claude-code', 'opus'), api = await made('Kitchen');
  const p = await device();
  await p.viewport(1440, 900);
  await signIn(p, 'Desktop');

  console.log('— a chat that is there');
  await open(p, claude);
  await asked(p);
  await type(p, 'W');
  let said = await asked(p);
  check(`${said}` === 'get_ready', 'the first letter tells the server', `${said}`);
  check(said.bytes < 120, 'in a few bytes: only which chat it is', said.bytes);
  await p.type('hat grows in shade?');
  check(`${await asked(p)}` === '', 'the next ones say nothing');
  await choose(p, { permission: 'read_only' });
  await p.type(' And');
  check(`${await asked(p)}` === 'get_ready', 'after another choice it is said again');
  await clear(p);
  await type(p, 'please stream a long answer');
  await send(p);
  await p.waitFor(`document.querySelector('${pane} .composer.busy')`);
  await asked(p);
  await type(p, 'and more');
  check(`${await asked(p)}` === '', 'while the agent works nothing is said');
  await clear(p);
  await p.eval(`__mod('lib/store.ts').then((m) => m.api.abort('${claude}'))`);
  await idle(p);
  await type(p, 'N');
  check(`${await asked(p)}` === 'get_ready', 'the next message has its own');
  await clear(p);
  await open(p, api);
  await asked(p);
  await type(p, 'Hello');
  check(`${await asked(p)}` === '', 'a chat on another model says nothing');
  check(await p.eval(`!document.querySelector('.toast')`), 'nothing of it is seen');

  console.log('— a new chat');
  await fresh(p);
  const chats = () => p.eval(`__mod('lib/store.ts').then((m) => Object.keys(m.state.sessions).length)`), before = await chats();
  await type(p, 'P');
  check(`${await asked(p)}` === 'get_new_chat_ready', 'its first letter tells the server what it will be made with');
  await p.type('lan my week');
  check(`${await asked(p)}` === '' && (await chats()) === before, 'once, and no chat is made for it', await chats());
  await choose(p, { model: { provider: 'claude-code', model: 'sonnet' } });
  check(`${await asked(p)}` === 'get_new_chat_ready', 'another choice says it again at once: the server knows of no chat that was changed');
  await p.type(', please');
  check(`${await asked(p)}` === '', 'the next letter has nothing to add');
  await send(p);
  await p.waitFor(`document.querySelector('${pane} .msg-user')`), await idle(p);
  await fresh(p);
  await choose(p, { model: { provider: 'claude-code', model: 'sonnet' } });
  check(`${await asked(p)}` === '', 'a choice where nobody writes says nothing');
  await type(p, 'P');
  check(`${await asked(p)}` === 'get_new_chat_ready', 'the next new chat of this tile has its own');
  await clear(p);

  console.log('— a server that does not know it');
  await knows(p, undefined);
  await open(p, claude);
  await asked(p);
  await type(p, 'Hello again');
  await send(p);
  check(`${await asked(p)}` === '', 'is not asked');
  await p.waitFor(`[...document.querySelectorAll('${pane} .msg-user')].some((m) => m.textContent.includes('Hello again'))`);
  check(true, 'and gets the message as ever');
  await idle(p);

  console.log('— a file');
  await attach(p, 'list.txt'), await files(p, 1);
  await open(p, api);
  await knows(p, true);
  await asked(p);
  await open(p, claude), await files(p, 1);
  check(`${await asked(p)}` === '', 'one that lies in the box when the chat comes up is nothing new');
  await attach(p, 'plan.txt'), await files(p, 2);
  check(`${await asked(p)}` === 'get_ready', 'an added one begins a message');
  await finish([p]);
});
