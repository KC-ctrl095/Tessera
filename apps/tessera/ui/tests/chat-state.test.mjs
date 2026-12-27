// What a chat is doing (lib/chatState.ts), the one line for its row, its tab, its window and the phone: no browser, no server.
import assert from 'node:assert/strict';
import test from 'node:test';
import { said } from './fixtures/transcript.mjs';
const { stateOf, howLong, inBackground, stateWords } = said;

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T = new Date(2026, 11, 23, 14, 0).getTime();
const chat = (over = {}) => ({ id: 's', status: 'idle', updated_at: T - 5 * MIN, preview: 'The tests are green.', ...over });
const line = (over, here = {}) => stateOf(chat(over), here, T);
const need = (what, since, kind = 'approval') => ({ kind, what, since });

test('a chat at rest whose answer was seen says nothing', () => {
  assert.equal(line(), undefined);
  assert.equal(line({ now: {} }), undefined);
  assert.equal(stateWords(undefined), '');
});

test('what it needs comes before everything else, the oldest first', () => {
  const now = { needs: [need('Delete 2 folders?', T - 9 * MIN), need('Sign in to GitHub', T - MIN, 'login')], doing: 'Clearing up', since: T - HOUR, waits: 'Waiting for 2 helpers', stopped: 'Stopped with an error' };
  for (const status of ['awaiting_approval', 'running', 'idle', 'error']) {
    const s = line({ status, now }, { unseen: true });
    assert.deepEqual(s, { kind: 'needs', words: 'Delete 2 folders?', more: 'and 1 more', since: T - 9 * MIN });
    assert.equal(stateWords(s), 'Needs you: Delete 2 folders? and 1 more');
  }
  assert.equal(line({ now: { needs: [need('Which one?', T, 'question')] } }).more, undefined);
});

test('a message to it that did not get out comes before what it does', () => {
  const busy = { status: 'running', now: { doing: 'Running the tests', since: T - 12 * MIN } };
  assert.deepEqual(line(busy, { unsent: 'waits' }), { kind: 'waiting', words: 'Message waits for the network' });
  assert.deepEqual(line(busy, { unsent: 'refused', unseen: true }), { kind: 'stopped', words: 'Message not sent' });
  assert.equal(stateWords(line({}, { unsent: 'refused' })), 'Stopped: Message not sent');
  assert.equal(line({ now: { needs: [need('Delete 2 folders?', T)] } }, { unsent: 'refused' }).words, 'Delete 2 folders?', 'its question comes first');
});

test('at work: what it does, how far, and since when', () => {
  const s = line({ status: 'running', now: { doing: 'Running the tests', far: [3, 7], since: T - 12 * MIN } }, { unseen: true });
  assert.deepEqual(s, { kind: 'working', words: 'Running the tests', more: '3 of 7', since: T - 12 * MIN });
  assert.equal(stateWords(s), 'Working: Running the tests, 3 of 7');
  // It has said nothing yet.
  assert.equal(stateWords(line({ status: 'running', now: { since: T } })), 'Working');
  // How long it shortens its history is not how long it has worked.
  assert.equal(line({ status: 'compacting', now: { doing: 'Shortening the chat history', since: T - HOUR } }, { status: T - 2 * MIN }).since, T - 2 * MIN);
});

test('its clock is that of the step that runs, and it thinks once that has been over for a moment', () => {
  const now = { doing: 'Build the planner', since: T - HOUR, step_since: T - 41_000 };
  assert.deepEqual(line({ status: 'running', now }), { kind: 'working', words: 'Build the planner', more: undefined, since: T - 41_000 });
  // Quick steps follow each other: its words stay, and count no more.
  const over = (ms) => line({ status: 'running', now: { doing: 'Build the planner', since: T - HOUR, step_over: T - ms } });
  assert.deepEqual([over(0).words, over(0).since, over(2_900).words], ['Build the planner', undefined, 'Build the planner']);
  assert.deepEqual([over(3_000).words, over(3_000).since], ['Thinking', T - 3_000]);
  // For how long it has been writing its answer says nothing.
  assert.equal(line({ status: 'running', now: { doing: 'Writing a reply', since: T - HOUR } }).since, undefined);
  // Open here, it says what its own line says, to the word and to the second.
  assert.deepEqual(line({ status: 'running', now: { ...now, far: [2, 5] } }, { doing: () => ({ words: 'Thinking', since: T - 8_000 }) }), { kind: 'working', words: 'Thinking', more: '2 of 5', since: T - 8_000 });
});

