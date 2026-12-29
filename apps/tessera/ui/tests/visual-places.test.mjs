// Where the chat draws a visual (src/lib/visualPlaces.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/visualPlaces.ts', import.meta.url), 'utf8');
const lib = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(lib);
const call = (key, turn, message, version, board = 'wb_a') => ({ key, board, turn, message, version });
const block = (key, turn, message, board = 'wb_a') => ({ key, board, turn, message, block: true });
const placed = (...mentions) => Object.fromEntries(lib.placeVisuals(mentions));

test('a call without a block draws it at the call', () => {
  assert.deepEqual(placed(call('c1', 0, 0, 1)), { c1: 'draw' });
});
test('within a turn it is drawn once: at its block, else at the last call', () => {
  assert.deepEqual(placed(call('c1', 0, 0, 1), block('a#0', 0, 1)), { c1: 'none', 'a#0': 'draw' });
  assert.deepEqual(placed(call('c1', 0, 0, 1), call('c2', 0, 1, 2)), { c1: 'none', c2: 'draw' });
  // Two blocks of one answer: the first draws it.
  assert.deepEqual(placed(call('c1', 0, 0, 1), block('a#0', 0, 1), block('a#1', 0, 1)), { c1: 'none', 'a#0': 'draw', 'a#1': 'none' });
  // Placed in a note on the way, then again in the answer: the answer has it, the note says where it went.
  assert.deepEqual(placed(call('c1', 0, 0, 1), block('n#0', 0, 1), block('a#0', 0, 3)), { c1: 'none', 'n#0': { to: 'a#0' }, 'a#0': 'draw' });
  // Shown again after the note, and the answer has no block: the last call has it.
  assert.deepEqual(placed(call('c1', 0, 0, 1), block('n#0', 0, 1), call('c2', 0, 2, 2)), { c1: 'none', 'n#0': { to: 'c2' }, c2: 'draw' });
});
test('a later turn that shows it again draws it again, and the older place keeps the same version', () => {
  assert.deepEqual(placed(call('c1', 0, 0, 1), block('a#0', 0, 1), block('b#0', 2, 4)), { c1: 'none', 'a#0': 'draw', 'b#0': 'draw' });
  assert.deepEqual(placed(call('c1', 0, 0, 1), block('a#0', 0, 1), block('b#0', 2, 4), block('d#0', 5, 9)), { c1: 'none', 'a#0': 'draw', 'b#0': 'draw', 'd#0': 'draw' });
});
test('updated since: the older place leads to the newest one', () => {
  assert.deepEqual(placed(call('c1', 0, 0, 1), block('a#0', 0, 1), call('c2', 1, 2, 2), block('b#0', 1, 3)),
    { c1: 'none', 'a#0': { to: 'b#0' }, c2: 'none', 'b#0': 'draw' });
  // Three turns: both older ones lead to the newest, except one that shows the same version.
  assert.deepEqual(placed(call('c1', 0, 0, 1), call('c2', 1, 2, 2), block('d#0', 2, 4)), { c1: { to: 'd#0' }, c2: 'draw', 'd#0': 'draw' });
});
test('records without a version are current unless a later call showed the same visual', () => {
  assert.deepEqual(placed(call('c1', 0, 0), block('b#0', 1, 3)), { c1: 'draw', 'b#0': 'draw' });
  assert.deepEqual(placed(call('c1', 0, 0), call('c2', 1, 3)), { c1: { to: 'c2' }, c2: 'draw' });
  assert.deepEqual(placed(call('c1', 0, 0), call('c2', 1, 3, 2)), { c1: { to: 'c2' }, c2: 'draw' });
  // The call that made it is in an older page of the history: its block still draws it.
  assert.deepEqual(placed(block('a#0', 0, 1), block('b#0', 1, 3)), { 'a#0': 'draw', 'b#0': 'draw' });
});
test('one visual never decides about another', () => {
  assert.deepEqual(placed(call('c1', 0, 0, 1), call('x1', 0, 0, 1, 'wb_b'), block('a#0', 0, 1, 'wb_b')), { c1: 'draw', x1: 'none', 'a#0': 'draw' });
});
