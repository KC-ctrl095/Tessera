import test from 'node:test';
import assert from 'node:assert/strict';
import { trail } from './fixtures/transcript.mjs';
const { planTrail } = trail;
const tool = (ts, args, name = 'task') => ({ k: 'tool', key: String(ts), entry: { ts, content: [] }, call: { name, arguments: args } });
// A few words between steps, in a message that went on to call a tool.
const said = { content: [{ type: 'text', text: 'A few words.' }, { type: 'tool_call', name: 'read' }] };
const group = (...items) => ({ k: 'steps', items });
const fold = (...body) => ({ body, shown: [] });
const update = (index, status) => ({ index, status });

test('several plan moves in one group keep each step, including one settled without a start', () => {
  const start = tool(0, { goal: 'Build', plan: ['Read', 'Edit', 'Build', 'Check'], update: update(1, 'in_progress') });
  const edit = tool(1500, { update: [update(1, 'done'), update(2, 'in_progress')] });
  const note = { k: 'narr', text: 'Reading the file.', entry: edit.entry };
  const done = tool(2500, { done: 2, update: update(3, 'in_progress') });
  const last = tool(8500, { done: [3, 4] });
  const f = fold(start, note, group(edit, done, last));
  const t = planTrail(f);
  assert.equal(planTrail(f), t);
  assert.equal(t.goal, 'Build');
  assert.deepEqual(t.steps.map(s => [s.status, s.start, s.end]), [['done', 0, 1500], ['done', 1500, 2500], ['done', 2500, 8500], ['done', undefined, undefined]]);
});

test('TodoWrite rewrites keep times for matching steps only', () => {
  const todos = (ts, ...items) => tool(ts, { todos: items.map(([content, status]) => ({ content, status })) }, 'TodoWrite');
  const t = planTrail(fold(todos(10, ['A', 'in_progress'], ['B', 'pending']), todos(15, ['B', 'in_progress'], ['A', 'completed'])));
  assert.deepEqual(t.steps.map(s => [s.text, s.status, s.start, s.end]), [['B', 'in_progress', 15, undefined], ['A', 'done', 10, 15]]);
});

test('ledger names can arrive later', () => {
  const f = fold(tool(5, { update: [update(2, 'in_progress'), update(9999, 'done'), null] }));
  assert.equal(planTrail(f).steps.length, 0);
  const t = planTrail(f, [{ text: 'A', status: 'done' }, { text: 'B', status: 'blocked' }]);
  assert.equal(t.steps[1].start, 5);
  assert.equal(t.steps[1].status, 'blocked');
});

import { goal, live, state } from './fixtures/transcript.mjs';
const { goalStatus, goalShown } = goal;
const plan = statuses => statuses.map((status, i) => ({ status, text: `Task ${i}` }));

test('a pause and a blocked step keep their place without reading the entire chat', () => {
  const state = (s, live) => goalStatus({ plan: plan(['done', s, 'pending']) }, live, () => assert.fail('unexpected history read'));
  assert.equal(state('in_progress', false).phase, 'paused');
  assert.equal(state('blocked', false).phase, 'blocked');
  assert.equal(state('blocked', false).current.n, 2);
  assert.equal(state('in_progress', true).phase, 'working');
});

test('finished steps do not overrule a failed check or show in an unrelated exchange', () => {
  const task = { plan: plan(['done', 'done']), updated_at: 50, done_criteria: ['Labels fit'] };
  const state = (status, ts) => goalStatus({ ...task, criteria: [{ status }] }, false, () => [{ kind: 'user', ts, content: [] }]);
  assert.equal(state('unmet', 10).phase, 'unmet');
  assert.equal(state('unchecked', 10).phase, 'checking');
  assert.equal(goalShown(state('met', 10)), true);
  assert.equal(goalShown(state('met', 80)), false);
});

test('the live action identifies a file or known test run but never quotes partial arguments', () => {
  assert.deepEqual(live.liveToolLabel('write', { path: 'tools/audit.py' }, false), ['Writing', 'audit.py']);
  assert.equal(live.liveToolLabel('bash', {command:'cargo test -p tessera-server'}, false), 'Running the tests');
  for (const name of ['task','read','bash','job','unknown']) {
    assert.doesNotMatch(live.liveToolLabel(name, {path:'private.txt', command:'private'}, true), /Preparing|Working|private/);
  }
});

