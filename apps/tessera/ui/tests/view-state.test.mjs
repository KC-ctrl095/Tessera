// The transcript's one view state (src/lib/viewState.ts): following, holding a reply's opening,
// reading by hand. Each test is a story a reader can be in; none of them may end without a way back.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/lib/viewState.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const m = {};
runInNewContext(js, { exports: m });
const { VIEW_START, viewStep, detached, returnLabel, replyId } = m;

/** Plays events from the start; returns the state and every effect asked for, in order. */
function play(...events) {
  let s = VIEW_START;
  const effects = [];
  for (const e of events) {
    const [next, effect] = viewStep(s, typeof e === 'string' ? { type: e } : e);
    s = next;
    if (effect) effects.push(effect);
  }
  return { s, effects, mode: s.mode };
}
const reply = (id, resting = false) => ({ type: 'reply', id, resting });
const same = (a, b) => assert.deepEqual({ ...a }, b);

test('a reply that starts while following is placed once and followed while it fits', () => {
  const r = play(reply('t1'));
  same(r.s, { mode: 'following', reply: 't1', pending: null });
  assert.deepEqual(r.effects, ['place']);
});

test('the same reply going on (another part, a closing line) is never placed again', () => {
  const r = play(reply('t1'), reply('t1'), reply('t1'));
  assert.equal(r.mode, 'following');
  assert.deepEqual(r.effects, ['place']);
  const [again] = viewStep(r.s, reply('t1'));
  assert.equal(again, r.s, 'the state object itself is unchanged');
});

test('overflow holds just this block, not the report when the next action starts', () => {
  const r = play(reply('t1'), 'overflow');
  assert.equal(r.mode, 'holding');
  assert.equal(detached(r.s), true);
  for (const e of ['lift', 'overflow', reply('t1')]) {
    const [next] = viewStep(r.s, typeof e === 'string' ? { type: e } : e);
    assert.equal(next, r.s, 'more of the same block cannot move its opening');
  }
  for (const e of ['work', 'turn']) {
    const [next] = viewStep(r.s, { type: e });
    assert.equal(next.mode, 'following');
    assert.equal(detached(next), false);
  }
  const fit = play(reply('t1'), 'overflow', 'fit');
  assert.equal(fit.mode, 'following');
  assert.deepEqual(fit.effects, ['place']);
  const final = play(reply('t1'), 'overflow', 'work', reply('t2'));
  assert.deepEqual(final.effects, ['place', 'release', 'place']);
  assert.equal(detached(final.s), false);
});

test('a detached reader whose answer turns into work again keeps the way back, whatever the turn does', () => {
  // The hole in the old flags: reading an answer, the turn goes back to work with its line in view.
  const r = play(reply('t1'), 'overflow', 'leave', 'work', reply('t1\nc2'), 'work');
  assert.equal(r.mode, 'reading');
  assert.equal(detached(r.s), true);
  assert.equal(returnLabel(0), 'Latest');
  assert.equal(returnLabel(2), '2 new messages');
  assert.equal(returnLabel(1), '1 new message');
});

test('only the reader ends reading: the control, End, sending, scrolling to the end', () => {
  const away = play(reply('t1'), 'overflow', 'leave');
  for (const e of ['work', 'turn', 'lift', 'overflow', 'leave']) assert.equal(viewStep(away.s, { type: e })[0].mode, 'reading', e);
  assert.equal(viewStep(away.s, { type: 'return' })[0].mode, 'following');
});

test('a reply that begins under a resting finger waits for the finger, and is placed even if it has finished by then', () => {
  const held = play(reply('t1', true));
  same(held.s, { mode: 'following', reply: null, pending: 't1' });
  assert.deepEqual(held.effects, [], 'nothing moves under the finger');
  // More of it arrives, it is committed, the turn ends: the placement is still owed to that reply.
  const r = play(reply('t1', true), reply('t1', true), 'lift');
  same(r.s, { mode: 'following', reply: 't1', pending: null });
  assert.deepEqual(r.effects, ['place']);
});

test('the finger scrolled away instead: the pending reply is passed over, not placed on return', () => {
  const r = play(reply('t1', true), 'leave');
  same(r.s, { mode: 'reading', reply: 't1', pending: null });
  const back = play(reply('t1', true), 'leave', 'return', reply('t1'), 'lift');
  assert.equal(back.mode, 'following');
  assert.deepEqual(back.effects, []);
});

test('asking for the end passes over a reply even while its placement is pending', () => {
  const r = play(reply('t1', true), 'return', 'lift', reply('t1'));
  same(r.s, { mode: 'following', reply: 't1', pending: null });
  assert.deepEqual(r.effects, []);
});

test('a finger lifting with nothing pending changes nothing', () => {
  assert.equal(play('lift').mode, 'following');
  const r = play(reply('t1'), 'lift');
  assert.equal(r.mode, 'following');
  assert.deepEqual(r.effects, ['place']);
});

