// What a read brought (src/lib/readText.ts): the file's own lines and their numbers, told apart from what is said to the
// agent around them. The results here are written as crates/core/src/tools/files.rs and Claude Code write them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/lib/readText.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const m = {};
runInNewContext(js, { exports: m });
const parts = (...a) => { const p = m.readParts(...a); return p && JSON.parse(JSON.stringify(p)); };

test('a whole file: its lines as they are, a line that looks like a number too', () => {
  assert.deepEqual(parts('[src/schedule.js#7352] 4 lines\n1:/** When a bed is due. */\n2:\n3:  12: "noon",\n4:[a#1] 2 lines\n'), [
    { path: 'src/schedule.js', text: '/** When a bed is due. */\n\n  12: "noon",\n[a#1] 2 lines', first: 1, lines: 4, of: 4 },
  ]);
  assert.deepEqual(parts('[empty.txt#0000] (empty file)'), [{ path: 'empty.txt', text: '', first: 1, lines: 0, of: 0 }]);
});

test('some of its lines keep their numbers and are told as a part', () => {
  const [p] = parts('[a/b.rs#7af2] lines 41-43 of 120\n41:fn a() {\n42:    b()\n43:}\n[… 77 more lines. Continue with offset=44]');
  assert.deepEqual(p, { path: 'a/b.rs', text: 'fn a() {\n    b()\n}', first: 41, lines: 3, of: 120, part: true });
  assert.equal(m.partWords(p.first, p.lines, p.of), 'lines 41–43 of 120');
  assert.equal(m.partWords(7, 1, 9), 'line 7 of 9');
  assert.equal(m.partWords(1, 9, 9), '');
  assert.equal(m.partWords(1, 0, 0), '');
  assert.equal(m.partWords(12, 4), 'lines 12–15');
});

test('several files, and what stands between them, in their order', () => {
  assert.deepEqual(parts('[a.md#11aa] 2 lines\n1:# A\n2:\n\n\nNo such file: b.md\n\n[c.md#22bb] 1 lines\n1:C\n\n\nd.md: not read here (the result would be too long); read it in another call.'), [
    { path: 'a.md', text: '# A\n', first: 1, lines: 2, of: 2 },
    'No such file: b.md',
    { path: 'c.md', text: 'C', first: 1, lines: 1, of: 1 },
    'd.md: not read here (the result would be too long); read it in another call.',
  ]);
  assert.equal(parts('No such file: a.md\n\n[b.md#22bb] 1 lines\n1:B')[0], 'No such file: a.md');
});

test('a line that was cut, and signs that were taken out, are said in words', () => {
  const long = 'x'.repeat(2000);
  const [p] = parts(`[min.js#9c01] 1 lines\n1:${long}… [read offset=1, column=2001]`);
  assert.deepEqual([p.text, p.part, p.note], [long + '…', true, 'Long lines are cut.']);
  assert.equal(parts('[a.txt#9c01] 1 lines\n1:see … [+3 chars]')[0].text, 'see … [+3 chars]', 'a short line that ends like one is the file’s own');
  assert.equal(parts('[a.txt#9c01] 1 lines\n1:ab\n\n[Tessera removed 2 hidden characters from this output.]')[0].note, 'Tessera removed 2 hidden characters from this output.');
});

test('Claude Code’s way: only numbers, the name from the call', () => {
  const args = { path: '/work/src/a.py' };
  assert.deepEqual(parts('     1\timport os\n     2\t\n     3\tprint(1)\n\n<system-reminder>\nSomething for the model.\n</system-reminder>', args), [
    { path: '/work/src/a.py', text: 'import os\n\nprint(1)', first: 1, lines: 3 },
  ]);
  assert.deepEqual(parts('    44→a\n    45→b', args), [{ path: '/work/src/a.py', text: 'a\nb', first: 44, lines: 2, part: true }]);
  assert.equal(parts('1\ta', { ...args, limit: 1 })[0].part, true, 'as many lines as were asked for');
  assert.equal(parts(Array.from({ length: 2000 }, (_, i) => `${i + 1}\tx`).join('\n'), args)[0].part, true, 'as many lines as it ever sends');
});

test('what is no file is left as it came', () => {
  for (const text of ['', 'src/\n  a.js\n  b.js', 'Line 3 from column 2001:\nxyz', '[a.md#11aa] has only 3 lines; offset 9 is past the end.', '1:30 pm', '2 files\n1\tone']) assert.equal(parts(text, { path: 'a' }), null, text);
  assert.equal(parts('1\ta'), null, 'numbers without a name');
});