test('questions and approvals say the same: the person is needed (for what: ask-words.test.mjs)', () => {
  const waiting = id => state.currentActivity({ info: { id, status: 'awaiting_approval' }, approvals: [] });
  for (const id of ['question', 'approval']) assert.deepEqual([waiting(id).kind, waiting(id).verb, waiting(id).tone], ['approval', 'Needs you', 'warn']);
});

// ── replay: Claude Code's task tools, step identity, the cache ──
const call = (ts, name, args, id = `c${ts}`) => ({ k: 'tool', key: `c:${id}`, entry: { ts, seq: ts }, call: { id, name, arguments: args } });
const created = (...subjects) => {
  const results = {};
  const calls = subjects.map(([ts, subject, id]) => {
    const c = call(ts, 'TaskCreate', { subject, description: 'x' });
    results[c.call.id] = { is_error: false, content: [{ type: 'text', text: `Task #${id} created successfully: ${subject}` }] };
    return c;
  });
  return { calls, sources: { result: id => results[id] } };
};
const set = (ts, taskId, status, more = {}) => call(ts, 'TaskUpdate', { taskId, status, ...more });
const work = ts => call(ts, 'bash', { command: 'make' });
const done = n => Array.from({ length: n }, (_, i) => ({ text: 'ABC'[i], status: 'done' }));

test('a Claude Code task list is replayed by task id: order, times and the actions of each step', () => {
  // The ids are the ones Claude Code gave, not the place in the list.
  const { calls, sources } = created([1, 'A', '7'], [2, 'B', '8'], [3, 'C', '9']);
  const report = { k: 'text', key: 't', text: 'Two of three are through.' };
  const a = work(11), b = work(21), c = work(31);
  const body = [...calls, set(10, '7', 'in_progress'), a, set(20, '7', 'completed'), set(20, '8', 'in_progress'), b, report,
    set(30, '8', 'completed'), set(30, '9', 'in_progress'), c, set(40, '9', 'completed')];
  const t = planTrail(fold(...body), done(3), sources);
  assert.deepEqual(t.steps.map(s => [s.text, s.status, s.start, s.end]), [['A', 'done', 10, 20], ['B', 'done', 20, 30], ['C', 'done', 30, 40]]);
  // Running, before the ledger says anything: the same story from the calls alone.
  const live = planTrail(fold(...body.slice(0, 8)), undefined, sources);
  assert.deepEqual(live.steps.map(s => [s.text, s.status]), [['A', 'done'], ['B', 'in_progress'], ['C', 'pending']]);
});

test('a task made in an earlier turn is found by its id, and one that cannot be found gets no time', () => {
  const a = work(11), b = work(21);
  const body = [set(10, '4', 'in_progress'), a, set(20, '4', 'completed'), set(20, '5', 'in_progress'), b];
  const ledger = [{ text: 'A', status: 'done' }, { text: 'B', status: 'in_progress' }];
  const known = planTrail(fold(...body), ledger, { subject: id => ({ 4: 'A', 5: 'B' })[id] });
  assert.deepEqual(known.steps.map(s => [s.start, s.end]), [[10, 20], [20, undefined]]);
  const unknown = planTrail(fold(...body), ledger);
  assert.deepEqual(unknown.steps.map(s => [s.status, s.start]), [['done', undefined], ['in_progress', undefined]]);
});

test('only a rename by id keeps its start and its identity', () => {
  const start = tool(0, { goal: 'Ship', plan: ['Read', 'Edit', 'Check'], update: update(1, 'in_progress') });
  const a = work(5);
  const rename = tool(10, { plan: [{ text: 'Read the sources', status: 'done' }, { text: 'Edit', status: 'in_progress' }, 'Check'] });
  const before = planTrail(fold(start, a));
  const t = planTrail(fold(start, a, rename), [{ text: 'Read the sources', status: 'done' }, { text: 'Edit', status: 'in_progress' }, { text: 'Check', status: 'pending' }]);
  assert.deepEqual([t.steps[0].text, t.steps[0].start, t.steps[0].end], ['Read the sources', undefined, undefined]);
  assert.notEqual(t.steps[0].id, before.steps[0].id);
  // Claude Code renames by id.
  const { calls, sources } = created([1, 'A', '1']);
  const begun = [...calls, set(2, '1', 'in_progress'), work(3)];
  const c = planTrail(fold(...begun, set(4, '1', 'completed', { subject: 'A2' })), [{ text: 'A2', status: 'done' }], sources);
  assert.equal(c.steps[0].id, planTrail(fold(...begun), undefined, sources).steps[0].id);
  assert.deepEqual([c.steps[0].text, c.steps[0].start, c.steps[0].end, c.steps.length], ['A2', 2, 4, 1]);
});

