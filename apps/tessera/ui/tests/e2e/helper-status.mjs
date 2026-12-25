// A real Solid consumer must never derive a helper's live state from history.
import { check, device, finish, mock, run, signIn } from './cdp.mjs';

export async function helperStatusChecks(p) {
  const rows = await p.eval(`(async () => {
    const [{ childStatus }, store] = await Promise.all([
      __mod('components/chat/Subagents.tsx'), __mod('lib/store.ts'),
    ]);
    const base = Object.values(store.state.sessions).find(s => s.info.kind === 'chat');
    const id = 'synthetic-status-child', pid = 'synthetic-status-parent';
    const ref = { sessionId: id, name: 'Status fixture', background: true };
    const solidURL = performance.getEntriesByType('resource').find(e => new URL(e.name).pathname.endsWith('/solid-js.js'))?.name;
    const { createRoot, createMemo } = await import(solidURL);
    return createRoot(dispose => {
      const rows = [], assert = (label, got, want) => rows.push([label, got, want]);
      let reads = 0;
      const report = (seq, text) => ({ kind: 'user', seq, ts: 1, author: 'subagent:' + id, get content() { reads++; return [{type:'text', text}]; } });
      const parent = { ...base, info: { ...base.info, id: pid }, entriesVersion: 0, entries: [] };
      store.setState('sessions', id, { ...base, info: { ...base.info, kind:'subagent', id, parent_id:pid, status:'running', steps:0 } });
      const status = createMemo(() => childStatus(parent, ref));
      assert('accepted at zero steps', status(), 'running');
      store.setState('sessions', id, 'info', 'helper_queued', true);
      assert('explicit slot wait', status(), 'waiting');
      store.setState('sessions', id, 'info', 'status', 'idle');
      assert('zero-step answer off-page, stale queue bit ignored', status(), 'ok');
      assert('known child does not inspect reports', reads, 0);
      dispose();
      store.setState('sessions', id, undefined);
      assert('missing child, no report', childStatus(parent, ref), 'unknown');
      parent.entries.push(report(1, 'Review complete.'));
      assert('missing child, saved report', childStatus(parent, ref), 'ok');
      for (let n = 0; n < 40; n++) childStatus(parent, ref);
      assert('the report is indexed once', reads, 1);
      parent.entries.push(report(2, 'The subagent did not finish.'));
      assert('only the newer report changes the fallback', childStatus(parent, ref), 'error');
      assert('append does not read old reports again', reads, 2);
      parent.entries = [];
      assert('pruned report cannot set the outcome', childStatus(parent, ref), 'unknown');
      return rows;
    });
  })()`);
  for (const [label, got, want] of rows) check(got === want, `helper status ${label}`, { got, want });
}

if (process.argv[1]?.endsWith('/helper-status.mjs')) run(async () => {
  await mock('/__mock/reset');
  const p = await device();
  await signIn(p, 'Helper status');
  await helperStatusChecks(p);
  await p.close();
  finish();
});
