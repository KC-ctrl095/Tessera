// What becomes of a message after the tap on Send (src/lib/send.ts, src/lib/outbox.ts), against a stand-in
// for the server and for the browser's storage. How it looks: tests/e2e/unsent.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { after, test } from 'node:test';
import ts from 'typescript';

// Solid as the browser has it, not its server build.
registerHooks({ resolve: (name, context, next) => next(name, /^solid-js/.test(name) ? { ...context, conditions: [...context.conditions, 'browser'] } : context) });
const scratch = mkdtempSync(new URL('../.unsent-test-', import.meta.url));
after(() => rmSync(scratch, { recursive: true, force: true }));

const source = (name) => readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
const real = (name) => source(name).replace(/^import .*$/gm, '');
const declared = (file, ...names) => {
  const ast = ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest, true);
  return names.map((name) => ast.statements.find((n) => n.name?.text === name || n.declarationList?.declarations.some((d) => d.name.text === name)).getText(ast)).join('\n');
};
const fixture = `
import { batch, createEffect, createRoot, createSignal, untrack } from 'solid-js';
import { createStore, produce, reconcile, unwrap } from 'solid-js/store';
const { api, disk, notes, told, written } = globalThis.stand;
const document = { activeElement: {}, body: {} };
const [state, setState] = createStore({ conn: { state: 'connected' }, sessions: {}, starting: {} });
const [panes, setPanes] = createStore({});
const workspace = { panes, focused: () => 'tile' };
let server = 'home', epoch = 0, sequence = 0, revision = 0;
const booted = [], resets = [];
const workspaceServer = () => server, serverGeneration = () => epoch;
const onBootstrapped = (f) => booted.push(f), onServerReset = (f) => resets.push(f);
const uid = (prefix = '') => prefix + ++sequence;
const heardNow = () => Date.now();
const lsGet = (key) => key === 'tessera.unsent' ? disk.rows.size : 0, lsSet = () => {}, focusComposer = () => {}, tileParts = { get: () => ({ syncLayoutNow: () => (api.left.push('tile'), api.layout()) }) };
const paneReplacement = () => revision, draftIdentity = (id) => id;
const setPaneContent = (id, content) => { revision++; setPanes(id, 'content', reconcile(content)); };
const openPane = () => null, carryDraft = () => {}, quietly = (change) => change();
const draftSettings = (d) => ({ permission: d?.permission ?? 'default', thinking: d?.thinking });
const upsertSession = (info) => setState('sessions', info.id, (s) => (s ? { info } : newSessionState(info)));
const errorMessage = (e) => e.message, toast = (t) => notes.push(t.message), toastError = (e) => notes.push(e.message);
const loadSession = async (id) => { const had = await api.getSession(id); setState('sessions', id, 'pending', (l) => l.filter((p) => !had.includes(p.id))); };
const indexedDB = disk, native = async (_ask, { count }) => void told.push(count);
${declared('store', 'isBusy', 'newSessionState', 'unsent', 'CHAT_DELETED', 'plainText', 'mergeEntries', 'keepMine')}
const removeSessionLocal = (id) => setState('sessions', produce((d) => void delete d[id]));
${real('send').replace(/^export const outbox = .*$/m, 'const outbox = { get: () => ({ pump, restore, move }), load: async () => outbox.get() };')}
// Written before the outbox was there: the first message since the app was opened.
if (written) { upsertSession({ id: 'a', status: 'idle' }); setState('sessions', 'a', 'pending', [{ id: uid(), at: Date.now(), delivery: 'steer', files: [], content: [{ type: 'text', text: written }] }]); }
${real('keptHere').replaceAll('export ', '')}
${/export const unanswered[^]+?\n};\n/.exec(source('transport'))[0].replace('export ', '')}
${real('outbox').replace('import("./noteDrafts")', 'Promise.resolve({ moveNotes() {} })')}
export const page = {
  state, panes, tile: (content) => setPanes('tile', { id: 'tile', content }), showOther: () => setPaneContent('tile', { type: 'chat', sessionId: 'other' }),
  chat: (id, more) => upsertSession({ id, kind: 'chat', status: 'idle', ...more }),
  history: (id, ...entries) => setState('sessions', id, produce((d) => mergeEntries(d, entries))),
  net: (up) => { setState('conn', 'state', up ? 'connected' : 'offline'); if (up) booted.forEach((f) => f()); },
  to: (id) => { epoch++; server = id; resets.forEach((f) => f()); for (const kind of ['sessions', 'starting']) setState(kind, reconcile({})); },
};
`;
/** One object store in memory, answering a moment later as the browser's does. */
function storage() {
  const rows = new Map();
  const later = (o, name) => setTimeout(() => o[name]?.());
  return { rows, open() {
    const open = { result: { createObjectStore() {}, transaction() {
      const tx = {}, ask = (f) => { const r = {}; queueMicrotask(() => { r.result = f(); }); later(tx, 'oncomplete'); return r; };
      tx.objectStore = () => ({ put: (v, copy = structuredClone(v)) => ask(() => void rows.set(v.id, copy)), delete: (id) => ask(() => void rows.delete(id)), count: () => ask(() => rows.size), getAll: () => ask(() => [...rows.values()]) });
      return tx;
    } } };
    later(open, 'onsuccess');
    return open;
  } };
}
const lost = () => Object.assign(new Error('Connection lost'), { code: 'transport' });
const no = (message, code = 'bad_request') => Object.assign(new Error(message), { code });
let count = 0;
/** The app opened anew: `disk` is what the last one left behind. */
async function open(disk = storage(), written) {
  const said = [], made = [], notes = [], told = [], left = [];
  const api = {
    answer: () => {}, settings: () => {}, layout: async () => {}, said, made, left,
    send: async (chat, content, _delivery, files, _voice, id, check) => { check?.(); left.push('message'); await api.answer(content[0].text); said.push([chat, content[0].text, files.length, id]); },
    look: () => {},
    // Read whole for what has arrived, and asked for nothing but its state while something may still be on its way.
    getSession: async (chat, after) => (after && await api.look(), Object.assign(said.filter((s) => s[0] === chat).map((s) => s[3]), { info: { last_seq: 0 } })),
    createSession: async (p) => { left.push('chat'); made.push(p); return { id: `chat${made.length}`, permission: 'default', private: !!p.private }; },
    updateSession: async (id, patch) => { left.push('settings'); await api.settings(patch); return { id, permission: 'default', ...patch }; },
  };
  globalThis.stand = { api, disk, notes, told, written };
  const file = join(scratch, `page-${count++}.mjs`);
  writeFileSync(file, ts.transpileModule(fixture, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText);
  return { ...(await import(file)), api, disk, notes, told };
}
const words = (text, files = []) => ({ content: [{ type: 'text', text }], files, delivery: 'steer', paneId: 'tile' });
/** So many turns, not so much time: a busy computer changes nothing. */
const settled = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r)); };
const waiting = (p, id) => (p.page.state.starting[id] ?? p.page.state.sessions[id])?.pending.filter((m) => !m.sent).map((m) => m.content[0].text) ?? [];
const starting = (p) => Object.keys(p.page.state.starting)[0];

