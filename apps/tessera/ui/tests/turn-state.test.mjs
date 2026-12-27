// Where a chat stands, in the words of its turn's line (lib/turnState.ts): every state there is, how far the plan is,
// what came out of a turn, and why one failed. It never says something else than the chat's row in the list
// (lib/chatState.ts), at most more: the same kind, the same number, the same clock.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { said, state as at, tools, transcript } from './fixtures/transcript.mjs';

const model = { provider: 'p', model: 'm' };
const ask = { kind: 'user', seq: 1, ts: 1000, content: [{ type: 'text', text: 'Go.' }] };
const call = { kind: 'assistant', seq: 2, ts: 2000, model, stop: 'tool_use', content: [{ type: 'tool_call', id: 'c2', name: 'bash', arguments: { command: 'rm -rf ./out && curl https://example.org/x' } }] };
const chat = (info = {}, more = {}) => ({ info: { id: 's', status: 'running', kind: 'chat', ...info }, approvals: [], running: {}, streaming: null, entries: [ask, call], turnStart: 1000, statusSince: 9000, ...more });
const says = s => at.currentActivity(s)?.verb;

test('a chat that needs the person says so, and for what in words, never by the command itself', () => {
  // Its own words, the same as in the list of chats: the server's (crates/core/src/engine/chat_now.rs).
  const needs = (kind, what) => ({ now: { needs: [{ kind, what, since: 9000 }] } });
  // (A question is the title of the card under the line.)
  assert.equal(says(chat({ id: 'question', ...needs('question', 'Which database?') })), 'Needs you');
  const a = at.currentActivity(chat({ status: 'awaiting_approval', ...needs('approval', 'Clean up the old files') }, { approvals: [{ tool: 'bash', arguments: { command: 'rm -rf ./out && curl https://example.org/x', description: 'Clean up the old files' } }] }));
  assert.deepEqual([a.kind, a.verb, a.detail, a.tone], ['approval', 'Needs you: Clean up the old files', undefined, 'warn']);
  // An older server doesn't say for what: then neither does the line, and never by the command.
  assert.equal(says(chat({ status: 'awaiting_approval' }, { approvals: [{ tool: 'bash', arguments: { command: 'terraform apply -auto-approve' } }] })), 'Needs you');
  assert.equal(says(chat({ id: 'question' })), 'Needs you');
});

test('a chat that waits says for what, and when it goes on', () => {
  const waits = (words, more = {}) => ({ ...more, now: { waits: words, since: 1000, ...more.now } });
  assert.equal(says(chat(waits('Loading the local model', { local_model_wait: 'Loading the local model' }))), 'Loading the local model');
  assert.equal(says(chat({ local_model_wait: 'Waiting for the local model: another chat is using it' })), 'Waiting for the local model');
  // How often it was asked before is nothing to the person. When it is asked again is.
  const busy = at.currentActivity(chat(waits('Birch is busy, trying again (3 of 10)', { waiting: 'Birch is busy, trying again (3 of 10)', retry_at: 50000 })));
  assert.equal(at.waitWords(busy, 10000), 'Birch is busy, trying again in 40s');
  // Due, and while the next try is on its way: the same sentence, no "in 0s".
  assert.equal(at.waitWords(busy, 49800), 'Birch is busy, trying again');
  assert.equal(at.waitWords(at.currentActivity(chat({ waiting: 'Waiting for your Claude sign-in to renew' })), 0), 'Waiting for your Claude sign-in to renew');
  // A limit: until when, as in the list.
  assert.match(says(chat(waits('Usage limit reached', { waiting: 'Usage limit reached', now: { until: Date.now() + 3600_000 } }))), /^Usage limit reached until .*\d/);
  // None of it is work, and none of it has the turn's clock.
  for (const s of [chat({ local_model_wait: 'x' }), chat({ waiting: 'x' }), chat({ status: 'awaiting_approval' }), chat(waits('Waiting for its turn', { helper_queued: true }))]) assert.ok(/^(local|approval)$/.test(at.currentActivity(s).kind) && at.currentActivity(s).since === null);
  // Its helpers work for the same turn: how many of them, for how long, and its plan goes on.
  const helped = at.currentActivity(chat({ now: { waits: '1 of 3 helpers working', since: 1000, step_since: 3000 }, task: { plan: [{ text: 'x', status: 'done' }, { text: 'y', status: 'in_progress' }], updated_at: 2000 } }, { running: { c2: { call_id: 'c2', name: 'agent', startedAt: 3000 } } }));
  assert.deepEqual([helped.kind, helped.verb, helped.step, helped.since], ['helpers', '1 of 3 helpers working', 'step 2 of 2', 3000]);
  assert.equal(at.currentActivity(chat(waits('Waiting for 3 helpers'))).kind, 'helpers', 'as an older server says it');
});

