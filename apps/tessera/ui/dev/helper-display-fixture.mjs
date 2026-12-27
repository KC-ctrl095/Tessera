// Synthetic 6705dc6-shaped payloads. No helper_owner or future capabilities.
export function helperDisplayFixture(mode, { createSession, addEntry, emitSession, broadcast, state }) {
  if (mode === 'pulse' || mode === 'finish' || mode === 'answer') {
    const f = state.helperDisplayFixture;
    if (!f) throw new Error('Seed helper display first');
    if (mode === 'pulse') {
      for (const rec of [f.parent, f.children[0]]) broadcast({ type: 'stream_delta', session_id: rec.info.id, delta: { index: 0, part: 'text', text: 'Synthetic streamed progress. ' } });
    } else {
      for (const child of f.children) {
        delete child.info.helper_queued;
        child.info.status = mode === 'answer' ? 'idle' : 'interrupted';
        emitSession(child);
      }
    }
    return { id: f.parent.info.id, children: f.children.map(c => c.info.id) };
  }
  if (mode === 'associate') {
    const f = state.helperDisplayFixture;
    if (!f) throw new Error('Seed helper display first');
    f.children.forEach((rec, i) => addEntry(f.parent, { kind: 'tool_result', call_id: f.calls[i], name: 'agent', content: [{ type: 'text', text: 'Synthetic started helper.' }], is_error: false, details: { subagents: [{ name: rec.info.title.replace(/^↳\s*/, ''), session_id: rec.info.id, background: true }] } }));
    return { id: f.parent.info.id, children: f.children.map(c => c.info.id), calls: f.calls };
  }
  if (mode === 'claude-answering') { // the servers answer again
    const { parent } = state.helperDisplayFixture;
    delete parent.info.waiting;
    delete parent.info.retry_at;
    emitSession(parent);
    return { id: parent.info.id };
  }
  if (mode.startsWith('claude-waiting') || mode === 'claude-background') return claudeBackground(mode, { createSession, addEntry, emitSession, state });
  const native = mode.startsWith('native') || mode === 'old-reports';
  const model = native ? { provider: 'anthropic', model: 'claude-sonnet-5-5' } : { provider: 'claude-code', model: 'sonnet' };
  const parent = createSession({ title: `Legacy ${mode} helpers`, model, status: 'running' });
  const base = Date.now() - 15000;
  const calls = [];
  const call = (id, name, args, ts) => {
    calls.push(id);
    addEntry(parent, { kind: 'assistant', ts, model, stop: 'tool_use', content: [{ type: 'tool_call', id, name, arguments: args }] });
  };
  const child = (name, status, created, parent_call, queued = false) => {
    const rec = createSession({ title: `↳ ${name}`, kind: 'subagent', parent_id: parent.info.id, model: native ? model : mode === 'bridge' ? { provider: 'openai-codex', model: 'gpt-6.1-sol' } : model, status });
    Object.assign(rec.info, { created_at: created, updated_at: Date.now(), steps: status === 'running' && !queued ? 2 : 0, ...(parent_call ? { parent_call } : {}), ...(queued ? { helper_queued: true } : {}) });
    addEntry(rec, { kind: 'user', content: [{ type: 'text', text: 'Synthetic helper task. Read this fixture only.' }] });
    emitSession(rec);
    return rec;
  };
  let children;
  if (mode === 'old-reports') {
    const old = Date.now() - 2 * 24 * 60 * 60 * 1000;
    children = ['First finished helper', 'Second finished helper'].map((name, i) => {
      const id = `old-start-${i}`;
      call(id, 'agent', { tasks: [{ name }] }, old);
      const rec = child(name, 'idle', old, id);
      rec.info.helper_owner = 'tessera';
      addEntry(rec, { kind: 'assistant', ts: old, model, stop: 'stop', content: [{ type: 'text', text: 'OK' }] });
      addEntry(parent, { kind: 'user', ts: old, author: `subagent:${rec.info.id}`, content: [{ type: 'text', text: `[Report from subagent "${name}" · 0 steps]\n\nOK` }] });
      emitSession(rec);
      return rec;
    });
    for (let i = 0; i < 205; i++) addEntry(parent, { kind: 'notice', level: 'info', text: 'Later activity in the chat.' });
    parent.info.status = 'idle';
  } else if (mode === 'native-ambiguous') {
    calls.push('display-same-first', 'display-same-second');
    addEntry(parent, { kind: 'assistant', ts: base, model, stop: 'tool_use', content: calls.map(id => ({ type: 'tool_call', id, name: 'agent', arguments: { tasks: [{ name: 'Repeated helper', prompt: 'Synthetic' }] } })) });
    children = [child('Repeated helper', 'running', base + 100), child('Repeated helper', 'running', base + 200)];
  } else if (mode === 'native-overlap') {
    call('display-earlier', 'agent', { tasks: [{ name: 'Repeated helper', prompt: 'Synthetic' }] }, base);
    call('display-later', 'agent', { tasks: [{ name: 'Repeated helper', prompt: 'Synthetic' }] }, base + 1000);
    children = [child('Repeated helper', 'running', base + 100)];
  } else if (native) {
    call('display-old', 'agent', { tasks: [{ name: 'First native helper', prompt: 'Synthetic' }] }, base);
    call('display-new', 'agent', { tasks: [{ name: 'Second native helper', prompt: 'Synthetic' }] }, base + 5000);
    children = [child('First native helper', 'running', base + 100), child('Second native helper', 'running', base + 5100, undefined, true)];
  } else if (mode === 'bridge') {
    call('display-bridge', 'agents', { action: 'start', tasks: [{ name: 'GPT running helper' }, { name: 'GPT queued helper' }] }, base);
    children = [child('GPT running helper', 'running', base + 100, calls[0]), child('GPT queued helper', 'running', base + 200, calls[0], true)];
  } else {
    call('display-cli', 'Agent', { description: 'CLI native helper', subagent_type: 'Explore', prompt: 'Synthetic' }, base);
    children = [child('CLI native helper', 'running', base + 100, calls[0])];
    call('display-metadata', 'Task', { description: 'Older background helper', subagent_type: 'Explore', prompt: 'Synthetic' }, base + 3000);
    addEntry(parent, { kind: 'tool_result', call_id: 'display-metadata', name: 'Task', content: [{ type: 'text', text: 'Started in background.' }], is_error: false, details: { subagent: { description: 'Older background helper', type: 'Explore', background: true, tool_uses: 0, status: 'running' } } });
    call('display-approval', 'Task', { description: 'Helper awaiting approval', prompt: 'Synthetic', subagent_type: 'general-purpose' }, base + 4000);
    parent.approvals.push({ id: 'display-approval-request', call_id: 'display-approval', tool: 'Task', summary: 'Start helper', arguments: { description: 'Helper awaiting approval' }, reason: 'Synthetic approval' });
  }

  emitSession(parent);
  state.helperDisplayFixture = { parent, children, calls };
  return { id: parent.info.id, children: children.map(c => c.info.id), calls };
}