test('without a connection messages wait in their chat, and go in order and once when there is one', async () => {
  const p = await open();
  p.page.chat('a'); p.page.net(false);
  for (const w of ['one', 'two', 'three']) await p.sendMessage('a', words(w));
  await settled();
  assert.deepEqual([waiting(p, 'a'), p.api.said, p.disk.rows.size], [['one', 'two', 'three'], [], 3]);
  assert.equal(p.told.at(-1), 3, 'a phone is told, so that it keeps trying when it is put away');
  p.page.net(true); p.page.net(true);
  await settled();
  assert.equal(p.told.at(-1), 0);
  assert.deepEqual([p.api.said.map((s) => s[1]), waiting(p, 'a'), p.disk.rows.size], [['one', 'two', 'three'], [], 0]);
});

test('an answer that got lost: the chat is asked first, so the message is there once', async () => {
  const p = await open();
  p.page.chat('a');
  const { send } = p.api;
  p.api.send = async (...args) => { await send(...args); p.api.send = send; p.page.net(false); throw lost(); };
  await p.sendMessage('a', words('once'));
  await settled();
  assert.deepEqual(waiting(p, 'a'), ['once'], 'nobody knows yet that it arrived');
  p.page.net(true);
  await settled();
  assert.deepEqual([p.api.said.length, p.page.state.sessions.a.pending, p.disk.rows.size], [1, [], 0]);
});