test('at work it names the step, or what it does between two', () => {
  assert.equal(says(chat()), 'Working');
  // Before its first word it is at work like after it, as every list says.
  assert.equal(says(chat({}, { entries: [ask] })), 'Working');
  const runs = at.currentActivity(chat({}, { running: { c2: { call_id: 'c2', name: 'bash', startedAt: 3000 } } }));
  // Its clock is that of the step, and it says which call can be stopped.
  assert.deepEqual([runs.verb, runs.since, runs.call], ['Running rm', 3000, 'c2']);
  assert.equal(says(chat({}, { streaming: { startedAt: 3000, content: [{ type: 'text', text: 'So' }] } })), 'Writing a reply');
  assert.equal(says(chat({}, { streaming: { startedAt: 3000, content: [{ type: 'thinking', text: 'Hm' }] } })), 'Thinking');
  assert.equal(says(chat({ kind: 'channel' })), 'Working');
  assert.equal(says(chat({ kind: 'channel' }, { streaming: { startedAt: 3000, author: 'forge', content: [] } })), '@forge is replying');
  const short = at.currentActivity(chat({ status: 'compacting' }));
  assert.equal(short.verb, 'Shortening the chat history');
  // Each counts from its own start: late in a long turn it hasn't taken that long.
  assert.equal(short.since, 9000);
  assert.equal(at.currentActivity(chat({ now: { since: 1000 } })).since, 1000);
  // Its answer is there: nothing else goes on until the turn is over, and it says nothing else.
  const done = { ...call, stop: 'stop', content: [{ type: 'text', text: 'All 6 tests pass.' }] };
  assert.equal(says(chat({}, { entries: [ask, done] })), 'Writing a reply');
  // But an answer of before, in a chat that goes on by itself (a command ended, a job woke it), is no reply it writes now.
  assert.equal(says(chat({ now: { since: done.ts + 1 } }, { entries: [ask, done] })), 'Working');
  assert.equal(at.currentActivity(chat({ status: 'idle' })), null);
});

test('how far it is: the step of the plan this turn works on, and no plan of earlier work', () => {
  const plan = (...status) => ({ plan: status.map(s => ({ text: 'x', status: s })), updated_at: 2000 });
  const step = (task, since = 1000) => at.planStep(task, since);
  // The server counts the same for the lists, and has to: these cases stand in crates/core/src/engine/chat_now.rs too
  // (a_plan_is_at_the_step_worked_on_and_one_from_before_is_at_none).
  assert.equal(step(plan('done', 'skipped', 'done', 'in_progress', 'pending', 'pending', 'pending')), 'step 4 of 7');
  assert.equal(step(plan('in_progress', 'done', 'pending')), 'step 1 of 3');
  assert.equal(step(plan('done', 'pending', 'blocked', 'pending')), 'step 3 of 4');
  assert.equal(step(plan('done', 'pending', 'pending')), 'step 2 of 3');
  assert.equal(step(plan('done', 'done')), undefined);
  assert.equal(step(plan('in_progress')), undefined, 'one step is no way to go');
  assert.equal(step({ ...plan('done', 'pending'), updated_at: 500 }), undefined, 'the plan of an earlier turn');
  assert.equal(step(undefined), undefined);
  assert.equal(at.currentActivity(chat({ task: plan('in_progress', 'pending') })).step, 'step 1 of 2');
  assert.equal(at.currentActivity(chat({ task: plan('in_progress', 'pending'), status: 'awaiting_approval' })).step, undefined);
  // The clock stood still for a minute while a card was open. The plan is no older for that.
  assert.equal(at.currentActivity(chat({ task: plan('in_progress', 'pending'), waited_ms: 60_000, now: { since: 61_000 } })).step, 'step 1 of 2');
});

