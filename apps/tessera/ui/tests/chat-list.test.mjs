// How lists of chats are ordered, headed (lib/chatList.ts), rearranged (lib/pins.ts) and searched by name (lib/search.ts): no browser, no server.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
// What these files import is only used in the browser.
const load = async (file) => {
  const source = readFileSync(new URL(`../src/lib/${file}.ts`, import.meta.url), 'utf8').replace(/^import .*$/gm, '');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
};
const { apart, dayGroup, listOrder, nameLines } = await load('chatList');
const { moved } = await load('pins');
const { nameRank } = await load('search');
const day = (y, m, d, h = 0) => new Date(y, m - 1, d, h).getTime();

test('pinned chats keep the order they were put in, the others go by when somebody last wrote', () => {
  const chat = (id, updated_at, pinned = false, pin_order, created_at = 1) => ({ id, updated_at, pinned, pin_order, created_at });
  const list = [chat('old', 10), chat('new', 90), chat('second', 99, true, 2), chat('first', 1, true, 1), chat('before-orders', 50, true, undefined, 0)];
  assert.deepEqual(list.sort(listOrder).map((c) => c.id), ['before-orders', 'first', 'second', 'new', 'old']);
});

test('today, yesterday, this week from Monday, then months, with the year when it is another one', () => {
  const today = day(2026, 12, 23); // a Wednesday
  const label = (t) => dayGroup(t, today).label;
  assert.equal(label(day(2026, 12, 23, 1)), 'Today');
  assert.equal(label(day(2026, 12, 22, 23)), 'Yesterday');
  assert.equal(label(day(2026, 12, 21, 8)), 'This week');
  assert.equal(label(day(2026, 12, 20, 23)), new Date(2026, 11, 1).toLocaleDateString(undefined, { month: 'long' }), 'Sunday was last week');
  assert.match(label(day(2025, 12, 24)), /2025/);
  // `from` says how long a heading holds: the chat list only asks again below it.
  for (const t of [day(2026, 12, 23, 9), day(2026, 12, 22, 9), day(2026, 12, 21, 9), day(2026, 11, 9), day(2025, 1, 31)]) {
    const { label: name, from } = dayGroup(t, today);
    assert.equal(label(from), name);
    assert.notEqual(label(from - 1), name);
  }
  // On a Monday there is no "This week" yet, on a Tuesday yesterday was Monday.
  assert.equal(dayGroup(day(2026, 12, 20, 9), day(2026, 12, 21)).label, 'Yesterday');
  assert.doesNotMatch(dayGroup(day(2026, 12, 19, 9), day(2026, 12, 21)).label, /week/);
});

test('a pinned chat is dropped before or after another one', () => {
  assert.deepEqual(moved(['a', 'b', 'c'], 'c', 'a', false), ['c', 'a', 'b']);
  assert.deepEqual(moved(['a', 'b', 'c'], 'a', 'c', true), ['b', 'c', 'a']);
  assert.deepEqual(moved(['a', 'b', 'c'], 'a', 'gone', true), ['a', 'b', 'c']);
});

test('a name takes a second line where one is too short for it, and never a third', () => {
  let measured = 0;
  globalThis.document = { createElement: () => ({ getContext: () => ({ measureText: (s) => (measured++, { width: s.length * 10 }) }) }) };
  const lines = nameLines('16px sans-serif', 200);
  delete globalThis.document;
  assert.deepEqual(['Garden', 'x'.repeat(19), 'x'.repeat(20), 'x'.repeat(400)].map(lines), [1, 1, 2, 2], 'a bold name is a hair wider than measured');
  assert.equal((lines('Garden'), measured), 4, 'each name is measured once');
});

test('names that begin alike keep what tells them apart, whole words of it', () => {
  const parts = apart(['Photos from Lisbon, sorted by day', 'Photos from Lisbon, sorted by place', 'Photos of the fence', 'Garden', 'Garden 2', 'Backups to the box failed', 'Backups to the box failed again']);
  assert.deepEqual(parts.get('Photos from Lisbon, sorted by day'), ['Photos from Lisbon, sorted by ', 'day']);
  assert.deepEqual(parts.get('Photos from Lisbon, sorted by place'), ['Photos from Lisbon, sorted by ', 'place']);
  assert.deepEqual(parts.get('Backups to the box failed again'), ['Backups to the box failed ', 'again']);
  // Short ones show all of themselves, and the same name twice has nothing to tell.
  assert.deepEqual([...parts.keys()].filter((n) => /Garden|fence/.test(n)), []);
  assert.equal(apart(['Water the beds every morning', 'Water the beds every morning']).size, 0);
});

test('a name ranks by where the words are; letters scattered through it are no match', () => {
  assert.equal(nameRank('Settings', 'settings'), 3);
  assert.equal(nameRank('Compare drip hose and sprinkler', 'drip hose'), 2);
  assert.equal(nameRank('Compare drip hose and sprinkler', 'hose drip'), 2);
  assert.equal(nameRank('Raindrip', 'drip'), 1);
  assert.equal(nameRank('Seating for the wedding evening', 'settings'), 0);
  assert.equal(nameRank('Rezept Kürbissuppe', 'kurbis'), 2, 'accents may be left out');
  assert.equal(nameRank('Rezept Kürbissuppe', 'KÜRBIS'), 2);
  for (const [name, typed] of [['Kürbissuppe', 'kuerbis'], ['Kuerbissuppe', 'Kürbis'], ['Straße kehren', 'strasse'], ['Strasse kehren', 'Straße'], ['Ölwechsel', 'oel']]) {
    assert.equal(nameRank(name, typed), 3, `${typed}: ${name}`);
  }
  assert.equal(nameRank('Further reading', 'fuer'), 0);
});