const entry = (seq, text, more) => ({ seq, ts: Date.now(), kind: 'user', content: [{ type: 'text', text }], ...more });

test('its place in the chat, also one that comes without an answer, takes the message and its copy away; the same words said before do not', async () => {
  const p = await open();
  p.page.chat('a'); p.page.net(false);
  await p.sendMessage('a', words('ok'));
  await settled();
  // Read again from the start, with an earlier "ok" from a terminal, which gives its messages no ID.
  p.page.history('a', entry(1, 'ok', { ts: Date.now() - 3_600_000 }), entry(2, 'ok', { client_id: 'another' }));
  await settled();
  assert.deepEqual([waiting(p, 'a'), p.disk.rows.size], [['ok'], 1]);
  p.page.history('a', entry(3, 'ok', { client_id: p.page.state.sessions.a.pending[0].id }));
  await settled();
  assert.deepEqual([waiting(p, 'a'), p.disk.rows.size], [[], 0]);
});

test('a no from the server stops that message alone, and says why where it stands', async () => {
  const p = await open();
  p.page.chat('a');
  p.api.answer = (text) => { if (text === 'two') throw no('Not possible here'); };
  for (const w of ['one', 'two', 'three']) await p.sendMessage('a', words(w));
  await settled();
  assert.deepEqual([p.api.said.map((s) => s[1]), waiting(p, 'a'), p.notes], [['one', 'three'], ['two'], []]);
  const [two] = p.page.state.sessions.a.pending.filter((m) => m.refused);
  assert.equal(two.refused, 'Not possible here');
  assert.equal(p.told.at(-1), 0, 'and is nothing a phone has to keep trying for');
  p.page.net(true); await settled();
  assert.equal(p.api.said.length, 2, 'a new connection does not try again what was refused');
  p.api.answer = () => {};
  p.retry('a', two.id); await settled();
  assert.deepEqual([p.api.said.at(-1).slice(1), waiting(p, 'a')], [['two', 0, two.id], []]);
});

test('more than a message can hold is said at once, without a try', async () => {
  const p = await open();
  p.page.chat('a');
  await p.sendMessage('a', words('all my photos', [{ name: 'photos.zip', mime: 'application/zip', data: { length: 70_000_000 } }]));
  await settled();
  assert.deepEqual([p.api.said, p.page.state.sessions.a.pending[0].refused], [[], 'Too large: 50 MB at most in one message']);
});

test('a chat the server has yet to make is made once, with its settings, before anything is said in it', async () => {
  const p = await open();
  p.page.tile({ type: 'chat', sessionId: null, draft: { permission: 'read_only' } });
  p.page.net(false);
  await p.startChat('tile', words('plan the garden'));
  await p.startChat('tile', words('and the shed'));
  await settled();
  assert.deepEqual([waiting(p, starting(p)), p.api.made.length], [['plan the garden', 'and the shed'], 0]);
  // The chat is made, and the connection goes before it knows what it may do.
  p.api.settings = () => { p.page.net(false); throw lost(); };
  p.page.net(true); await settled();
  assert.deepEqual([p.api.made.length, p.api.said, p.page.panes.tile.content.sessionId], [1, [], null]);
  const asked = [];
  p.api.settings = (patch) => { asked.push(patch.permission); };
  p.page.net(true); await settled();
  assert.deepEqual([p.api.made.length, asked, p.api.said.map((s) => s.slice(0, 2))], [1, ['read_only'], [['chat1', 'plan the garden'], ['chat1', 'and the shed']]]);
  assert.deepEqual([p.page.panes.tile.content.sessionId, starting(p), p.disk.rows.size], ['chat1', undefined, 0]);
});