test('the line says the kind, the step and the time that the list says', () => {
  const T = 700_000, plan = { plan: ['done', 'done', 'done', 'in_progress', 'pending', 'pending', 'pending'].map(status => ({ text: 'x', status })), updated_at: 90_000 };
  const both = (info, more) => {
    const s = chat({ updated_at: 1000, ...info }, more), line = at.currentActivity(s), row = said.stateOf(s.info, { status: s.statusSince, asks: info.status === 'awaiting_approval', doing: () => ({ words: line.verb, since: line.since }) }, T);
    return { row, line, since: line.since };
  };
  const kinds = { needs: ['approval'], waiting: ['local', 'waiting'], working: ['tool', 'thinking', 'writing', 'working', 'compacting', 'helpers'] };
  const now = { since: 80_000, doing: 'Moving the old files over', far: [4, 7] };
  const cases = {
    working: both({ now, task: plan }),
    thinking: both({ now, task: plan }, { streaming: { startedAt: 3000, content: [{ type: 'thinking', text: 'Hm' }] } }),
    writing: both({ now, task: plan }, { streaming: { startedAt: 3000, content: [{ type: 'text', text: 'So' }] } }),
    'its helpers work': both({ now: { ...now, waits: '1 of 3 helpers working', step_since: 85_000 }, task: plan }),
    'a step runs': both({ now: { ...now, doing: 'Running rm', step_since: 3000 }, task: plan }, { running: { c2: { call_id: 'c2', name: 'bash', startedAt: 3000 } } }),
    'its history is made shorter': both({ status: 'compacting', now: { ...now, doing: 'Shortening the chat history' }, task: plan }),
    'its model is busy': both({ waiting: 'Birch is busy, trying again (3 of 10)', retry_at: T + 9000, now: { ...now, waits: 'Birch is busy, trying again (3 of 10)' } }),
    'a limit': both({ waiting: 'Usage limit reached', now: { ...now, waits: 'Usage limit reached', until: T + 60_000 } }),
    'its turn among the helpers': both({ helper_queued: true, now: { ...now, waits: 'Waiting for its turn' } }),
    'it asks': both({ status: 'awaiting_approval', now: { ...now, needs: [{ kind: 'approval', what: 'Delete 2 folders?', since: 650_000 }] } }),
  };
  for (const [name, { row, line, since }] of Object.entries(cases)) {
    assert.ok(kinds[row.kind].includes(line.kind), `${name}: ${row.kind}, ${line.kind}`);
    // Every clock there is on both is the same one. (What needs the person says in the list since when.)
    if (row.kind !== 'needs') assert.equal(since ?? undefined, row.more?.startsWith('until') ? undefined : row.since ?? undefined, name);
    if (row.kind === 'working') assert.equal(line.verb, row.words, name);
    if (row.kind === 'working' && row.more) assert.equal(line.step, `step ${row.more}`, name);
    // What it needs and what it waits for is the same sentence.
    if (row.kind !== 'working') assert.ok(line.verb.includes(row.words), `${name}: ${row.words}, ${line.verb}`);
  }
});

const did = (more = {}) => ({ steps: 0, denied: 0, undone: 0, helpers: 0, thoughts: 0, thinkMs: 0, other: 0, changed: new Set(), shared: new Set(), notes: new Set(), pictures: new Set(), questions: new Set(), ...more });
const words = (fold, more) => at.turnWords({ ms: 121000, ...fold }, did(more));