test('a command that goes on in the background is said by its name, and for how long it runs', () => {
  const command = (what, since, more = {}) => ({ call_id: `c${since}`, what, since, ...more });
  const one = line({ background_jobs: 1, commands: [command('Build the planner', T - 48_000)] }, { unseen: true });
  assert.deepEqual(one, { kind: 'working', words: 'Build the planner', more: 'in the background', since: T - 48_000 });
  assert.equal(stateWords(one), 'Working: Build the planner in the background');
  // Several: how many, and since when the first of them.
  const two = line({ background_jobs: 2, commands: [command('Build the planner', T - 72_000), command('Run the tests', T - 9_000)] });
  assert.deepEqual([two.kind, two.words, two.more, two.since], ['working', '2 commands in the background', undefined, T - 72_000]);
  // Nobody said what it does, or an older server that knows only their number.
  assert.deepEqual([line({ commands: [command('', T - 5_000)] }).words, line({ background_jobs: 1 }).words, line({ background_jobs: 3 }).words], ['1 command in the background', '1 command in the background', '3 commands in the background']);
  assert.equal(line({ background_jobs: 1 }).since, undefined);
  // No processor is free for it yet: it waits, and has no clock.
  assert.deepEqual(inBackground({ commands: [command('Build the planner', T, { waits: true })] }), { kind: 'waiting', words: 'Build the planner', more: 'waiting for its turn' });
  // What the person has to do comes first, then what the agent does itself, then the command, then why it stopped.
  const all = { commands: [command('Build the planner', T - 48_000)], now: { stopped: 'Usage limit reached', ended: 'Lint finished, 9s' } };
  assert.equal(line({ ...all, now: { ...all.now, needs: [need('Delete 2 folders?', T)] } }).words, 'Delete 2 folders?');
  assert.equal(line({ ...all, status: 'running', now: { doing: 'Reading files' } }).words, 'Reading files');
  assert.equal(line(all).words, 'Build the planner');
});

test('how a command went after its turn: until somebody saw it, and in its own window until it works again', () => {
  const ended = { now: { ended: 'Build the planner finished, 1m 30s' } };
  assert.deepEqual(line(ended, { unseen: true }), { kind: 'done', words: 'Build the planner finished, 1m 30s', since: T - 5 * MIN });
  assert.equal(line(ended), undefined);
  assert.equal(line(ended, { inside: true }).words, 'Build the planner finished, 1m 30s');
  assert.equal(line({ now: { stopped: 'Build the planner failed, exit 1' } }, { unseen: true }).kind, 'stopped');
  // It is news like the end of a turn is, and says more than how the agent's own part went.
  const news = { now: { ...ended.now, done: { at: T - MIN, took: 90_000 } } };
  for (const here of [{}, { inside: true }]) assert.deepEqual(line(news, here), { kind: 'done', words: 'Build the planner finished, 1m 30s', since: T - MIN });
  assert.equal(line(news, { seen: true }), undefined);
  assert.equal(line(news, { seen: true, inside: true }).words, 'Build the planner finished, 1m 30s');
  // A goal the person set stands there again once they have seen it.
  const goal = { reached: false, steps: [3, 7] };
  assert.equal(line({ now: { ...news.now, goal } }).words, 'Build the planner finished, 1m 30s');
  assert.equal(line({ now: { ...ended.now, goal } }, { inside: true }).words, 'Goal not reached yet');
});