// (The server works on what comes in one breath side by side: what has to be there first is waited for.)
test('a new chat has its settings and its tile on the server before its message leaves', async () => {
  const p = await open();
  p.page.tile({ type: 'chat', sessionId: null, draft: { permission: 'read_only' } });
  let settingsIn, tileIn;
  p.api.settings = () => new Promise((yes) => { settingsIn = yes; });
  p.api.layout = () => new Promise((yes) => { tileIn = yes; });
  await p.startChat('tile', words('plan the garden'));
  await settled();
  assert.deepEqual(p.api.left, ['chat', 'settings'], 'until then nobody knows what the chat may do');
  settingsIn(); await settled();
  assert.deepEqual(p.api.left, ['chat', 'settings', 'tile'], 'a page the agent shows goes beside it');
  tileIn(); await settled();
  assert.deepEqual(p.api.left, ['chat', 'settings', 'tile', 'message']);
  assert.deepEqual(p.api.said.map((s) => s.slice(0, 2)), [['chat1', 'plan the garden']]);
});

test('a tile that shows something else by now keeps it, and the message still arrives', async () => {
  const p = await open();
  p.page.tile({ type: 'chat', sessionId: null });
  p.page.net(false);
  await p.startChat('tile', words('First message'));
  p.page.showOther();
  p.page.net(true); await settled();
  assert.deepEqual([p.page.panes.tile.content.sessionId, p.api.said.map((s) => s.slice(0, 2))], ['other', [['chat1', 'First message']]]);
});

test('opened again, what waited is back in its chats and goes', async () => {
  const p = await open();
  p.page.chat('a'); p.page.tile({ type: 'chat', sessionId: null }); p.page.net(false);
  await p.sendMessage('a', words('one', [{ name: 'list.txt', mime: 'text/plain', data: 'QQ==' }]));
  await p.sendMessage('a', words('two'));
  await p.startChat('tile', words('plan the garden'));
  await settled();
  const again = await open(p.disk);
  again.page.tile({ type: 'chat', sessionId: null }); again.page.net(false);
  await settled();
  assert.deepEqual([waiting(again, 'a'), waiting(again, starting(again))], [['one', 'two'], ['plan the garden']]);
  again.page.net(true); await settled();
  assert.deepEqual(again.api.said.map((s) => s.slice(0, 3)).sort(), [['a', 'one', 1], ['a', 'two', 0], ['chat1', 'plan the garden', 0]]);
  assert.equal(p.disk.rows.size, 0);
});

test('opened again, what had arrived after all is not shown or sent a second time', async () => {
  const p = await open();
  p.page.chat('a'); p.page.net(false);
  await p.sendMessage('a', words('once')); await p.sendMessage('a', words('then this'));
  await settled();
  const [arrived] = p.page.state.sessions.a.pending;
  const again = await open(p.disk);
  // The chat is there before the storage has answered, and its history is known.
  again.page.chat('a'); again.page.history('a', entry(1, 'once', { client_id: arrived.id }));
  await settled();
  assert.deepEqual([again.api.said.map((s) => s[1]), waiting(again, 'a'), p.disk.rows.size], [['then this'], [], 0]);
});

test('closed after the server made the chat, it is not made twice', async () => {
  const p = await open();
  p.page.tile({ type: 'chat', sessionId: null, draft: { permission: 'read_only' } });
  p.api.settings = () => { p.page.net(false); throw lost(); };
  p.page.net(false);
  await p.startChat('tile', words('plan the garden'));
  await settled();
  p.page.net(true); await settled();
  const again = await open(p.disk);
  again.page.tile({ type: 'chat', sessionId: null }); again.page.chat('chat1', { permission: 'default' });
  await settled();
  assert.deepEqual([p.api.made.length, again.api.made.length, again.api.said.map((s) => s.slice(0, 2))], [1, 0, [['chat1', 'plan the garden']]]);
});

test('storage that never answers holds no message back, not even the first', async () => {
  const p = await open({ rows: new Map(), open: () => ({}) }, 'the first');
  await settled();
  assert.deepEqual(p.api.said.map((s) => s[1]), ['the first']);
  await p.sendMessage('a', words('the next'));
  await settled();
  assert.deepEqual(p.api.said.map((s) => s[1]), ['the first', 'the next']);
});

