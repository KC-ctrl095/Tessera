// A turn still at work after a long wall of steps: the agent said what it would do, then read,
// searched and ran commands with reasoning in between, and one step is running now. Tests drive it:
//   phase 'seed' { steps = 14, notes = 1, id?, bot?, claude?, helper?, history?, compaction? }: the chat, running,
//     `steps` steps done (the last one running); `notes: 0` skips narration; `activity: 'job' | 'long'` picks
//     the last call for a capture; `bot`: a bot's chat; `claude`: a Claude Code chat (its tool
//     names); `helper`: a helper's transcript; `history`: that many earlier exchanges before it;
//   'step' { n = 1 }: the running step finishes and the next one starts, n times;
//   'prepare' { machine? }: the agent starts writing its next call (streamed, not committed);
//   'say' { text }: the agent says something and goes on with a step;
//   'extras': a drawing in the chat, a shared file, then a step that waits for approval;
//   'finish' { text? }: the running step finishes, the answer, the turn ends.
const STEPS = [
  ['skill', { name: 'chapter-audit' }],
  ['task', { goal: 'Check every chapter against the answer key and the course rules' }],
  ['glob', { pattern: 'course/**/*.md' }],
  ['bash', { command: 'date --iso-8601=seconds; ls course' }],
  ['read', { path: 'course/week_11/exercises.md' }],
  ['read', { path: 'course/week_11/answer_key.md' }],
  ['grep', { pattern: 'due|late', path: 'course/rules.md' }],
  ['read', { path: 'course/week_10/exercises.md' }],
  ['grep', { pattern: 'missing', path: 'course/week_10' }],
  ['read', { path: 'course/homework_2026-11.md' }],
  ['bash', { command: 'wc -l course/*/exercises.md' }],
  ['write', { path: 'course/audit.md', content: '# Audit\n' }],
];
const NOTES = [
  'First I’ll find the worksheets and the matching answer keys:',
  'The keys are in a separate folder. I’ll match them by week:',
  'Checking the rules for late work and dropped scores:',
  'I’ll count the exercises that have worked examples:',
  'Now I’m comparing the two copies of the answer key:',
  'The late-work rule is clear. I’ll check the exceptions:',
  'Weeks one through six agree with the handbook:',
  'I’ll check the revised worksheets for weeks seven and eight:',
  'The due dates match now. I’ll check the missing exercises:',
  'I’m separating missing work from questions without answers:',
  'I’ll record the confirmed gaps in a short checklist:',
  'One last pass to make sure the totals match the checklist:',
];
const CLAUDE = { skill: 'Skill', task: 'TodoWrite', glob: 'Glob', bash: 'Bash', read: 'Read', grep: 'Grep', write: 'Write', edit: 'Edit' };
const THOUGHTS = [
  'The answer key covers weeks 1 to 11; week 11 has two exercises without answers yet, so those must not count as missing.',
  'The rules drop the lowest weekly score. Check that before adding anything up.',
  'Two files disagree on the due date. The rules file is newer, so it wins.',
];