test('it waits for something of its own: until when, else since when', () => {
  const limit = line({ status: 'running', now: { waits: 'Usage limit reached', until: T + HOUR, doing: 'Reading files', since: T - HOUR } });
  assert.equal(limit.kind, 'waiting');
  assert.match(limit.more, /^until \D*3/);
  assert.equal(limit.since, undefined, 'never two times on one line');
  assert.match(stateWords(limit), /^Usage limit reached until /);
  // Helpers at work are work, and its clock is theirs.
  const work = line({ now: { waits: '1 of 3 helpers working', step_since: T - 13_000 } });
  assert.deepEqual(work, { kind: 'working', words: '1 of 3 helpers working', since: T - 13_000 });
  assert.equal(line({ now: { waits: '2 helpers waiting' } }).kind, 'waiting');
  // (As a server from before said it.)
  const helpers = line({ now: { waits: 'Waiting for 2 helpers' } });
  assert.deepEqual([helpers.kind, helpers.words, helpers.more, helpers.since], ['waiting', 'Waiting for 2 helpers', undefined, T - 5 * MIN], 'also after its turn');
  // It rests and goes on by itself: when it looks again, else that it does.
  const training = { now: { waits: 'Waiting for the training', until: T + HOUR } };
  assert.match(line(training).more, /^looks again at \D*3/);
  assert.deepEqual([line(training).kind, line(training).since], ['waiting', undefined], 'never two times on one line');
  assert.match(stateWords(line(training)), /^Waiting for the training, looks again at /);
  assert.match(line({ now: { waits: 'Waiting', until: T + 30 * HOUR } }).more, /^looks again \p{L}{2,}.*\d/u, 'another day has its name');
  assert.deepEqual(line({ now: { waits: 'Waiting for the training', since: T - HOUR } }), { kind: 'waiting', words: 'Waiting for the training', more: 'goes on by itself', since: T - HOUR });
  // Its helpers work on after its answer: since that, whatever else its chat was changed by.
  assert.equal(line({ now: { waits: 'Waiting for 2 helpers', since: T - 9 * MIN } }).since, T - 9 * MIN);
  // Its model doesn't answer: how long it has worked is not how long it waits, and how often it was asked says nothing.
  const busy = 'Birch is busy, trying again';
  for (const n of [2, 9]) assert.deepEqual(line({ status: 'running', waiting: `${busy} (${n} of 10)`, now: { waits: `${busy} (${n} of 10)`, since: T - HOUR } }), { kind: 'waiting', words: busy, more: undefined, since: undefined });
  assert.equal(line({ status: 'running', helper_queued: true, now: { waits: 'Waiting for its turn', since: T - HOUR } }).since, undefined);
  // Why the local model is not free yet falls out of a narrow line as a whole. A model may have a colon in its name.
  const queued = 'Waiting for the local model: another chat is using it';
  const local = line({ status: 'running', local_model_wait: queued, now: { waits: queued, since: T - HOUR } });
  assert.deepEqual(local, { kind: 'waiting', words: 'Waiting for the local model', more: 'another chat is using it', since: undefined });
  assert.equal(stateWords(local), 'Waiting for the local model, another chat is using it');
  assert.equal(line({ status: 'running', now: { waits: 'Qwen: Birch 27B is busy, trying again' } }).words, 'Qwen: Birch 27B is busy, trying again');
});

test('it stopped: why, and what helps', () => {
  const s = line({ status: 'error', now: { stopped: "Sign-in doesn't work", helps: 'Sign in again' } }, { unseen: true });
  assert.deepEqual(s, { kind: 'stopped', words: "Sign-in doesn't work", more: 'Sign in again', since: T - 5 * MIN });
  assert.equal(stateWords(s), "Stopped: Sign-in doesn't work, Sign in again");
  assert.equal(stateWords(line({ now: { stopped: 'Stopped by a restart' } })), 'Stopped by a restart', 'the word once');
  // A limit: when it resets, and once it has, that it is worth another try.
  const limit = (until) => line({ now: { stopped: 'Usage limit reached', helps: 'Use another model', until } }).more;
  assert.match(limit(T + HOUR), /^resets \D*3/);
  assert.equal(limit(T - HOUR), 'Try again');
  // Seen and left alone for a week it is no news, one nobody has seen is.
  const old = { now: { stopped: 'Stopped by a restart' }, updated_at: T - 8 * DAY };
  assert.equal(line(old), undefined);
  assert.equal(line(old, { unseen: true }).kind, 'stopped');
});

test('done and not seen yet: the first words of what came out', () => {
  assert.deepEqual(line({}, { unseen: true }), { kind: 'done', words: 'The tests are green.', since: T - 5 * MIN });
  assert.equal(stateWords(line({}, { unseen: true })), 'New answer: The tests are green.');
  assert.equal(stateWords(line({ preview: '' }, { unseen: true })), 'Done');
});

