// Who belongs to which chat (src/lib/kin.ts): every turn on a page asks, and the list of all chats is read once for all.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as solid from 'solid-js/dist/solid.js';
import ts from 'typescript';

// The browser's store: Node would take the one for servers, which nothing follows.
const from = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { createStore, reconcile, produce } = await import(`data:text/javascript,${encodeURIComponent(from('../node_modules/solid-js/store/dist/store.js')
  .replace(/from ["']solid-js["']/g, `from ${JSON.stringify(import.meta.resolve('solid-js/dist/solid.js'))}`))}`);
const js = ts.transpileModule(from('../src/lib/kin.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const isBusy = (s) => !!s && ['running', 'awaiting_approval', 'compacting'].includes(s.status);

/** The module over a list of chats, and how often that list was gone through. */
function fixture(chats) {
  const [state, setState] = createStore({ sessions: Object.fromEntries(chats.map((i) => [i.id, { info: i }])) });
  const read = { passes: 0 };
  const sessions = new Proxy(state.sessions, {
    ownKeys: (t) => (read.passes++, Reflect.ownKeys(t)),
    getOwnPropertyDescriptor: (t, k) => ({ ...Reflect.getOwnPropertyDescriptor(t, k), configurable: true }),
  });
  const kin = {};
  new Function('exports', 'require', js)(kin, (id) => id === 'solid-js' ? solid : { isBusy, state: { sessions } });
  return { kin, read, state, put: (i) => setState('sessions', i.id, (s) => s ? { ...s } : { info: i }), set: (id, info) => setState('sessions', id, 'info', reconcile({ ...state.sessions[id].info, ...info })),
    drop: (id) => setState('sessions', produce((d) => void delete d[id])) };
}
const chat = (n, more) => ({ id: `chat:${n}`, kind: 'chat', status: 'idle', created_at: n, title: `Chat ${n}`, ...more });

test('a page of two hundred turns goes through the list of all chats once', () => {
  const chats = Array.from({ length: 1000 }, (_, n) => chat(n));
  chats.push(chat('b', { kind: 'subagent', parent_id: 'chat:5', created_at: 9, status: 'running' }), chat('a', { kind: 'subagent', parent_id: 'chat:5', created_at: 3 }),
    chat('review', { kind: 'subagent', parent_id: 'chat:5', internal: true, status: 'running' }), chat('bot', { status: 'running', working_for: { session_id: 'chat:5', since: 1 } }));
  const f = fixture(chats);
  let asked = 0, seen;
  solid.createRoot(() => {
    for (let turn = 0; turn < 200; turn++) solid.createMemo(() => {
      asked++;
      seen = [f.kin.childSessions('chat:5').map((i) => `${i.id} ${i.status}`), f.kin.botsWorkingFor('chat:5').map((i) => i.id), f.kin.reviewingMemory('chat:5')];
    });
  });
  assert.deepEqual(seen, [['chat:a idle', 'chat:b running'], ['chat:bot'], true]);
  assert.deepEqual([f.read.passes, asked], [1, 200]);
  // What changes at any other chat is no news to this one, and the list isn't read again for it.
  for (let n = 10; n < 60; n++) f.set(`chat:${n}`, { status: 'running', title: `Now ${n}`, preview: 'Something' });
  assert.deepEqual([f.read.passes, asked], [1, 200]);
  // One more chat: it is read again, once, and nobody has to look at what they show.
  f.put(chat(2000));
  assert.deepEqual([f.read.passes, asked], [2, 200]);
  // Its own helper ended: they look again, the list stays.
  f.set('chat:b', { status: 'idle' });
  assert.deepEqual([f.read.passes, asked, seen[0][1]], [2, 400, 'chat:b idle']);
  f.set('chat:bot', { status: 'idle', working_for: null });
  assert.deepEqual([seen[1], f.read.passes], [[], 3]);
});

test('it is the same list as one that goes through all chats each time', () => {
  let seed = 3;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
  const some = () => ({ kind: random(2) ? 'subagent' : 'chat', status: ['idle', 'running', 'compacting'][random(3)], created_at: random(50), archived: !random(4), internal: !random(5) || undefined,
    parent_id: random(3) ? `chat:${random(4)}` : null, working_for: random(4) ? null : { session_id: `chat:${random(4)}`, since: random(50) } });
  const f = fixture(Array.from({ length: 12 }, (_, n) => chat(n, some())));
  for (let step = 0; step < 600; step++) {
    const n = random(20), id = `chat:${n}`;
    if (!f.state.sessions[id]) f.put(chat(n, some()));
    else if (random(5)) f.set(id, some());
    else f.drop(id);
    const all = Object.values(f.state.sessions).map((s) => s.info);
    for (let p = 0; p < 4; p++) {
      const parent = `chat:${p}`;
      assert.deepEqual([...f.kin.childSessions(parent)].map((i) => i.id), all.filter((i) => i.parent_id === parent && i.kind === 'subagent' && !i.internal).sort((a, b) => a.created_at - b.created_at).map((i) => i.id));
      assert.deepEqual([...f.kin.botsWorkingFor(parent)].map((i) => i.id), all.filter((i) => i.working_for?.session_id === parent && !i.archived && isBusy(i)).sort((a, b) => a.working_for.since - b.working_for.since).map((i) => i.id));
      assert.equal(f.kin.reviewingMemory(parent), all.some((i) => i.internal && i.parent_id === parent && isBusy(i)));
    }
  }
});