export function liveWallFixture(p, { seedSession, addEntry, emitSession, broadcast, setStatus, state, Turn, U, A, R, CALL, TH, showBoard, boardShown, shareFile, zeroUsage, hex }) {
  const f = state.liveWall;
  const call = (i) => {
    const [name, args] = p.notes > 1 && i % STEPS.length === 1 ? ['edit', { path: 'course/audit.md' }] : STEPS[i % STEPS.length];
    return { id: `wall-${i}-${hex(3)}`, name: f?.claude || p.claude ? CLAUDE[name] : name, args };
  };
  const result = (c, i) => R(c.id, c.name, i % 29 === 17 ? 'No such file' : `Done: ${c.name} ${i}`, i % 29 === 17 ? { is_error: true } : {});
  const run = (rec, c) => {
    rec.turn.runningTools = [{ call_id: c.id, name: c.name, output: '' }];
    broadcast({ type: 'tool_started', session_id: rec.info.id, call_id: c.id, name: c.name });
  };
  const usage = () => zeroUsage();
  if (p.phase === 'seed') {
    const steps = Math.max(1, Number(p.steps ?? 14));
    const notes = Math.min(steps, Math.max(0, Number(p.notes ?? 1)));
    const id = p.id ?? 'ses_live_wall';
    const claude = !!p.claude;
    const bot = p.bot ? state.bots[0] : null;
    const model = claude ? { provider: 'claude-code', model: 'sonnet' } : bot?.model ?? { provider: 'anthropic', model: 'claude-sonnet-5-5' };
    state.liveWall = { claude, i: 0 };
    const items = [];
    for (let h = 0; h < Number(p.history ?? 0); h++) {
      items.push(U(`Earlier question ${h + 1}: how many exercises are in week ${h + 1}?`));
      items.push({ ...A(`Week ${h + 1} has ${6 + (h % 3)} exercises. ` + 'Each one has a worked answer in the key, and the rules count the best five of them towards the weekly score. '.repeat(3)), ...(bot ? { author: bot.id } : {}) });
    }
    items.push(U('Check every chapter against the answer key and the course rules, and tell me what is really missing.'));
    let running = null;
    // Pack a long narration fixture into fewer entries than the transport page. Each text
    // part is still a separate UI row. Ordinary fixtures keep one call per reply.
    const batch = Math.max(1, Number(p.batch ?? 1));
    let reply = [], results = [];
    for (let i = 0; i < steps; i++) {
      const c = call(i);
      if (i === steps - 1 && p.activity === 'job') Object.assign(c, { name: 'job', args: { action: 'status' } });
      if (i === steps - 1 && p.activity === 'long') Object.assign(c, { name: 'read', args: { path: 'course/WEST_HARBOUR_WAREHOUSE_REPORT.md' } });
      const parts = [];
      if (notes === 1 && i === 0) parts.push("I'll check every chapter against the answer key and the course rules, so exercises without answers yet and dropped scores don't distort the answer.");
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
      if (compact) items.push({ kind: 'compaction', summary: 'Checked weeks 1 to 9 against the answer key; two exercises have no answers yet.', first_kept_seq: 1, tokens_before: 182000, tokens_after: 41000 });
    }
    const now = Date.now();
    const helper = p.helper ? { kind: 'subagent', parent_id: 'ses_f01d7e2a9b31', helper_owner: 'tessera' } : {};
    const rec = seedSession({ id, title: 'Check the chapters against the answer key', model, status: 'running', created: now - (steps + items.length) * 2600, updated: now - 1500, items, ...(bot ? { bot_id: bot.id } : {}), ...helper }, state.providers);
    rec.turn = new Turn(rec);
    rec.turn.phase = 'tools';
    rec.turn.runningTools = [{ call_id: running.id, name: running.name, output: '' }];
    state.sessions.set(id, rec);
    Object.assign(state.liveWall, { rec, running, i: steps, bot });
    emitSession(rec);
  } else {
    if (!f) throw new Error('Seed the live wall first');
    const rec = f.rec;
    const by = f.bot ? { author: f.bot.id } : {};
    const settle = () => {
      // A call being written is committed and run, like any other step.
      if (f.streaming) {
        const c = f.streaming;
        broadcast({ type: 'stream_ended', session_id: rec.info.id });
        rec.turn.phase = 'tools';
        rec.turn.parts = [];
        f.streaming = null;
        addEntry(rec, { kind: 'assistant', content: [{ type: 'tool_call', id: c.id, name: c.name, arguments: c.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
        f.running = c;
        run(rec, c);
      }
      if (f.running) {
        addEntry(rec, result(f.running, f.i - 1));
        rec.turn.runningTools = [];
        f.running = null;
      }
    };
    const next = (text) => {
      const c = call(f.i++);
      const parts = text ? [{ type: 'text', text }] : f.i % 5 === 4 ? [{ type: 'thinking', text: THOUGHTS[f.i % THOUGHTS.length] }] : [];
      addEntry(rec, { kind: 'assistant', content: [...parts, { type: 'tool_call', id: c.id, name: c.name, arguments: c.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
      f.running = c;
      run(rec, c);
    };
    if (p.phase === 'step') {
      for (let k = 0; k < Number(p.n ?? 1); k++) {
        settle();
        next();
      }
    } else if (p.phase === 'say') {
      settle();
      next(String(p.text ?? 'Weeks 1 to 9 are checked. Now the last two weeks.'));
    } else if (p.phase === 'prepare') {
      settle();
      const c = { id: `wall-p-${hex(3)}`, name: p.machine ? 'machines' : f.claude ? 'Bash' : 'bash', args: p.machine ? { action: 'list' } : { command: 'grep -c done course/audit.md' } };
      rec.turn.phase = 'stream';
      rec.turn.parts = [{ type: 'tool_call', id: c.id, name: c.name, buf: JSON.stringify(c.args) }];
      broadcast({ type: 'stream_started', session_id: rec.info.id, model: rec.info.model, ...by });
      broadcast({ type: 'stream_delta', session_id: rec.info.id, delta: { part: 'tool_call', index: 0, id: c.id, name: c.name, arguments: JSON.stringify(c.args).slice(0, 18) } });
      f.streaming = c;
    } else if (p.phase === 'extras') {
      settle();
      const board = showBoard(rec.info.id, { title: 'Exercises per week', content: { type: 'markdown', markdown: '| Week | Done | Missing |\n|---|---|---|\n| 9 | 6 | 0 |\n| 10 | 5 | 1 |\n| 11 | 3 | 2 |' } }, 'none');
      const shown = boardShown(board, 'none');
      const file = shareFile({ session_id: rec.info.id, name: 'audit.md', size: 4096, source: 'agent' });
      const w = { id: `wall-w-${hex(3)}`, name: 'whiteboard', args: { action: 'show', title: board.title, markdown: board.content.markdown } };
      const s = { id: `wall-f-${hex(3)}`, name: 'share_file', args: { path: 'course/audit.md' } };
      addEntry(rec, { kind: 'assistant', content: [{ type: 'tool_call', id: w.id, name: w.name, arguments: w.args }, { type: 'tool_call', id: s.id, name: s.name, arguments: s.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
      addEntry(rec, R(w.id, w.name, shown.text, { details: shown.details }));
      addEntry(rec, R(s.id, s.name, 'Shared audit.md in the chat; the user can download it from there.', { details: { file } }));
      const d = { id: `wall-d-${hex(3)}`, name: f.claude ? 'Bash' : 'bash', args: { command: 'rm -r course/drafts' } };
      addEntry(rec, { kind: 'assistant', content: [{ type: 'tool_call', id: d.id, name: d.name, arguments: d.args }], model: rec.info.model, usage: usage(), stop: 'tool_use', ...by });
      const request = { id: `apr_${hex(6)}`, call_id: d.id, tool: d.name, summary: 'rm -r course/drafts', reason: 'Deletes files', arguments: d.args };
      rec.approvals.push(request);
      broadcast({ type: 'approval_requested', session_id: rec.info.id, request });
      setStatus(rec, 'awaiting_approval');
      f.approval = { request, call: d };
    } else if (p.phase === 'finish') {
      settle();
      if (f.approval) {
        rec.approvals = rec.approvals.filter((a) => a !== f.approval.request);
        broadcast({ type: 'approval_resolved', session_id: rec.info.id, request_id: f.approval.request.id, decision: 'allow' });
        addEntry(rec, R(f.approval.call.id, f.approval.call.name, '(no output)'));
        f.approval = null;
      }
      addEntry(rec, { kind: 'assistant', content: [{ type: 'text', text: String(p.text ?? 'Two exercises are really missing, both in week 10. Week 11 has three without answers yet, so they don\'t count, and the lowest week is dropped.') }], model: rec.info.model, usage: usage(), stop: 'stop', ...by });
      rec.turn = null;
      setStatus(rec, 'idle');
    } else throw new Error('Unknown live wall phase');
  }
  const g = state.liveWall;
  return { id: g.rec.info.id, entries: g.rec.entries.length, steps: g.i };
}
