// What is pressed without a network and done later (lib/outbox.ts `keep`, lib/actions.ts): the real functions, a stand-in for
// the server. How the server's clock of a turn moves is from crates/core: listening.rs `count_wait` (since += ms, waited_ms += ms)
// and engine.rs `appended` (a message read in the turn: since = its time, waited_ms = 0).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const parts = (path, pick) => {
  const file = ts.createSourceFile(path, readFileSync(new URL(`../src/lib/${path}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  return file.statements.filter((n) => pick(n.name?.text ?? n.declarationList?.declarations[0]?.name.text, n.getText(file))).map((n) => n.getText(file)).join('\n').replaceAll('export ', '');
};
const outbox = parts('outbox.ts', (name, text) => ['unanswered', 'waiters', 'keep', 'deleteChat'].includes(name) || /^onBootstrapped\(\(\) => waiters/.test(text));
const actions = parts('actions.ts', (name) => ['abortSession', 'requestClosePane', 'replaceWithNewChat', 'leavePrivate', 'samePane', 'paneSessionId', 'turnOf'].includes(name));

let n = 0;
async function world() {
  const code = `
const state = { conn: { state: 'connected' }, server: { scoped_stop: true }, sessions: {} };
const said = [], asked = [], closed = [], made = [], waits = {};
class RpcError extends Error { constructor(code, m) { super(m); this.code = code; } }
const booted = [], onBootstrapped = (f) => booted.push(f);
const setKept = (f) => { const next = f({ ...waits }); for (const k of Object.keys(waits)) delete waits[k]; Object.assign(waits, next); };
const serverGeneration = () => 0, workspaceServer = () => 'a', signInGeneration = () => 0;
const chatInfo = (id) => state.sessions[id];
const toastError = (e, t) => said.push(t + ': ' + e.message), toast = (t) => said.push(t.message);
const api = { abort: async (id, how) => void asked.push([how, id]), deleteSession: async (id) => { asked.push(['delete', id]); delete state.sessions[id]; } };
const confirmPrivateDelete = async () => true, confirmDialog = confirmPrivateDelete, staysOf = async () => '', dropAll = () => {};
const subagentParts = { load: async () => null }, startingIn = () => undefined;
const workspace = { panes: { t: { content: { type: 'chat', sessionId: 'p', draft: { private: true } } } }, focused: () => 't' };
let revision = 0; const paneReplacement = () => revision, isPrivatePane = (id) => !!workspace.panes[id].content.draft?.private;
const closePane = (id) => { if (!workspace.panes[id]) return; closed.push(JSON.stringify(workspace.panes[id].content)); delete workspace.panes[id]; };
const newChat = ({ pane }) => made.push(JSON.stringify(workspace.panes[pane]?.content)), focusComposer = () => {};
const box = (() => { ${outbox} return { keep, dropAll, deleteChat }; })(), outbox = { get: () => box };
const keep = (id, what, act) => outbox.get().keep(id, what, act);
${actions}
export const w = { state, said, asked, closed, made, waits, workspace, abortSession, requestClosePane, replaceWithNewChat, deleteChat: box.deleteChat,
  show: (content) => { revision++; workspace.panes.t.content = content; },
  net: async (up, first) => { state.conn.state = up ? 'connected' : 'offline'; first?.(); if (up) booted.forEach((f) => f()); await new Promise((r) => setTimeout(r, 5)); } };
// ${n++}`;
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  return (await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)).w;
}
const chat = (more) => ({ id: 'c', title: 'Build', status: 'running', last_seq: 7, waited_ms: 0, now: { since: 1_000 }, ...more });

test('Stop, pressed without a network, stops the turn that ran', async () => {
  const w = await world();
  w.state.sessions.c = chat();
  await w.net(false);
  const done = w.abortSession('c', 'turn');
  assert.deepEqual(w.waits, { c: 'Stop waits for the network' });
  await w.net(true);
  await done;
  assert.deepEqual([w.asked, w.said, w.waits], [[['abort_turn', 'c']], [], {}]);
});

test('…also when a card of that turn was answered meanwhile (its clock goes on by the time it waited)', async () => {
  const w = await world();
  w.state.sessions.c = chat({ status: 'awaiting_approval' });
  await w.net(false);
  const done = w.abortSession('c', 'turn');
  w.state.sessions.c = chat({ waited_ms: 9_000, now: { since: 10_000 } }); // The same turn, at work again.
  await w.net(true);
  await done;
  assert.deepEqual([w.asked, w.said], [[['abort_turn', 'c']], []], 'the agent works on, and nobody says so');
});

test('…also when that turn read a message meanwhile (its clock begins anew): it is stopped, or somebody hears that it was not', async () => {
  const w = await world();
  w.state.sessions.c = chat();
  await w.net(false);
  const done = w.abortSession('c', 'turn');
  w.state.sessions.c = chat({ last_seq: 8, now: { since: 60_000 } });
  await w.net(true);
  await done;
  assert.ok(w.asked.length || w.said.length, 'Stop was promised, not done, and nobody says so');
});

// The turn is over by the time there is a network, and what it had started goes on (`waits`, chat_now.rs).
for (const [name, scope, was, asked] of [
  ['of the agent and its helpers', 'chat', 'idle', [['abort', 'c']]],
  ['of all agents', 'all', 'idle', [['abort_all', 'c']]],
  ['of the turn alone', 'turn', 'idle', []],
  ['of a chat that was deleted', 'chat', null, []],
])
  test(`Stop ${name}, pressed without a network, when the agent's own turn is over by the time there is one`, async () => {
    const w = await world();
    w.state.sessions.c = chat();
    await w.net(false);
    const done = w.abortSession('c', scope);
    if (was) w.state.sessions.c = chat({ status: was, last_seq: 9, now: { waits: '3 helpers working' } });
    else delete w.state.sessions.c;
    await w.net(true);
    await done;
    assert.deepEqual([w.asked, w.said, w.waits], [asked, [], {}]);
  });

for (const [name, act] of [['Close & delete', 'requestClosePane'], ['New chat', 'replaceWithNewChat']])
  test(`${name} of a private chat without a network leaves alone what stands in its tile by the time there is one`, async () => {
    const w = await world();
    w.state.sessions.p = { id: 'p', private: true };
    await w.net(false);
    const done = w[act]('t');
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(w.waits, { p: 'Delete waits for the network' });
    // Hours pass. A press on another chat in the list shows it in this tile (workspace.ts `place`).
    w.show({ type: 'chat', sessionId: 'other' });
    await w.net(true);
    await done;
    assert.deepEqual(w.asked, [['delete', 'p']]);
    assert.deepEqual([w.closed, w.made], [[], []], 'the tile of another chat was taken');
  });

test('Delete, pressed without a network, leaves a chat alone that went on meanwhile', async () => {
  const w = await world();
  w.state.sessions.c = chat({ status: 'idle' });
  await w.net(false);
  const done = w.deleteChat('c');
  await new Promise((r) => setTimeout(r, 5));
  // On the tablet the same person worked on in it for an hour.
  w.state.sessions.c = chat({ status: 'idle', last_seq: 60 });
  await w.net(true);
  await done;
  assert.deepEqual(w.asked, [], 'what was written since is gone for good');
  assert.ok(w.said.length, 'and somebody hears that it was not deleted');
});

for (const [name, now] of [['its tile went with it (session_removed comes first)', null], ['its tile shows it still', undefined], ['it ended as the server started again', { type: 'chat', sessionId: null, draft: { private: true, ended: true } }]])
  test(`Close & delete of a private chat closes its tile: ${name}`, async () => {
    const w = await world();
    w.state.sessions.p = { id: 'p', private: true };
    await w.net(false);
    const done = w.requestClosePane('t');
    await new Promise((r) => setTimeout(r, 5));
    if (now) w.show(now);
    await w.net(true, () => { if (now === null) delete w.workspace.panes.t; });
    await done;
    assert.equal(w.workspace.panes.t, undefined);
  });
