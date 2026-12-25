// Names in a message that stand for something (src/lib/named.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/named.ts', import.meta.url), 'utf8');
const lib = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(lib);
const names = { 'Shopping list': 'note nt_0123456789ab', Shopping: 'chat ses_1', 'src/schedule.js': 'file /garden/src/schedule.js', remi: '' };
const said = (text) => lib.piecesOf(text, names).filter((p) => p.name !== undefined).map((p) => p.name);

test('a name counts whole, after an @ that begins a word, the longer one first', () => {
  assert.deepEqual(said('@Shopping list and (@src/schedule.js), @remi'), ['Shopping list', 'src/schedule.js', 'remi']);
  assert.deepEqual(said('@Shopping, then @Shopping lists'), ['Shopping', 'Shopping']);
  assert.deepEqual(said('me@remi.example, @remir, Shopping list'), []);
  assert.deepEqual(said('@Shopping list.\n@Shopping list'), ['Shopping list', 'Shopping list']);
});

test('the pieces are the text', () => {
  for (const text of ['', 'no names', '@remi', 'a @remi b @@remi c', '@Shopping list\n\n@Shopping list ', '@ @'])
    assert.equal(lib.piecesOf(text, names).map((p) => p.text).join(''), text);
  assert.deepEqual(lib.piecesOf('@remi', {}), [{ text: '@remi' }]);
});

test('what goes with the words is read back, each name once, a bot has nothing to say', () => {
  const text = 'From @Shopping list to @src/schedule.js, then @Shopping list again, @remi';
  const part = lib.namesPart(text, names);
  assert.equal(part.text, '[Attached by name]\n@Shopping list: note nt_0123456789ab\n@src/schedule.js: file /garden/src/schedule.js');
  assert.deepEqual(lib.namesOf([{ type: 'text', text }, part]), { 'Shopping list': 'note nt_0123456789ab', 'src/schedule.js': 'file /garden/src/schedule.js' });
  assert.equal(lib.namesPart('@remi alone', names), undefined);
});

test('a title with a colon, a long one, one over two lines', () => {
  const odd = { 'Trip: day 1': 'note nt_1' };
  assert.deepEqual(lib.namesOf([lib.namesPart('see @Trip: day 1', odd)]), odd);
  assert.equal(lib.brief('Two\n  lines '), 'Two lines');
  const long = lib.brief('Everything that has to be done in the garden before spring');
  assert.ok(long.length <= 40 && long.endsWith('…'), long);
  assert.deepEqual(said(`@${'x'.repeat(50000)}`), []);
});
test('a visual that is asked about is a name like the others: old and new kinds are read back', () => {
  const names = { 'Water used this week': 'whiteboard wb_0123456789ab', 'Where it went': 'drawing in your answer above' };
  const part = lib.namesPart('@Water used this week on Thursday, and @Where it went ?', names);
  assert.equal(part.text, '[Attached by name]\n@Water used this week: whiteboard wb_0123456789ab\n@Where it went: drawing in your answer above');
  assert.deepEqual(lib.namesOf([part]), names);
});
