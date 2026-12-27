// components/notes/changes.ts: what "Compare" and the versions of a note show. Both sides can be read: lines as a whole, the
// first version's before the second's, and marks inside a line only where little of it changed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const js = (source) => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { changes, diffStat } = await import(`data:text/javascript;base64,${Buffer.from(js(read('../src/lib/textDiff.ts') + read('../src/components/notes/changes.ts').replace(/^import .*$/m, ''))).toString('base64')}`);

/** As marked text: [-taken out-], {+added+}. */
const shown = (a, b) => changes(a, b).map((r) => (r.op < 0 ? `[-${r.text}-]` : r.op ? `{+${r.text}+}` : r.text)).join('');
/** Nothing is lost on either side, whatever is marked. */
const both = (a, b) => {
  const runs = changes(a, b), ended = (s) => (s && !s.endsWith('\n') ? s + '\n' : s);
  assert.equal(runs.filter((r) => r.op <= 0).map((r) => r.text).join(''), ended(a));
  assert.equal(runs.filter((r) => r.op >= 0).map((r) => r.text).join(''), ended(b));
};

test('lines of their own stay whole: first the one side, then the other', () => {
  for (const [a, b, want] of [
    ['March\n- [ ] Call Bauer\nApril', 'March\n| Rake | Call 35 Bauer |\nApril', 'March\n[-- [ ] Call Bauer\n-]{+| Rake | Call 35 Bauer |\n+}April\n'],
    ['- [ ] big hooks are in the left drawer', '- [ ] big hooks cost four dollars each', '[-- [ ] big hooks are in the left drawer\n-]{+- [ ] big hooks cost four dollars each\n+}'],
    ['Beans in row three\n', 'Beans in row two, and peas\n', '[-Beans in row three\n-]{+Beans in row two, and peas\n+}'],
    // An empty line, or one of signs, that both happen to have is no reason to go back and forth.
    ['Top\nBuy string\n\nOil the lock\nEnd', 'Top\nPaint the fence\n\nSharpen the axe\nEnd', 'Top\n[-Buy string\n\nOil the lock\n-]{+Paint the fence\n\nSharpen the axe\n+}End\n'],
  ]) {
    assert.equal(shown(a, b), want);
    both(a, b);
  }
});

test('in a line that stayed mostly the same the words are marked that changed', () => {
  for (const [a, b, want] of [
    ['Water the beans on Sunday morning', 'Water the beans on Monday morning', 'Water the beans on [-Sunday-]{+Monday+} morning\n'],
    ['- [ ] Oil the lock', '- [x] Oil the lock', '- [[- -]{+x+}] Oil the lock\n'],
    ['Seeds for the garden cost 18.50 this year', 'Seeds for the garden cost 19.75 this year', 'Seeds for the garden cost [-18.50-]{+19.75+} this year\n'],
    ['The big old rake stands behind the green shed', 'The two new rakes stand behind the green shed', '[-The big old rake stands behind the green shed\n-]{+The two new rakes stand behind the green shed\n+}'],
    // Longer in one place, however much it is.
    ['Beans', 'Beans in row three, behind the shed\n', 'Beans{+ in row three, behind the shed+}\n'],
    ['One. Two.', 'One. Two. Three, with much more to say than there was before.', 'One. Two.{+ Three, with much more to say than there was before.+}\n'],
  ]) {
    assert.equal(shown(a, b), want);
    both(a, b);
  }
});

test('a changed line is found again although others came or went before it', () => {
  const a = 'Rake, hoe and the long spade\nString\nWater the beans on Sunday morning\n', b = 'Gloves\nTwo buckets\nRake, hoe and the long shovel\nWater the beans on Monday morning\nSalt\n';
  assert.equal(shown(a, b), '{+Gloves\nTwo buckets\n+}Rake, hoe and the long [-spade-]{+shovel+}\n[-String\n-]Water the beans on [-Sunday-]{+Monday+} morning\n{+Salt\n+}');
  both(a, b);
  assert.deepEqual(diffStat(changes(a, b)), { added: 5, removed: 3 });
});

test('the same text, an empty one, and one with or without a line break at its end', () => {
  assert.equal(shown('One\nTwo', 'One\nTwo\n'), 'One\nTwo\n');
  assert.equal(shown('', 'One\nTwo'), '{+One\nTwo\n+}');
  assert.equal(shown('One', ''), '[-One\n-]');
  assert.deepEqual(changes('', ''), []);
});

test('two long versions with nothing in common are ready at once', () => {
  const many = (word) => Array.from({ length: 900 }, (_, i) => `${word} ${i} ${word}${i * 7} and ${word}${i * 3}`).join('\n');
  const a = many('oak'), b = many('fir'), t = performance.now();
  both(a, b);
  assert.ok(performance.now() - t < 1500);
});
