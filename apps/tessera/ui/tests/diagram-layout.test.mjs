import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/lib/diagramLayout.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const api = {};
runInNewContext(js, { exports: api });
const layout = (ids, ...pairs) => structuredClone(api.diagramLayout([...ids], pairs.map(([from, to]) => ({ from, to }))));

test('chain ranks are independent of node and link order', () => {
  assert.deepEqual(layout('cbad', 'bc', 'ab', 'cd'), {
    ranks: [['a'], ['b'], ['c'], ['d']],
    spans: [{ from: 1, to: 2 }, { from: 0, to: 1 }, { from: 2, to: 3 }],
  });
});

test('tree groups siblings below their parents and breaks ties by input order', () => {
  assert.deepEqual(layout('abcdefg', 'ac', 'ab', 'cd', 'bg', 'cf', 'be').ranks,
    [['a'], ['b', 'c'], ['e', 'g', 'd', 'f']]);
});

test('diamond uses the longest path even with a direct shortcut', () => {
  const { ranks, spans } = layout('abcd', 'ad', 'ab', 'bd', 'ac', 'cd');
  assert.deepEqual(ranks, [['a'], ['b', 'c'], ['d']]);
  assert.deepEqual(spans[0], { from: 0, to: 2 });
});

test('back edges in a cycle keep their endpoints, even with a two-way link', () => {
  assert.deepEqual(layout('abc', 'ab', 'bc', 'ca', 'cb'), {
    ranks: [['a'], ['b'], ['c']],
    spans: [{ from: 0, to: 1 }, { from: 1, to: 2 }, { from: 2, to: 0 }, { from: 2, to: 1 }],
  });
});

test('disconnected nodes and all sources share the first rank', () => {
  assert.deepEqual(layout('abcdef', 'fe', 'ab').ranks, [['a', 'c', 'd', 'f'], ['b', 'e']]);
  assert.deepEqual(layout('a'), { ranks: [['a']], spans: [] });
});

test('all 24 nodes can be separate ranks', () => {
  const ids = Array.from({ length: 24 }, (_, i) => String(i));
  const result = layout(ids, ...ids.slice(1).map((id, i) => [ids[i], id]));
  assert.deepEqual(result.ranks, ids.map(id => [id]));
});

test('deterministic with cycles and competing barycenters, without mutating input', () => {
  const ids = Object.freeze([...'abcdefgh']);
  const edges = Object.freeze(['ab', 'bc', 'ca', 'bd', 'fd', 'eg', 'ge', 'dc', 'gc'].map(([from, to]) => Object.freeze({ from, to })));
  const first = api.diagramLayout(ids, edges);
  assert.deepEqual(api.diagramLayout(ids, edges), first);
  assert.ok(first.spans.every(({ from, to }) => from !== to));
  assert.deepEqual([...first.ranks.flat()].sort(), ids);
});