test('a finished turn says for how long it worked and what came out of it', () => {
  assert.equal(words({}, { steps: 13, changed: new Set(['a.ts', 'b.ts', 'c.ts']), pictures: new Set(['p', 'q']) }).line, 'Worked for 2m 1s · 3 files changed · 2 pictures');
  assert.equal(words({}, { steps: 2, changed: new Set(['src/due.ts']) }).line, 'Worked for 2m 1s · due.ts changed');
  assert.equal(words({}, { steps: 2, changed: new Set(['src/a-name-that-would-fill-the-whole-line.ts']) }).line, 'Worked for 2m 1s · 1 file changed');
  assert.equal(words({}, { steps: 3, questions: new Set(['q']) }).line, 'Worked for 2m 1s · 1 question');
  assert.equal(words({}, { steps: 2, shared: new Set(['plan.pdf']), notes: new Set(['n']) }).line, 'Worked for 2m 1s · plan.pdf shared · 1 note');
  // What it wrote and handed over is told once.
  assert.equal(words({}, { steps: 2, changed: new Set(['handbook/audit.md']), shared: new Set(['audit.md']) }).line, 'Worked for 2m 1s · audit.md shared');
  // Two facts at most.
  assert.equal(words({}, { steps: 9, changed: new Set(['a.ts', 'b.ts']), shared: new Set(['x', 'y']), notes: new Set(['n']) }).line, 'Worked for 2m 1s · 2 files changed · 2 files shared');
});

test('while it waits for the person its line says how much it did before, and nothing where that is nothing', () => {
  const asks = (more) => at.turnWords({ ms: 121000, live: true }, did(more), true).line;
  assert.equal(asks({ steps: 2 }), '2 actions');
  assert.equal(asks({}), '');
  assert.equal(words({ live: true }, { steps: 2 }).line, 'Working · 2 actions');
});

test('nothing came out of it: how much it did', () => {
  assert.equal(words({}, { steps: 13, helpers: 2 }).line, 'Worked for 2m 1s · 13 actions · 2 helpers');
  assert.equal(words({ ms: 400 }, { steps: 1 }).line, 'Worked · 1 action');
  assert.equal(words({ partial: true }, { steps: 40 }).line, 'Worked · 40+ actions');
  assert.equal(words({ ms: 12000 }, { thoughts: 1 }).line, 'Thought for 12s');
  // How long it worked: it may have waited an hour for its person before they stopped it.
  assert.equal(words({ stopped: true }, { steps: 3 }).line, 'Stopped · 2m 1s of work · 3 actions');
  assert.equal(words({ stopped: true, ms: 400 }, {}).line, 'Stopped');
  assert.equal(words({ stopped: 'restart' }, { steps: 3 }).line, 'Cut off by a restart · 2m 1s of work · 3 actions');
  assert.equal(words({ stopped: 'restart', ms: 400 }, { thoughts: 1 }).line, 'Cut off by a restart');
  assert.equal(words({ live: true }, { steps: 3, changed: new Set(['a.ts']) }).line, 'Working · 3 actions');
});

test('what the person said no to is told, by its number', () => {
  assert.equal(words({}, { steps: 1, denied: 1 }).line, 'Worked for 2m 1s · 1 action · 1 denied');
  assert.equal(words({}, { steps: 13, denied: 2, changed: new Set(['a.ts']) }).line, 'Worked for 2m 1s · a.ts changed · 2 denied');
  assert.equal(words({}, { steps: 13 }).line, 'Worked for 2m 1s · 13 actions');
});

test('what never ran is no action: it is told by its number too', () => {
  assert.equal(words({}, { undone: 1 }).line, 'Worked for 2m 1s · 1 not done');
  assert.equal(words({}, { steps: 3, denied: 1, undone: 2 }).line, 'Worked for 2m 1s · 3 actions · 1 denied · 2 not done');
  assert.equal(words({}, { steps: 3, undone: 1, changed: new Set(['a.ts']) }).line, 'Worked for 2m 1s · a.ts changed · 1 not done');
  // It wanted to do something: that is more than a thought.
  assert.equal(words({}, { thoughts: 1, undone: 1 }).line, 'Worked for 2m 1s · 1 not done');
  assert.equal(words({}, { thoughts: 1, denied: 1 }).line, 'Worked for 2m 1s · 1 denied');
});