test('a reply that was a report: the turn works again and its end is followed', () => {
  const r = play(reply('t1'), 'work');
  same(r.s, { mode: 'following', reply: 't1', pending: null });
  // The report under a finger never got its room: nothing is owed once the work goes on.
  const p = play(reply('t1', true), 'work', 'lift');
  same(p.s, { mode: 'following', reply: null, pending: null });
  assert.deepEqual(p.effects, ['release']);
});

test('the next reply of the turn gets its own room', () => {
  const r = play(reply('t1'), 'work', reply('t1\nc7'));
  same(r.s, { mode: 'following', reply: 't1\nc7', pending: null });
  assert.deepEqual(r.effects, ['place', 'release', 'place']);
  // Also straight from one held reply to the next.
  assert.deepEqual(play(reply('a'), reply('b')).effects, ['place', 'place']);
});

test('a reply that starts while the reader is away is noted, not placed, and not placed on return', () => {
  const r = play('leave', reply('t1'));
  same(r.s, { mode: 'reading', reply: 't1', pending: null });
  const back = play('leave', reply('t1'), 'return', reply('t1'));
  assert.equal(back.mode, 'following');
  assert.deepEqual(back.effects, []);
});

test('a chat opened with a reply already on the page starts at its end: the reply is noted, never placed', () => {
  const r = play({ type: 'noted', id: 't1' }, reply('t1'), 'lift');
  same(r.s, { mode: 'following', reply: 't1', pending: null });
  assert.deepEqual(r.effects, []);
  // The next reply of that turn starts on this screen and gets its room.
  assert.deepEqual(play({ type: 'noted', id: 't1' }, 'work', reply('t1\nc2')).effects, ['release', 'place']);
  // Noting changes nothing for a reply being held, or for a reader who is away.
  // The one that is held goes by another name (the note before it is back over it): held on, and never placed again.
  const held = play(reply('t1'), 'overflow', { type: 'noted', id: 't2' }, reply('t2'));
  assert.equal(held.mode, 'holding');
  assert.deepEqual(held.effects, ['place']);
  assert.equal(play('leave', { type: 'noted', id: 't2' }).mode, 'reading');
});

test('another turn gives the room back in every state and never moves a reader', () => {
  assert.deepEqual(play('turn').effects, ['release']);
  const held = play(reply('t1'), 'overflow', 'turn');
  assert.equal(held.mode, 'following');
  assert.deepEqual(held.effects, ['place', 'release']);
  const away = play(reply('t1'), 'overflow', 'leave', 'turn');
  assert.equal(away.mode, 'reading');
  assert.equal(play(reply('t1', true), 'turn').s.pending, null);
});

test('opening something else while a reply is held goes back to following, never to reading', () => {
  const r = play(reply('t1'), 'overflow', 'return');
  assert.equal(r.mode, 'following');
  assert.equal(detached(r.s), false);
  // And the reply is not placed a second time as it goes on.
  assert.deepEqual(play(reply('t1'), 'return', reply('t1')).effects, ['place']);
});

test('every state answers every event, and no event makes a detached reader lose the control without their doing', () => {
  const events = [reply('x'), reply('x', true), reply('y'), { type: 'noted', id: 'z' }, 'lift', 'overflow', 'fit', 'work', 'turn', 'leave', 'return'].map(e => typeof e === 'string' ? { type: e } : e);
  const seen = new Map([[JSON.stringify(VIEW_START), VIEW_START]]);
  const queue = [VIEW_START];
  while (queue.length) {
    const s = queue.shift();
    for (const e of events) {
      const [next, effect] = viewStep(s, e);
      assert.ok(['following', 'holding', 'reading'].includes(next.mode));
      assert.ok(effect === undefined || effect === 'place' || effect === 'release');
      if (effect === 'place') assert.equal(next.mode, 'following', 'a placement follows until the opening reaches the top');
      if (next.mode === 'holding') assert.ok(next.reply, 'holding names its reply');
      if (next.mode === 'reading') assert.equal(next.pending, null, 'nothing is owed to a reader who is away');
      if (s.mode === 'reading' && e.type !== 'return') assert.equal(next.mode, 'reading', `${e.type} must not end reading`);
      const k = JSON.stringify(next);
      if (!seen.has(k)) { seen.set(k, next); queue.push(next); }
    }
  }
  assert.ok(seen.size >= 8, `the walk reached ${seen.size} states`);
});

test('a reply is known by its turn and its first row', () => {
  assert.equal(replyId('fold:1', 'live:3'), replyId('fold:1', 'live:3'));
  assert.notEqual(replyId('fold:1', 'live:3'), replyId('fold:1', 'live:4'));
  assert.notEqual(replyId('fold:1', ''), replyId('fold:2', ''));
});