/**
 * One of Claude Code's own agents works on while its chat is idle, with one background command and a
 * message that waits for the work to end (`claude-background`); or a turn that is asking Claude's
 * busy servers again (`claude-waiting`: `SessionInfo.waiting`, nothing written to the chat;
 * `claude-waiting-long`: and Claude Code says that it takes 40 seconds until then).
 */
function claudeBackground(mode, { createSession, addEntry, emitSession, state }) {
  const model = { provider: 'claude-code', model: 'sonnet' };
  const waiting = mode.startsWith('claude-waiting');
  const parent = createSession({ title: waiting ? 'Busy servers' : 'Watch the nightly build', model, status: waiting ? 'running' : 'idle' });
  const say = (rec, stop, ...content) => addEntry(rec, { kind: 'assistant', model, stop, usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, content: content.map((c) => typeof c === 'string' ? { type: 'text', text: c } : c) });
  addEntry(parent, { kind: 'user', content: [{ type: 'text', text: waiting ? 'Summarise the release notes.' : 'Start the build and have someone watch it. Tell me when it is done.' }] });
  if (waiting) {
    parent.info.waiting = 'Claude is busy, trying again (2 of 10)';
    if (mode === 'claude-waiting-long') parent.info.retry_at = Date.now() + 40000;
    emitSession(parent);
    state.helperDisplayFixture = { parent, children: [], calls: [] };
    return { id: parent.info.id, children: [], calls: [] };
  }
  const call = 'toolu_watch_build';
  say(parent, 'tool_use', 'The build runs. A helper watches it.', { type: 'tool_call', id: call, name: 'Agent', arguments: { description: 'Watch the build', prompt: 'Follow the build log and report when it ends.', subagent_type: 'general-purpose', run_in_background: true } });
  const child = createSession({ title: '↳ Watch the build', kind: 'subagent', parent_id: parent.info.id, model, status: 'running' });
  Object.assign(child.info, { parent_call: call, helper_owner: 'claude_code', role: 'general-purpose', steps: 3, created_at: Date.now() - 95000 });
  addEntry(child, { kind: 'user', content: [{ type: 'text', text: 'Follow the build log and report when it ends.' }] });
  say(child, 'tool_use', 'Following the log.', { type: 'tool_call', id: 'toolu_watch_log', name: 'Bash', arguments: { command: 'tail -f build.log', description: 'Follow the build log' } });
  // What a client that opens the chat gets: the command it is in, as a turn's snapshot has it.
  child.doing = { content: [], model, running_tools: [{ call_id: 'toolu_watch_log', name: 'Bash', args: { description: 'Follow the build log' }, since: Date.now() - 80000, output: '' }] };
  emitSession(child);
  addEntry(parent, { kind: 'tool_result', call_id: call, name: 'Agent', is_error: false, content: [{ type: 'text', text: 'Async agent launched successfully.' }], details: { subagent: { type: 'general-purpose', description: 'Watch the build', background: true, status: 'running' }, subagents: [{ name: 'Watch the build', session_id: child.info.id, background: true }] } });
  say(parent, 'stop', 'The build is running and a helper is watching it. You get the result here as soon as it ends.');
  parent.info.background_jobs = 1;
  parent.followups.push({ client_id: 'held-1', content: [{ type: 'text', text: 'Also check the unit tests when it is through.' }] });
  emitSession(parent);
  state.helperDisplayFixture = { parent, children: [child], calls: [call] };
  return { id: parent.info.id, children: [child.info.id], calls: [call] };
}