test('reordering keeps each step its identity', () => {
  const todos = (ts, ...items) => tool(ts, { todos: items.map(([content, status]) => ({ content, status })) }, 'TodoWrite');
  const first = todos(10, ['A', 'in_progress'], ['B', 'pending']);
  const one = planTrail(fold(first));
  const two = planTrail(fold(first, todos(15, ['B', 'in_progress'], ['A', 'completed'])));
  assert.deepEqual(two.steps.map(s => s.id), [one.steps[1].id, one.steps[0].id]);
  assert.equal(new Set(two.steps.map(s => s.id)).size, 2);
});

test('a new goal starts over: the old goal\'s work gives the new plan no time', () => {
  const a = work(5), b = work(25);
  const old = tool(0, { goal: 'First', plan: ['One', 'Two'], update: update(1, 'in_progress') });
  const next = tool(20, { goal: 'Second', plan: ['Other', 'More'], update: update(1, 'in_progress') });
  const t = planTrail(fold(old, a, next, b), [{ text: 'Other', status: 'in_progress' }, { text: 'More', status: 'pending' }]);
  assert.equal(t.goal, 'Second');
  assert.equal(t.steps[0].start, 20);
});

test('replacement breaks even exact names, with or without a plan in the replacement', () => {
  const old = tool(1, { goal: 'Before', plan: ['Read'], update: update(1, 'in_progress') });
  const a = work(2), b = work(5);
  const plan = { plan: ['Read'], update: update(1, 'in_progress') };
  for (const changes of [[tool(4, { goal: 'After', ...plan })], [tool(3, { goal: 'After' }), tool(4, plan)]]) {
    const t = planTrail(fold(old, a, ...changes, b), [{ text: 'Read', status: 'in_progress' }]);
    assert.equal(t.steps[0].start, 4);
    assert.notEqual(t.steps[0].id, planTrail(fold(old)).steps[0].id);
  }
  assert.deepEqual(planTrail(fold(old, a, tool(3, { goal: 'After' }), b)).steps, []);
});

test('reusing a position without a task id is not evidence of a rename', () => {
  const old = tool(1, { plan: ['Read', 'Check'], update: update(1, 'in_progress') });
  const a = work(2);
  const ledger = [{ text: 'Edit', status: 'in_progress' }, { text: 'Check', status: 'pending' }];
  for (const change of [[], [tool(4, { plan: ledger })]]) {
    const t = planTrail(fold(old, a, ...change), ledger);
    assert.notEqual(t.steps[0].id, planTrail(fold(old)).steps[0].id);
    assert.equal(t.steps[0].start, change.length ? 4 : undefined);
  }
});

test('a create needs one exact success line for this subject, never a number mentioned in prose', () => {
  const create = call(1, 'TaskCreate', { subject: 'Read' }), a = work(3);
  const reply = (...texts) => ({ is_error: false, content: texts.map(text => ({ type: 'text', text })) });
  const ok = 'Task #7 created successfully: Read';
  for (const r of [undefined, { ...reply(ok), is_error: true }, reply('See issue #7'), reply(`Previous result: ${ok}`), reply(ok, 'Oops'), reply(ok + '\nMore'), reply(ok + ' again'), reply(ok.replace('7', 'x'))]) {
    const t = planTrail(fold(create, set(2, '7', 'in_progress'), a), [{ text: 'Read', status: 'in_progress' }], { result: () => r });
    assert.equal(t.steps[0].start, undefined, JSON.stringify(r));
  }
});

test('a repeated task id does not give its old time to a new subject', () => {
  const { calls: [first, again], sources } = created([1, 'A', '7'], [4, 'B', '7']);
  const a = work(3), b = work(6);
  const t = planTrail(fold(first, set(2, '7', 'in_progress'), a, again, set(5, '7', 'in_progress'), b), [{ text: 'B', status: 'in_progress' }], sources);
  assert.equal(t.steps[0].start, undefined);
});