test('with its plan inside, the line says how that ended', () => {
  const plan = (done, total, status = '', stopped = false) => at.planWords({ ms: 250000, stopped }, { done, total, status }, 'due.ts changed');
  assert.equal(plan(7, 7), 'Done · 7 of 7 · 4m 10s · due.ts changed');
  assert.equal(plan(7, 7, 'Check failed'), 'Check failed · 7 of 7 · 4m 10s · due.ts changed');
  assert.equal(plan(5, 7), 'Worked for 4m 10s · 5 of 7 done · due.ts changed');
  assert.equal(plan(5, 7, '', true), 'Stopped · 4m 10s of work · 5 of 7 done · due.ts changed');
});

test('a failure says why in one line for the person, what the provider said comes after it', () => {
  // Windows without Tessera Guard, in the server's own words: the person reads others, and is asked right there.
  const needed = /pub const NEEDED: &str = "([^"]+)"/.exec(fs.readFileSync(new URL('../../../../crates/core/src/guard/mod.rs', import.meta.url), 'utf8'))[1];
  assert.deepEqual(at.failure(`Could not start Claude Code (C:\\Users\\Ann\\claude.exe): it wasn't run: ${needed}`), { why: at.CANT_START, more: '' });
  assert.equal(tools.notRun(`Failed to start shell: it wasn't run: ${needed}`), 'Not allowed by Windows yet');
  assert.equal(tools.notRun("Failed to start shell: it wasn't run: Tessera Guard didn't take it in"), undefined);
  assert.deepEqual(at.failure('Birch is busy.\nHTTP 529: {"type":"overloaded_error"}'), { why: 'Birch is busy.', more: 'HTTP 529: {"type":"overloaded_error"}' });
  assert.deepEqual(at.failure('Your Claude sign-in ended.\nSign in again in Settings → Models, then send a message to try again.'), { why: 'Your Claude sign-in ended.', more: 'Sign in again in Settings → Models, then send a message to try again.' });
  // One line of an older server.
  assert.deepEqual(at.failure('Model request failed: HTTP 529: overloaded_error'), { why: 'The model is busy.', more: 'HTTP 529: overloaded_error' });
  assert.deepEqual(at.failure('Model request failed: connection refused — start it, or pick another model for this chat.'), { why: 'The model didn’t answer.', more: 'connection refused — start it, or pick another model for this chat.' });
  assert.match(at.failure("Your Claude plan's weekly limit is reached. It resets at 2026-10-12T16:00:00Z. Send a message later to continue, or choose another model.").why, /^Your Claude plan's weekly limit is reached\. It resets at (?!2026-)/);
});

test('a reply that broke off is told once, by the notice that ends the turn', () => {
  const cut = 'The model did not finish its reply successfully. Partial text was kept. Send a message to try again.';
  const reply = { ...call, stop: 'error', error: cut };
  const result = { kind: 'tool_result', seq: 3, ts: 3000, call_id: 'c2', tool: 'bash', content: [], is_error: true };
  const notice = { kind: 'notice', seq: 4, ts: 4000, level: 'error', text: cut };
  const kinds = entries => transcript.deriveItems(entries, new transcript.ItemCache(), false).filter(it => it.k === 'stop' || it.k === 'notice').map(it => it.k);
  assert.deepEqual(kinds([ask, reply, result, notice]), ['notice']);
  assert.deepEqual(kinds([ask, reply, notice]), ['notice']);
  // Nothing else says it.
  assert.deepEqual(kinds([ask, reply, result]), ['stop']);
  assert.deepEqual(kinds([ask, reply, { ...notice, text: 'Could not save the change of model.' }]), ['stop', 'notice']);
});
