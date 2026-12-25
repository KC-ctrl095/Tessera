// A day with a busy server in a minute: what nobody looks at doesn't stay in the page.
import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';

const model = { provider: 'claude-code', model: 'opus' }, usage = { input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 };
let salt = 0;
const text = (n) => { let s = ''; while (s.length < n) s += `${(Math.imul(++salt, 2654435761) >>> 0).toString(36)} `; return s.slice(0, n); };
const chats = (name, n) => Array.from({ length: n }, (_, i) => ({ id: `ses_${name}${i}`, seq: 0, revision: 1 }));
const info = (c) => ({ id: c.id, revision: c.revision, title: c.id, kind: 'chat', cwd: '/home/demo', model, thinking: 'high', permission: 'auto', status: 'running', members: [], created_at: 1, updated_at: Date.now(), last_seq: c.seq, usage, context: { tokens: 1000, window: 200000, compactions: 0 }, pinned: false, archived: false, preview: '', private: false, steps: 0, fast: false });
const entry = (c, body) => ({ seq: ++c.seq, ts: Date.now(), ...body });
/** One command, what it writes and its result: 16 events. */
function step(c) {
  const call = `call_${c.id}_${c.seq}`, added = (body) => ({ type: 'entry_added', session_id: c.id, entry: entry(c, body) });
  const events = [
    added({ kind: 'assistant', content: [{ type: 'text', text: text(200) }, { type: 'tool_call', id: call, name: 'bash', arguments: { command: 'make' } }], model, stop: 'tool_use', usage }),
    { type: 'tool_started', session_id: c.id, call_id: call, name: 'bash' },
    ...Array.from({ length: 12 }, () => ({ type: 'tool_output', session_id: c.id, call_id: call, chunk: text(700) })),
    added({ kind: 'tool_result', call_id: call, tool: 'bash', content: [{ type: 'text', text: text(3000) }], is_error: false }),
  ];
  c.revision++;
  return [...events, { type: 'session_updated', session: info(c) }];
}

run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device();
  await p.viewport(1440, 900);
  await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__urls = new Set();
    const make = URL.createObjectURL.bind(URL), drop = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (b) => { const u = make(b); __urls.add(u); return u; };
    URL.revokeObjectURL = (u) => { __urls.delete(u); drop(u); };` });
  await signIn(p, 'Memory');
  const store = (code) => p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/workspace.ts')]).then(async ([s, w]) => { ${code} })`);
  const work = async (list, events) => {
    for (let sent = 0, i = 0; sent < events; ) {
      const batch = [];
      while (batch.length < 960) batch.push(...step(list[i++ % list.length]));
      await mock('/__mock/events', batch);
      sent += batch.length;
    }
    await p.waitFor(`__mod('lib/store.ts').then((s) => ${JSON.stringify(list.map((c) => [c.id, c.seq]))}.every(([id, seq]) => s.state.sessions[id]?.info.last_seq >= seq))`, 30000);
  };
  const heap = async () => {
    for (let i = 0; i < 3; i++) { await p.send('HeapProfiler.collectGarbage'); await sleep(150); }
    return (await p.send('Runtime.getHeapUsage')).usedSize / 1048576;
  };

  const far = chats('far', 12);
  await mock('/__mock/events', far.map((c) => ({ type: 'session_updated', session: info(c) })));
  await work(far, 2000);
  const before = await heap();
  await work(far, 10000);
  const grown = (await heap()) - before;
  check(grown < 2, '10,000 events of chats nobody opened leave less than 2 MB behind', { grown });

  const near = chats('near', 2);
  await mock('/__mock/chats', near.map((c) => { const entries = [entry(c, { kind: 'user', content: [{ type: 'text', text: 'Go' }] })]; return { info: info(c), entries }; }));
  const show = (ids) => store(`const ids = ${JSON.stringify(ids)}; for (const id of ids) { await s.ensureLoaded(id); w.openSession(id, { beside: true }); } for (const p of Object.values(w.workspace.panes)) if (!ids.includes(p.content.sessionId)) w.closePane(p.id);`);
  await show(near.map((c) => c.id));
  await sleep(400);
  await show([]);
  await work(near, 10000);
  await sleep(300);
  const kept = await store(`return ${JSON.stringify(near.map((c) => c.id))}.map((id) => { const c = s.state.sessions[id]; return [c.loaded, c.entries.length, c.hasOlderHistory, c.entries.at(-1).seq]; })`);
  check(kept.every(([loaded, n, older, last], i) => loaded && n >= 120 && n <= 420 && older && last === near[i].seq), 'a chat that works on in no tile keeps its newest page and knows of the rest', kept);

  // A closed tile's view goes with it, not a minute later. The last one may stay until the next: the page still knows where the keyboard was.
  await p.eval('window.__gone = [], null');
  for (let i = 0; i < 4; i++) {
    await show(near.map((c) => c.id));
    await sleep(600);
    await p.eval(`__gone.push(...[...document.querySelectorAll('.transcript')].map((e) => new WeakRef(e))), null`);
    await show([]);
    await sleep(600);
  }
  await heap();
  const views = await p.eval('[__gone.length, __gone.filter((r) => r.deref()).length]');
  check(views[0] === 8 && views[1] <= 1, 'nothing of the chats closed before the last one stays in the page', { opened: views[0], left: views[1] });

  const urls = () => p.eval('__urls.size');
  const had = await urls();
  await p.eval(`__mod('lib/fileOpen.ts').then((f) => f.viewPicture({ name: 'a.png', mime: 'image/png', text: 'x' }))`);
  const open = await urls();
  await p.eval(`__mod('lib/viewer.ts').then((v) => v.closeViewer())`);
  await sleep(100);
  check(open === had + 1 && (await urls()) === had, 'the copy of a picture goes with its viewer', { had, open, after: await urls() });
  finish();
});