test('nothing of a private chat is written to the device', async () => {
  const p = await open();
  p.page.chat('a', { private: true }); p.page.tile({ type: 'chat', sessionId: null, draft: { private: true } }); p.page.net(false);
  await p.sendMessage('a', words('between you and me'));
  await p.startChat('tile', words('this too'));
  await settled();
  assert.deepEqual([p.disk.rows.size, p.page.state.sessions.a.pending[0].kept], [0, false]);
  p.page.net(true); await settled();
  assert.equal(p.api.said.length, 2);
});

test('another server gets nothing of it, and an answer that comes late changes nothing there', async () => {
  const p = await open();
  p.page.chat('a');
  let reject;
  p.api.answer = () => new Promise((_, no) => { reject = no; });
  await p.sendMessage('a', words('for home only'));
  await settled();
  p.page.to('office');
  p.api.answer = () => {};
  p.page.chat('a');
  reject(lost());
  await p.restore(); await settled();
  assert.deepEqual([p.api.said, p.page.state.sessions.a.pending, p.disk.rows.size], [[], [], 1]);
  p.page.to('home');
  await p.restore(); await settled();
  assert.deepEqual([p.api.said.map((s) => s[1]), p.disk.rows.size], [['for home only'], 0]);
});

test('signed out of a server nothing of it stays, paired anew it waits under the new name', async () => {
  const p = await open();
  p.page.chat('a'); p.page.net(false);
  await p.sendMessage('a', words('still to be said'));
  await settled();
  await p.move('home', 'home again');
  assert.deepEqual([...p.disk.rows.values()].map((k) => k.server), ['home again']);
  // What the device remembers by a server's name goes with it, another server's stays.
  globalThis.localStorage = Object.assign(Object.create({ removeItem(k) { delete this[k]; } }), { 'tessera.at.home again': '1', 'tessera.at.work': '1', 'other.home again': '1' });
  await p.move('home again');
  assert.equal(p.disk.rows.size, 0);
  assert.deepEqual(Object.keys(localStorage), ['tessera.at.work', 'other.home again']);
  delete globalThis.localStorage;
});

test('what was said aloud after the talk ended stays in the chat, and the talk is told', async () => {
  const p = await open();
  p.page.chat('a');
  const over = () => { throw new Error('Voice ended before this was sent'); };
  await assert.rejects(p.sendMessage('a', words('add milk'), { guard: over }), /Voice ended/);
  const [m] = p.page.state.sessions.a.pending;
  assert.deepEqual([p.api.said, m.content[0].text, m.refused], [[], 'add milk', 'Voice ended before this was sent']);
  p.retry('a', m.id); await settled();
  assert.deepEqual(p.api.said.map((s) => s[1]), ['add milk'], 'sent by hand, it needs no talk');
});

test('on a slow line what was sent stays until the server has nothing of it on its way, also over a lost connection', async () => {
  const p = await open(), shown = () => p.page.state.sessions.a.pending.map((m) => m.content[0].text);
  p.page.chat('a');
  let answer, asked = 0;
  p.api.look = () => { if (!asked++) throw lost(); return new Promise((yes) => { answer = yes; }); };
  await p.sendMessage('a', words('the shed door', [{ name: 'door.jpg', mime: 'image/jpeg', data: 'QQ==' }]));
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual([shown(), asked], [['the shed door'], 1], 'no answer is not a yes');
  await new Promise((r) => setTimeout(r, 1000));
  assert.deepEqual([shown(), asked], [['the shed door'], 2]);
  answer(); await settled();
  assert.deepEqual(shown(), []);
});

test('its bubble goes when the server has it, also when it wrote the words down differently', async () => {
  const p = await open();
  p.page.chat('a');
  await p.sendMessage('a', words('Use the typed key'));
  await settled();
  assert.deepEqual(p.page.state.sessions.a.pending.map((m) => m.sent), [true]);
  await new Promise((r) => setTimeout(r, 1050));
  assert.deepEqual(p.page.state.sessions.a.pending, []);
});