test('updates from another page need an unambiguous subject and id', () => {
  const { calls, sources } = created([1, 'Same', '9'], [2, 'Same', '8']);
  const earlier = calls.map((c, i) => ({ kind: 'assistant', seq: i + 1, content: [{ ...c.call, type: 'tool_call' }] }));
  const a = work(4), b = work(6);
  const ledger = [{ text: 'Same', status: 'in_progress' }, { text: 'Same', status: 'pending' }];
  const known = trail.earlierTasks(earlier, 3, sources.result);
  const t = planTrail(fold(set(3, '8', 'in_progress'), a), ledger, { subject: id => known.get(id) });
  assert.deepEqual(t.steps.map(s => s.start), [undefined, undefined]);
  const partial = planTrail(fold(calls[0], set(3, '9', 'in_progress'), a, set(5, '8', 'in_progress'), b), undefined, sources);
  assert.deepEqual(partial.steps.map(s => s.start), [3]);
});

test('work between two steps counts for neither; a step ticked without a start takes the time since the last one ended', () => {
  const start = tool(0, { plan: ['One', 'Two', 'Three'], update: update(1, 'in_progress') });
  const a = work(5), between = work(15), c = work(25), d = work(35);
  const end1 = tool(10, { update: update(1, 'done') });
  const start2 = tool(20, { update: update(2, 'in_progress') });
  const end2 = tool(30, { update: update(2, 'done') });
  const end3 = tool(40, { update: update(3, 'done') });
  const t = planTrail(fold(start, a, end1, between, start2, c, end2, d, end3));
  assert.deepEqual(t.steps.map(s => [s.start, s.end]), [[0, 10], [20, 30], [35, 40]]);
});

test('a ledger changed in place is not answered from the cache', () => {
  const f = fold(tool(5, { plan: ['A'], update: update(1, 'in_progress') }));
  const ledger = [{ text: 'A', status: 'in_progress' }];
  assert.equal(planTrail(f, ledger).steps[0].status, 'in_progress');
  ledger[0].status = 'blocked';
  assert.equal(planTrail(f, ledger).steps[0].status, 'blocked');
  assert.equal(planTrail(f, ledger), planTrail(f, ledger));
});

test('the action line is drawn again when the size of a call being written grows', async () => {
  const { activity } = await import('./fixtures/transcript.mjs');
  const writing = detail => ({ kind: 'preparing', verb: 'Writing a file', detail, since: 5 });
  assert.equal(activity.sameActivity(writing('≈120 tokens'), writing('≈120 tokens')), true);
  assert.equal(activity.sameActivity(writing('≈120 tokens'), writing('≈480 tokens')), false);
  const running = since => ({ kind: 'tool', verb: 'Running the tests', since });
  assert.equal(activity.sameActivity(running(5), running(6)), false);
  assert.equal(activity.sameActivity(undefined, undefined), true);
});

test('a screen reader hears that a turn waits for the person and how it ended, never each action', async () => {
  const { activity } = await import('./fixtures/transcript.mjs');
  const { turnAnnouncement: say, turnEnding } = activity;
  assert.equal(say('idle', 'working'), '');
  assert.equal(say('working', 'working'), '');
  assert.equal(say('working', 'approval', undefined, 'Needs you: delete 2 folders?'), 'Needs you: delete 2 folders?');
  assert.equal(say('working', 'question', undefined, 'Needs you: a question'), 'Needs you: a question');
  assert.equal(say('working', 'approval'), 'Needs you');
  assert.equal(say('approval', 'working'), '');
  assert.equal(say('working', 'idle'), 'The reply is ready');
  assert.equal(say('working', 'idle', 'stopped'), 'Stopped');
  assert.equal(say('approval', 'idle', 'failed'), 'The reply failed');
  const user = { kind: 'user', seq: 1, ts: 1, content: [] };
  const reply = (stop, error) => ({ kind: 'assistant', seq: 2, ts: 2, stop, error, content: [] });
  assert.equal(turnEnding([user, reply('stop')]), undefined);
  assert.equal(turnEnding([user, reply('aborted')]), 'stopped');
  assert.equal(turnEnding([user, reply('tool_use'), { kind: 'notice', seq: 3, ts: 3, level: 'info', text: 'Stopped.' }]), 'stopped');
  assert.equal(turnEnding([user, reply('error')]), 'failed');
  assert.equal(turnEnding([user, reply('stop'), { kind: 'notice', seq: 3, ts: 3, level: 'error', text: 'The model is not answering.' }]), 'failed');
  // An older turn's failure is not this turn's.
  assert.equal(turnEnding([user, reply('error'), { ...user, seq: 3 }, { ...reply('stop'), seq: 4 }]), undefined);
});
