// An answer longer than one reply (engine.rs `go_on`) reads as one: no line about it between the pieces, every
// piece kept once the turn folds, and one line where it finally had to stop.
import assert from 'node:assert/strict';
import test from 'node:test';
import { transcript } from './fixtures/transcript.mjs';

const { deriveItems, ItemCache } = transcript;
const user = (seq, text = 'Go.', author) => ({ kind: 'user', seq, ts: seq * 1000, content: [{ type: 'text', text }], ...(author ? { author } : {}) });
const say = (seq, text, stop = 'stop') => ({ kind: 'assistant', seq, ts: seq * 1000, stop, content: text ? [{ type: 'text', text }] : [{ type: 'thinking', text: 'Hm.' }] });
const go = seq => user(seq, '[Continue] Your reply was cut off at the output limit. Continue exactly where it stopped.', 'harness');
const kinds = (entries, fold) => deriveItems(entries, new ItemCache(), false, { fold }).map(it => it.k).filter(k => k !== 'turn');

test('the pieces of a long answer stand together, without a word about the cuts', () => {
  const entries = [user(1), say(2, 'Part one, ', 'length'), go(3), say(4, 'part two, ', 'length'), go(5), say(6, 'the end.')];
  for (const fold of [false, true]) assert.deepEqual(kinds(entries, fold), ['user', 'text', 'text', 'text'], `fold ${fold}`);
  assert.deepEqual(transcript.answerParts(entries).map(p => p.seq), [2, 4, 6]);
});

test('thinking that ran out goes on without a line either', () => {
  const items = kinds([user(1), say(2, null, 'length'), go(3), say(4, 'The answer.')], false);
  assert.ok(!items.includes('harness') && !items.includes('stop'), items.join());
});

test('one that had to stop says so once, and a server that says nothing still gets its line', () => {
  const cut = [user(1), say(2, 'Part one, ', 'length')];
  const notice = { kind: 'notice', seq: 3, ts: 3000, level: 'warning', text: 'The answer stops here unfinished: the model kept reaching its longest reply.' };
  assert.deepEqual(kinds([...cut, notice], false), ['user', 'text', 'notice']);
  assert.deepEqual(kinds(cut, false), ['user', 'text', 'stop']);
});

test('cut off inside a code block, it goes on as code', () => {
  const texts = entries => deriveItems(entries, new ItemCache(), false, {}).filter(it => it.k === 'text').map(it => it.text);
  const page = say(2, 'The page:\n\n```html\n<ul>\n<li>One</li>', 'length');
  assert.deepEqual(texts([user(1), page, go(3), say(4, '\n<li>Two</li>\n```\n\nOpen it.')]).slice(1), ['```html\n\n<li>Two</li>\n```\n\nOpen it.']);
  // Still inside it after the second cut, out of it after the third.
  assert.deepEqual(texts([user(1), page, go(3), say(4, '<li>Two</li>', 'length'), go(5), say(6, '</ul>\n```\nDone,', 'length'), go(7), say(8, ' and checked.')]).slice(1),
    ['```html\n<li>Two</li>', '```html\n</ul>\n```\nDone,', ' and checked.']);
  // The model opened the block again itself, or only had to close it.
  assert.equal(texts([user(1), page, go(3), say(4, '```html\n<li>Two</li>\n```')])[1], '```html\n<li>Two</li>\n```');
  assert.equal(texts([user(1), page, go(3), say(4, '```\nOpen it.')])[1], 'Open it.');
  // A block that was closed, inline marks, a shorter mark inside a longer one, and a new question open nothing.
  for (const text of ['```js\na()\n```\nThen ', 'Write ```a``` or ', '````md\n```js\na()\n```\n````\nThen ']) assert.equal(texts([user(1), say(2, text, 'length'), go(3), say(4, 'go on.')])[1], 'go on.');
  assert.equal(texts([user(1), page, user(3), say(4, 'Yes.')])[1], 'Yes.');
});

test('copied, the pieces are one text', () => {
  const entries = [user(1), say(2, 'One long sen', 'length'), go(3), say(4, 'tence, and ', 'length'), go(5), say(6, 'its end.\n')];
  assert.equal(transcript.turnText(entries, 1, 6), 'One long sentence, and its end.');
  assert.equal(transcript.turnText([user(1), say(2, 'Part one. ', 'length'), say(3, 'Another reply.')], 1, 3), 'Part one.\n\nAnother reply.');
});
