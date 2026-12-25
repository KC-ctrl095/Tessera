import { check, device, finish, mock, run, signIn, sleep } from './cdp.mjs';
run(async () => {
  await mock('/__mock/reset');
  await mock('/__mock/mosaics/reset');
  const p = await device();
  await p.viewport(1440,900);
  await signIn(p, 'Late missing chat');
  const result = await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/workspace.ts')]).then(async ([s,w]) => {
    const original = s.api.getSession;
    let reject;
    s.api.getSession = id => id === 'missing-late' ? new Promise((_,no) => reject = no) : original(id);
    const pane = w.openSession('missing-late', {pane:w.workspace.focused()});
    await new Promise(r => setTimeout(r,100));
    w.openSession('ses_7d3a91e5c4b2', {pane});
    reject({code:'not_found'});
    await new Promise(r => setTimeout(r,100));
    s.api.getSession = original;
    return w.workspace.panes[pane].content.sessionId;
  })`);
  check(result === 'ses_7d3a91e5c4b2', 'late missing chat response does not clear a newer selected chat', result);

  // An answer lost on the way (in the apps an event can go missing without the connection dropping): once the
  // chat says it is done and holds more than this device shows, it catches up by itself, without reopening.
  const gap = await p.eval(`Promise.all([__mod('lib/store.ts'), __mod('lib/backend.ts'), __mod('lib/liveness.ts')]).then(async ([s, b]) => {
    const id = 'ses_7d3a91e5c4b2';
    for (let i = 0; i < 40 && !s.state.sessions[id]?.loaded; i++) await new Promise(r => setTimeout(r, 100));
    const full = s.state.sessions[id].entries.length;
    s.setState('sessions', id, 'entries', (l) => l.slice(0, -1));
    const cut = s.state.sessions[id].entries.length;
    // The turn as this device saw it: working, then done (its last item lost on the way).
    b.backend.events.emit({ type: 'session_updated', session: { ...s.state.sessions[id].info, status: 'running' } });
    b.backend.events.emit({ type: 'session_updated', session: { ...s.state.sessions[id].info, status: 'idle' } });
    for (let i = 0; i < 40 && s.state.sessions[id].entries.length < full; i++) await new Promise(r => setTimeout(r, 100));
    return { full, cut, after: s.state.sessions[id].entries.length };
  })`);
  check(gap.cut === gap.full - 1 && gap.after === gap.full, 'a finished chat missing its last item catches up by itself', gap);
  await p.close();
  finish();
});