test('how it ended stays until the person was in it: what came out, or how long it took, and a plan it left open', () => {
  const at = T - 3 * MIN, done = { at, took: 134_000 };
  assert.deepEqual(line({ now: { done } }), { kind: 'done', words: 'The tests are green.', since: at });
  assert.deepEqual(line({ now: { done }, preview: '' }), { kind: 'done', words: 'Done', more: '2m 14s', since: at });
  assert.equal(stateWords(line({ now: { done }, preview: '' })), 'Done, 2m 14s');
  // Its own window shows what came out: its line says that it is done, and how long it took.
  assert.deepEqual(line({ now: { done } }, { inside: true }), { kind: 'done', words: 'Done', more: '2m 14s', since: at });
  const plan = { now: { done: { ...done, far: [2, 5] } } };
  for (const here of [{}, { inside: true }, { unseen: true }]) assert.deepEqual(line(plan, here), { kind: 'done', words: '2 of 5 done, stopped', since: at });
  assert.equal(line(plan, { seen: true }), undefined);
  assert.equal(line({ now: { done } }, { seen: true }), undefined);
  // What it needs, does or failed at comes first.
  assert.equal(line({ now: { done, needs: [need('Which one?', T, 'question')] } }).kind, 'needs');
  assert.equal(line({ status: 'running', now: { done, doing: 'Reading files' } }).kind, 'working');
  assert.equal(line({ status: 'error', now: { done, stopped: 'Usage limit reached' } }).kind, 'stopped');
});

test('an older server says less, and nothing wrong', () => {
  assert.deepEqual(line({ status: 'awaiting_approval' }, { asks: true }), { kind: 'needs', words: 'Waiting for your answer' });
  // What a helper needs the server tells of the chat it works for, where the card is. The helper still waits for it.
  assert.equal(line({ kind: 'subagent', status: 'awaiting_approval', now: { doing: 'Reading files', since: T } }, { asks: true }).kind, 'needs');
  assert.deepEqual(line({ status: 'running' }, { began: T - MIN }), { kind: 'working', words: 'Working', more: undefined, since: T - MIN });
  assert.equal(line({ status: 'running', local_model_wait: 'Waiting for the local model' }).words, 'Waiting for the local model');
  assert.equal(line({ status: 'running', waiting: 'The model is busy, trying again (2 of 5)' }).kind, 'waiting');
  assert.equal(line({ status: 'error' }).words, 'Stopped with an error');
});

test('how long, in few signs', () => {
  const long = (ms) => howLong(T - ms, T);
  assert.deepEqual([0, 59_000, MIN, 59 * MIN, HOUR, HOUR + 5 * MIN, 23 * HOUR + 59 * MIN, DAY, 3.9 * DAY].map(long), ['', '', '1m', '59m', '1h', '1h 5m', '23h 59m', '1d', '3d']);
  assert.equal(howLong(undefined, T), '');
  assert.equal(howLong(T + HOUR, T), '', 'a clock that runs behind');
});

test('at rest it says how the goal stands that the person set', () => {
  const at = (goal, here = {}, over = {}) => line({ now: { goal }, ...over }, here);
  assert.deepEqual(at({ reached: false, steps: [2, 5] }), { kind: 'goal', words: 'Goal not reached yet', more: '2 of 5', since: T - 5 * MIN });
  assert.equal(stateWords(at({ reached: false, steps: [2, 5] })), 'Goal not reached yet, 2 of 5');
  assert.equal(at({ reached: false }).more, undefined, 'without a plan there is nothing to count');
  assert.deepEqual(at({ reached: true, steps: [5, 5] }), { kind: 'goal', words: 'Goal reached', more: undefined, since: T - 5 * MIN });
  // An answer nobody has seen stays news.
  assert.equal(at({ reached: true, steps: [5, 5] }, { unseen: true }).kind, 'done');
  // What it needs, does or stopped for comes first.
  assert.equal(line({ now: { goal: { reached: false }, stopped: 'Usage limit reached' } }).words, 'Usage limit reached');
  assert.equal(line({ status: 'running', now: { goal: { reached: false }, doing: 'Running the tests' } }).words, 'Running the tests');
  // Old news goes: one that was reached after a day, one that was left after a week.
  assert.equal(at({ reached: true }, {}, { updated_at: T - 2 * DAY }), undefined);
  assert.equal(at({ reached: false }, {}, { updated_at: T - 2 * DAY }).words, 'Goal not reached yet');
  assert.equal(at({ reached: false }, {}, { updated_at: T - 8 * DAY }), undefined);
});
