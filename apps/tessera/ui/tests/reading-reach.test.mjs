// A reader away from the end: only changes at or before their place can move it
// (src/components/chat/TranscriptHistory.ts `reaches`). Everything written below is left unmeasured.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/components/chat/TranscriptHistory.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const m = {};
// The module's imports are for paging; `reaches` needs none of them.
runInNewContext(js, { exports: m, require: () => ({}), Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, requestAnimationFrame() {} });

/** A page of nodes with the two DOM questions `reaches` asks, answered from document order. */
function page(shape) {
  const all = [];
  const make = (name, kids = {}, parent = null) => {
    const node = { name, parent, kids: [] };
    node.contains = (n) => { for (let x = n; x; x = x.parent) if (x === node) return true; return false; };
    node.compareDocumentPosition = (n) => n === node ? 0 : n.contains(node) ? 10 : node.contains(n) ? 20 : all.indexOf(n) > all.indexOf(node) ? 4 : 2;
    all.push(node);
    for (const [k, v] of Object.entries(kids)) node.kids.push(make(k, v, node));
    return node;
  };
  make('content', shape);
  return Object.fromEntries(all.map(n => [n.name, n]));
}
// The reader is at paragraph `p2` of the answer in row `r2`; a reply is being written in `r3`.
const dom = () => page({ r1: { fold: {} }, r2: { p1: {}, p2: { word: {} }, p3: {} }, r3: { live: { text: {} } }, end: {} });

test('what is written or drawn after the reader\'s place does not reach it', () => {
  const d = dom(), at = d.p2;
  assert.equal(m.reaches(at, { type: 'characterData', target: d.text, previousSibling: null }), false, 'a token of the reply below');
  assert.equal(m.reaches(at, { type: 'childList', target: d.live, previousSibling: d.text }), false, 'a block added to the reply below');
  assert.equal(m.reaches(at, { type: 'attributes', target: d.r3, previousSibling: null }), false, 'a class on a later row');
  assert.equal(m.reaches(at, { type: 'childList', target: d.content, previousSibling: d.r3 }), false, 'a row added at the end');
  assert.equal(m.reaches(at, { type: 'childList', target: d.content, previousSibling: d.r2 }), false, 'a row added right after the reader\'s own row');
  assert.equal(m.reaches(at, { type: 'characterData', target: d.p3, previousSibling: null }), false, 'a later paragraph of the same answer');
  assert.equal(m.reaches(at, { type: 'childList', target: d.r2, previousSibling: d.p2 }), false, 'a block added right after the reader\'s paragraph');
});

test('what changes at or before the reader\'s place reaches it', () => {
  const d = dom(), at = d.p2;
  assert.equal(m.reaches(at, { type: 'attributes', target: d.fold, previousSibling: null }), true, 'a fold above closes');
  assert.equal(m.reaches(at, { type: 'childList', target: d.r1, previousSibling: d.fold }), true, 'something drawn in a row above');
  assert.equal(m.reaches(at, { type: 'childList', target: d.content, previousSibling: null }), true, 'earlier messages put in at the top');
  assert.equal(m.reaches(at, { type: 'childList', target: d.content, previousSibling: d.r1 }), true, 'a row added between the row above and the reader\'s');
  assert.equal(m.reaches(at, { type: 'childList', target: d.r2, previousSibling: d.p1 }), true, 'a block added before the reader\'s paragraph');
  assert.equal(m.reaches(at, { type: 'characterData', target: d.p1, previousSibling: null }), true, 'an earlier paragraph of the same answer');
  assert.equal(m.reaches(at, { type: 'attributes', target: d.content, previousSibling: null }), true, 'the page itself (its reserved height)');
  assert.equal(m.reaches(at, { type: 'attributes', target: d.r2, previousSibling: null }), true, 'the reader\'s own row');
  assert.equal(m.reaches(at, { type: 'characterData', target: d.word, previousSibling: null }), true, 'the paragraph being read');
  assert.equal(m.reaches(at, { type: 'childList', target: d.p2, previousSibling: d.word }), true, 'inside the paragraph being read');
});
