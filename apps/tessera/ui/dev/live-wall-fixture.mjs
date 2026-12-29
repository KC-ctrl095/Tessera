// A turn still at work after a long wall of steps: the agent said what it would do, then read,
// searched and ran commands with reasoning in between, and one step is running now. Tests drive it:
//   phase 'seed' { steps = 14, notes = 1, id?, bot?, claude?, helper?, history?, compaction? }: the chat, running,
//     `steps` steps done (the last one running); `notes: 0` skips narration; `activity: 'job' | 'long'` picks
//     the last call for a capture; `bot`: a bot's chat; `claude`: a Claude Code chat (its tool
//     names); `helper`: a helper's transcript (of `parent`; `linked`: started by the newest `agent` call there); `room`: a room in which the first bot has the word; `history`:
//     that many earlier exchanges before it;
//     `activity: 'recall'` reproduces a one-step chat search, `elapsed` sets its age in ms,
//     `turn: [{ say?, think?, calls?: [[name, args, error?, details?, text?]] }]` writes the turn out instead (one reply each;
//     the last call is the one running, unless `between: true`; `output` is what it has printed), `task` is the chat's plan, `title` and `ask` its words
//     (`author: 'job:…'`: a scheduled task's),
//   'step' { n = 1 }: the running step finishes and the next one starts, n times;
//   'call' { call?: [name, args] }: the running step finishes, and this one starts (none: the agent is between two steps);
//   'print' { text }: the running step prints this, and it is its result once it finishes;
//   'ask' { text }: the person's next message, after a turn that has ended: the agent is at work again;
//   'asked': …and the model is asked: nothing of its reply has come yet;
//   'prepare' { machine?, call?: [name, args] }: the agent starts writing its next call (streamed, not committed);
//   'say' { text, call?: [name, args] }: the agent says something and goes on with a step (`call`: with this one, and the
//     message has ended but is not saved before the next phase);
//   'extras': a drawing in the chat, a shared file, then a step that waits for approval;
//   'approve' { command?, reason? } and 'fail': put the current step in approval, or fail it and start the next one;
//   'answer' { text, thinking? }: stream another piece of the final answer, optionally preceded by reasoning;
//   'busy' { wait?, tried = 1 }: the model takes no more requests and is asked again in `wait` ms (without it: it answers);
//   'finish' { text?, error?, notice? }: commit the streamed answer (or supply one), then end the turn; `error`: without an
//     answer, and this is what the chat says about it; `notice`: what the harness says under it.
const STEPS = [
  ['skill', { name: 'chapter-audit' }],
  ['task', { goal: 'Check every chapter against the parts list and the repair rules' }],
  ['glob', { pattern: 'handbook/**/*.md' }],
  ['bash', { command: 'date --iso-8601=seconds; ls handbook' }],
  ['read', { path: 'handbook/part_11/repairs.md' }],
  ['read', { path: 'handbook/part_11/parts_list.md' }],
  ['grep', { pattern: 'nut|bolt', path: 'handbook/rules.md' }],
  ['read', { path: 'handbook/part_10/repairs.md' }],
  ['grep', { pattern: 'missing', path: 'handbook/part_10' }],
  ['read', { path: 'handbook/notes_2026-11.md' }],
  ['bash', { command: 'wc -l handbook/*/repairs.md' }],
  ['write', { path: 'handbook/audit.md', content: '# Audit\n' }],
];
const NOTES = [
  'First I’ll find the blueprints and the matching parts lists:',
  'The lists are in a separate folder. I’ll match them by part:',
  'Checking the rules for spare nuts and worn washers:',
  'I’ll count the repairs that have their own drawings:',
  'Now I’m comparing the two copies of the parts list:',
  'The spare-nut rule is clear. I’ll check the exceptions:',
  'Parts one through six agree with the drawings:',
  'I’ll check the revised blueprints for parts seven and eight:',
  'The bolt sizes match now. I’ll check the missing repairs:',
  'I’m separating missing repairs from entries without numbers:',
  'I’ll record the confirmed gaps in a short checklist:',
  'One last pass to make sure the totals match the checklist:',
];
const CLAUDE = { skill: 'Skill', task: 'TodoWrite', glob: 'Glob', bash: 'Bash', read: 'Read', grep: 'Grep', write: 'Write', edit: 'Edit' };
const THOUGHTS = [
  'The parts list covers parts 1 to 11; part 11 has two repairs without numbers yet, so those must not count as missing.',
  'The rules count a nut and bolt as one. Check that before adding anything up.',
  'Two files disagree on the bolt size. The rules file is newer, so it wins.',
];

export function liveWallFixture(p, { seedSession, addEntry, emitSession, broadcast, setStatus, state, Turn, U, A, R, CALL, TH, showBoard, boardShown, shareFile, zeroUsage, hex }) {
  const f = state.liveWall;
  const call = (i) => {
    const [name, args] = p.notes > 1 && i % STEPS.length === 1 ? ['edit', { path: 'handbook/audit.md' }] : STEPS[i % STEPS.length];
    return { id: `wall-${i}-${hex(3)}`, name: f?.claude || p.claude ? CLAUDE[name] : name, args };
  };
  const result = (c, i) => c.printed ? R(c.id, c.name, `${c.printed}\n[exit 0 · 2.4s]`, { details: { exit_code: 0, duration_ms: 2400 } }) : R(c.id, c.name, i % 29 === 17 ? 'No such file' : `Done: ${c.name} ${i}`, i % 29 === 17 ? { is_error: true } : {});
  const run = (rec, c) => {
    // (After a turn that has ended this is the next one's first step.)
    (rec.turn ??= new Turn(rec)).runningTools = [{ call_id: c.id, name: c.name, output: '' }];
    broadcast({ type: 'tool_started', session_id: rec.info.id, call_id: c.id, name: c.name });
  };
  const usage = () => zeroUsage();
  if (p.phase === 'seed') {
    const steps = p.turn ? 0 : Math.max(0, Number(p.steps ?? 14));
    const notes = Math.min(steps, Math.max(0, Number(p.notes ?? 1)));
    const id = p.id ?? 'ses_live_wall';
    const claude = !!p.claude;
    const bot = p.bot || p.room ? state.bots[0] : null;
    const model = p.model ?? (claude ? { provider: 'claude-code', model: 'sonnet' } : bot?.model ?? { provider: 'anthropic', model: 'claude-sonnet-5-5' });
    state.liveWall = { claude, i: 0 };
    const items = [];
    for (let h = 0; h < Number(p.history ?? 0); h++) {
      items.push(U(`Earlier question ${h + 1}: how many repairs are in part ${h + 1}?`));
      items.push({ ...A(`Part ${h + 1} has ${6 + (h % 3)} repairs. ` + 'Each one has a numbered entry on the list, and the rules count the first five of them towards a full toolbox. '.repeat(3)), ...(bot ? { author: bot.id } : {}) });
    }
    items.push({ ...U(p.ask ?? 'Check every chapter against the parts list and the repair rules, and tell me what is really missing.'), ...(p.author ? { author: p.author } : {}) });
    let running = null;
    // Pack a long narration fixture into fewer entries than the transport page. Each text
    // part is still a separate UI row. Ordinary fixtures keep one call per reply.
    const batch = Math.max(1, Number(p.batch ?? 1));
    let reply = [], results = [];
    for (let i = 0; i < steps; i++) {
      const c = call(i);
      if (i === steps - 1 && p.activity === 'job') Object.assign(c, { name: 'job', args: { action: 'status' } });
      if (i === steps - 1 && p.activity === 'long') Object.assign(c, { name: 'read', args: { path: 'handbook/WEST_HARBOUR_WAREHOUSE_REPORT.md' } });
      if (i === steps - 1 && p.activity === 'recall') Object.assign(c, { name: 'recall', args: { query: 'previous chapter checks' } });
      const parts = [];
      if (notes === 1 && i === 0) parts.push("I'll check every chapter against the parts list and the repair rules, so repairs without numbers yet and doubled washers don't distort the answer.");
      else if (notes > 1 && Math.floor(i * notes / steps) !== Math.floor((i - 1) * notes / steps)) parts.push(NOTES[Math.floor(i * notes / steps) % NOTES.length]);
      else if (i % 5 === 3) parts.push(TH(THOUGHTS[i % THOUGHTS.length]));
      parts.push(CALL(c.id, c.name, c.args));
      reply.push(...parts);
      if (i === steps - 1) running = c;
      else results.push(result(c, i));
      const compact = p.compaction !== false && steps >= 40 && i === Math.floor(steps * 0.6);
      if ((i + 1) % batch === 0 || running || compact) {
        items.push({ ...A(...reply), ...(bot ? { author: bot.id } : {}) }, ...results);
        reply = [];
        results = [];
      }
      if (compact) items.push({ kind: 'compaction', summary: 'Checked parts 1 to 9 against the parts list; two repairs have no numbers yet.', first_kept_seq: 1, tokens_before: 182000, tokens_after: 41000 });
    }
    for (const [n, part] of (p.turn ?? []).entries()) {
      const calls = (part.calls ?? []).map(([name, args, error, details, text], k) => ({ id: `turn-${n}-${k}-${hex(3)}`, name, args, error, details, text }));
      items.push(A(...(part.think ? [TH(part.think)] : []), ...(part.say ? [part.say] : []), ...calls.map(c => CALL(c.id, c.name, c.args))));
      for (const c of calls) {
        if (n === p.turn.length - 1 && c === calls.at(-1) && !p.between) running = c;
        else items.push(R(c.id, c.name, c.error ?? c.text ?? 'Done', { ...(c.error ? { is_error: true } : {}), ...(c.details ? { details: c.details } : {}) }));
      }
    }
    const now = Date.now();
    const by = p.linked && state.sessions.get(p.parent)?.entries.flatMap((e) => e.kind === 'assistant' ? e.content.filter((c) => c.type === 'tool_call' && /^agent$/i.test(c.name)) : []).at(-1);
    const helper = p.helper ? { kind: 'subagent', parent_id: p.parent ?? 'ses_f01d7e2a9b31', helper_owner: 'tessera', ...(by ? { parent_call: by.id } : {}) } : {};
    const elapsed = p.elapsed ?? (steps + items.length) * 2600;
    const rec = seedSession({ id, title: p.title ?? 'Check the chapters against the parts list', ...(p.task ? { task: p.task } : {}), ...(p.cwd ? { cwd: p.cwd } : {}), model, status: 'running', created: now - elapsed, updated: now - (steps ? 1500 : 0), items, ...(p.room ? { kind: 'channel', members: state.bots.slice(0, 2).map((b) => b.id) } : bot ? { bot_id: bot.id } : {}), ...helper }, state.providers);
    if (p.room) rec.speaks = { handle: bot.handle, from: rec.entries.length };
    rec.turn = new Turn(rec);
    rec.turn.phase = 'tools';
    if (running) rec.turn.runningTools = [{ call_id: running.id, name: running.name, output: p.output ?? '' }];
    state.sessions.set(id, rec);
    Object.assign(state.liveWall, { rec, running, i: p.turn ? p.turn.length : steps, bot });
    emitSession(rec);
  } else {
    if (!f) throw new Error('Seed the live wall first');
    const rec = f.rec;
    const by = f.bot ? { author: f.bot.id } : {};
    const settle = () => {
      if (f.asked) broadcast({ type: 'stream_ended', session_id: rec.info.id });
      f.asked = false;
      // A call being written is committed and run, like any other step.
      if (f.streaming) {
        const c = f.streaming;
        if (!c.said) broadcast({ type: 'stream_ended', session_id: rec.info.id });
        rec.turn.phase = 'tools';
        rec.turn.parts = [];
        f.streaming = null;
        addEntry(rec, { kind: 'assistant', content: [...(c.said ? [{ type: 'text', text: c.said }] : []), { type: 'tool_call', id: c.id, name: c.name, arguments: c.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
        f.running = c;
        run(rec, c);
      }
      if (f.running) {
        addEntry(rec, result(f.running, f.i - 1));
        rec.turn.runningTools = [];
        f.running = null;
      }
    };
    const approve = (c) => {
      const request = { id: `apr_${hex(6)}`, call_id: c.id, tool: c.name, summary: c.args.command, reason: p.reason ?? 'Changes files', arguments: c.args };
      rec.approvals.push(request);
      broadcast({ type: 'approval_requested', session_id: rec.info.id, request });
      setStatus(rec, 'awaiting_approval');
      f.approval = { request, call: c };
    };
    const next = (text) => {
      const c = call(f.i++);
      const parts = text ? [{ type: 'text', text }] : f.i % 5 === 4 ? [{ type: 'thinking', text: THOUGHTS[f.i % THOUGHTS.length] }] : [];
      addEntry(rec, { kind: 'assistant', content: [...parts, { type: 'tool_call', id: c.id, name: c.name, arguments: c.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
      f.running = c;
      run(rec, c);
    };
    if (p.phase === 'local_wait') {
      settle();
      if (p.waiting) {
        rec.turn.phase = 'stream';
        broadcast({ type: 'stream_started', session_id: rec.info.id, model: rec.info.model, ...by });
        rec.info.local_model_wait = 'Waiting for the local model: another chat is using it';
      } else delete rec.info.local_model_wait;
      emitSession(rec);
    } else if (p.phase === 'print') {
      f.running.printed = (f.running.printed ?? '') + p.text;
      rec.turn.runningTools[0].output += p.text;
      broadcast({ type: 'tool_output', session_id: rec.info.id, call_id: f.running.id, chunk: p.text });
      return;
    } else if (p.phase === 'ask') {
      addEntry(rec, U(p.text));
      rec.turn = new Turn(rec);
      f.answer = null;
      setStatus(rec, 'running');
    } else if (p.phase === 'asked') {
      settle();
      f.asked = true;
      rec.turn.phase = 'stream';
      broadcast({ type: 'stream_started', session_id: rec.info.id, model: rec.info.model, ...by });
      emitSession(rec);
    } else if (p.phase === 'busy') {
      settle();
      delete rec.info.waiting;
      delete rec.info.retry_at;
      if (p.wait) Object.assign(rec.info, { waiting: `${f.claude ? 'Claude' : 'Claude Sonnet 5.5'} is busy, trying again (${p.tried ?? 1} of 10)`, retry_at: Date.now() + p.wait });
      emitSession(rec);
    } else if (p.phase === 'step') {
      for (let k = 0; k < Number(p.n ?? 1); k++) {
        settle();
        next();
      }
    } else if (p.phase === 'call') {
      settle();
      if (p.call) {
        const [name, args] = p.call, c = { id: `wall-c-${hex(3)}`, name, args };
        addEntry(rec, { kind: 'assistant', content: [{ type: 'tool_call', id: c.id, name: c.name, arguments: c.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
        f.running = c;
        run(rec, c);
      }
    } else if (p.phase === 'say' && p.call) {
      settle();
      const session_id = rec.info.id, c = f.streaming = { id: `wall-p-${hex(3)}`, name: p.call[0], args: p.call[1], said: p.text };
      rec.turn.phase = 'stream';
      rec.turn.parts = [{ type: 'text', text: c.said }, { type: 'tool_call', id: c.id, name: c.name, buf: JSON.stringify(c.args) }];
      broadcast({ type: 'stream_started', session_id, model: rec.info.model, ...by });
      broadcast({ type: 'stream_delta', session_id, delta: { part: 'text', index: 0, text: c.said } });
      broadcast({ type: 'stream_delta', session_id, delta: { part: 'tool_call', index: 1, id: c.id, name: c.name, arguments: JSON.stringify(c.args) } });
      broadcast({ type: 'stream_ended', session_id });
    } else if (p.phase === 'say') {
      settle();
      next(String(p.text ?? 'Parts 1 to 9 are checked. Now the last two parts.'));
    } else if (p.phase === 'slow') {
      const session_id = rec.info.id;
      const summary = 'I found two missing numbers and will check the remaining chapters.';
      const c = { id: 'wall-audit', name: 'Bash', args: { command: 'wc -l handbook/*/repairs.md' } };
      const delta = delta => broadcast({ type: 'stream_delta', session_id, delta });
      if (p.at === 2) {
        rec.turn.phase = 'stream';
        broadcast({ type: 'stream_started', session_id, model: rec.info.model });
        delta({ part: 'thinking', index: 0, text: summary, summary: true });
      } else if (p.at === 10) {
        delta({ part: 'tool_call', index: 1, id: c.id, name: c.name, arguments: '', input_bytes: 0 });
        delta({ part: 'tool_call', index: 1, id: c.id, name: c.name, arguments: '', input_bytes: 6800 });
      } else if (p.at === 60) {
        broadcast({ type: 'stream_ended', session_id });
        addEntry(rec, { kind: 'assistant', content: [{ type: 'thinking', text: summary }, { type: 'tool_call', id: c.id, name: c.name, arguments: c.args }], model: rec.info.model, usage: usage(), stop: 'tool_use' });
        f.running = c;
        run(rec, c);
      }
    } else if (p.phase === 'prepare') {
      settle();
      const c = { id: `wall-p-${hex(3)}`, name: p.call?.[0] ?? (p.machine ? 'machines' : f.claude ? 'Bash' : 'bash'), args: p.call?.[1] ?? (p.machine ? { action: 'list' } : { command: 'grep -c done handbook/audit.md' }) };
      rec.turn.phase = 'stream';
      rec.turn.parts = [{ type: 'tool_call', id: c.id, name: c.name, buf: JSON.stringify(c.args) }];
      broadcast({ type: 'stream_started', session_id: rec.info.id, model: rec.info.model, ...by });
      broadcast({ type: 'stream_delta', session_id: rec.info.id, delta: { part: 'tool_call', index: 0, id: c.id, name: c.name, arguments: JSON.stringify(c.args).slice(0, 18) } });
      f.streaming = c;
    } else if (p.phase === 'fail' && f.running) {
      const c = f.running;
      addEntry(rec, R(c.id, c.name, 'The previous check did not finish.', { is_error: true }));
      rec.turn.runningTools = [];
      f.running = null;
      next();
    } else if (p.phase === 'approve') {
      settle();
      const c = { id: `wall-a-${hex(3)}`, name: f.claude ? 'Bash' : 'bash', args: { command: p.command ?? 'mv handbook/draft.md handbook/checklist.md' } };
      addEntry(rec, { kind: 'assistant', content: [{ type: 'tool_call', id: c.id, name: c.name, arguments: c.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
      approve(c);
    } else if (p.phase === 'extras') {
      settle();
      const board = showBoard(rec.info.id, { title: 'Repairs per part', content: { type: 'markdown', markdown: '| Part | Done | Missing |\n|---|---|---|\n| 9 | 6 | 0 |\n| 10 | 5 | 1 |\n| 11 | 3 | 2 |' } }, 'none');
      const shown = boardShown(board, 'none');
      const file = shareFile({ session_id: rec.info.id, name: 'audit.md', size: 4096, source: 'agent' });
      const w = { id: `wall-w-${hex(3)}`, name: 'whiteboard', args: { action: 'show', title: board.title, markdown: board.content.markdown } };
      const s = { id: `wall-f-${hex(3)}`, name: 'share_file', args: { path: 'handbook/audit.md' } };
      addEntry(rec, { kind: 'assistant', content: [{ type: 'tool_call', id: w.id, name: w.name, arguments: w.args }, { type: 'tool_call', id: s.id, name: s.name, arguments: s.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
      addEntry(rec, R(w.id, w.name, shown.text, { details: shown.details }));
      addEntry(rec, R(s.id, s.name, 'Shared audit.md in the chat; the user can download it from there.', { details: { file } }));
      const d = { id: `wall-d-${hex(3)}`, name: f.claude ? 'Bash' : 'bash', args: { command: 'rm -r handbook/drafts' } };
      addEntry(rec, { kind: 'assistant', content: [{ type: 'tool_call', id: d.id, name: d.name, arguments: d.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
      const request = { id: `apr_${hex(6)}`, call_id: d.id, tool: d.name, summary: 'rm -r handbook/drafts', reason: 'Deletes files', arguments: d.args };
      rec.approvals.push(request);
      broadcast({ type: 'approval_requested', session_id: rec.info.id, request });
      setStatus(rec, 'awaiting_approval');
      f.approval = { request, call: d };
    } else if (p.phase === 'answer') {
      if (!f.answer) {
        settle();
        f.answer = { type: 'text', text: '' };
        rec.turn.phase = 'stream';
        rec.turn.parts = [f.answer];
        broadcast({ type: 'stream_started', session_id: rec.info.id, model: rec.info.model, ...by });
        if (p.thinking) {
          rec.turn.parts.unshift({ type: 'thinking', text: p.thinking });
          broadcast({ type: 'stream_delta', session_id: rec.info.id, delta: { part: 'thinking', index: 0, text: p.thinking } });
        }
      }
      const text = String(p.text ?? '');
      f.answer.text += text;
      broadcast({ type: 'stream_delta', session_id: rec.info.id, delta: { part: 'text', index: rec.turn.parts.length - 1, text } });
    } else if (p.phase === 'finish') {
      settle();
      if (f.approval) {
        rec.approvals = rec.approvals.filter((a) => a !== f.approval.request);
        broadcast({ type: 'approval_resolved', session_id: rec.info.id, request_id: f.approval.request.id, decision: 'allow' });
        addEntry(rec, R(f.approval.call.id, f.approval.call.name, '(no output)'));
        f.approval = null;
      }
      if (f.answer) broadcast({ type: 'stream_ended', session_id: rec.info.id });
      delete rec.info.waiting;
      delete rec.info.retry_at;
      // What it had said before it broke off stays.
      if (f.answer || !p.error) addEntry(rec, { kind: 'assistant', content: f.answer ? rec.turn.parts : [{ type: 'text', text: String(p.text ?? 'Two repairs are really missing, both in part 10. Part 11 has three without numbers yet, so they don\'t count, and a nut and bolt count as one.') }], model: rec.info.model, usage: usage(), stop: p.error ? 'error' : 'stop', ...by });
      if (p.error ?? p.notice) addEntry(rec, { kind: 'notice', level: p.error ? 'error' : 'warning', text: p.error ?? p.notice });
      rec.turn = null;
      setStatus(rec, p.error ? 'error' : 'idle');
    } else throw new Error('Unknown live wall phase');
    // Every step is saved, and with it goes what the chat says of itself.
    emitSession(rec);
  }
  const g = state.liveWall;
  return { id: g.rec.info.id, entries: g.rec.entries.length, steps: g.i };
}
