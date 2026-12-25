// When something happened, in the one way every place writes it (lib/when.ts): no browser, no server.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { when as lib } from './fixtures/transcript.mjs';

const { when, whenIn, ago, ahead } = lib;
const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const NOW = at(2026, 12, 23, 14, 30); // a Wednesday
const says = (t, minute) => when(t, minute, NOW);
// (As the device's language writes it: the parts are the point.)
const time = (t) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const part = (t, parts) => new Date(t).toLocaleDateString(undefined, parts);

test('the time today, then the day, then the date, with the year when it is another one', () => {
  const early = at(2026, 12, 23, 0, 5), late = at(2026, 12, 22, 23, 59);
  assert.equal(says(early), time(early));
  assert.equal(says(late), 'Yesterday', 'a minute before midnight is yesterday');
  assert.equal(says(at(2026, 12, 21, 9)), part(at(2026, 12, 21), { weekday: 'short' }));
  assert.equal(says(at(2026, 12, 17, 9)), part(at(2026, 12, 17), { weekday: 'short' }), 'six days back a weekday says it');
  assert.equal(says(at(2026, 12, 16, 23)), part(at(2026, 12, 16), { month: 'short', day: 'numeric' }), 'seven days back it would be today\'s');
  assert.equal(says(at(2025, 12, 24)), part(at(2025, 12, 24), { month: 'short', day: 'numeric', year: 'numeric' }));
  assert.doesNotMatch(says(at(2026, 1, 5)), /20\d\d/);
});

test('with the time behind the day where the minute matters, and small inside a sentence', () => {
  const t = at(2026, 12, 22, 21, 24), mon = at(2026, 12, 21, 21, 24), old = at(2026, 12, 9, 21, 24);
  assert.equal(says(t, true), `Yesterday, ${time(t)}`);
  assert.equal(says(mon, true), `${part(mon, { weekday: 'short' })} ${time(mon)}`);
  assert.equal(says(old, true), `${part(old, { month: 'short', day: 'numeric' })}, ${time(old)}`);
  assert.equal(says(at(2026, 12, 23, 9), true), time(at(2026, 12, 23, 9)), 'today needs no day');
  assert.equal(whenIn(t, true, NOW), `yesterday, ${time(t)}`);
  assert.equal(when(NaN, false, NOW), '');
});

test('what is still to come needs no day while it is less than 20 hours ahead, whatever the hour', () => {
  for (const now of [at(2026, 12, 23, 8), at(2026, 12, 23, 20), at(2026, 12, 23, 23, 59)]) {
    const ahead = (h) => now + h * 3_600_000, told = (h) => whenIn(ahead(h), true, now), it = new Date(now).getHours();
    for (const h of [0.1, 5, 13, 19.9]) assert.equal(told(h), time(ahead(h)), `${h} hours after ${it}`);
    for (const h of [20.1, 30, 100]) assert.equal(told(h), `${part(ahead(h), { weekday: 'short' })} ${time(ahead(h))}`, `${h} hours after ${it}`);
    assert.equal(told(240), `${part(ahead(240), { month: 'short', day: 'numeric', year: 'numeric' })}, ${time(ahead(240))}`);
  }
});

test('in a list what comes next in weeks says its day alone, and the year only where it could be another one', () => {
  const next = (t) => ahead(t, NOW), day = (t) => part(t, { month: 'short', day: 'numeric' });
  const jan = at(2027, 1, 15, 9), fri = at(2026, 12, 25, 9);
  assert.equal(next(jan), day(jan));
  assert.equal(next(at(2026, 12, 30, 9)), day(at(2026, 12, 30)), 'a week on its weekday would be today\'s');
  assert.equal(next(fri), `${part(fri, { weekday: 'short' })} ${time(fri)}`, 'this week the hour matters');
  assert.equal(next(at(2026, 12, 24, 7)), time(at(2026, 12, 24, 7)));
  const far = at(2027, 12, 20);
  assert.equal(next(far), part(far, { month: 'short', day: 'numeric', year: 'numeric' }));
});

test('no hour begins with a zero where the language has mornings and evenings', () => {
  for (let h = 1; h < 13; h++) assert.doesNotMatch(new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(at(2026, 12, 23, h, 5)), /^0/);
});

test('what failed says how long ago', () => {
  const MIN = 60_000, back = (ms) => ago(NOW - ms, NOW);
  assert.deepEqual([5_000, 2 * MIN, 59 * MIN, 3 * 60 * MIN, 50 * 60 * MIN].map(back), ['just now', '2m ago', '59m ago', '3h ago', '2d ago']);
  assert.equal(back(8 * 1440 * MIN), says(NOW - 8 * 1440 * MIN), 'after a week its date');
  assert.equal(ago(NOW + 5_000, NOW), 'just now', 'a clock that runs behind');
});

test('no other file makes a date or a time of its own', () => {
  // (A page of dates, a note\'s text, the day a version came out and a limit\'s reset have words of their own.)
  const own = ['lib/when.ts', 'lib/chatList.ts', 'lib/schedule.ts', 'lib/usageView.ts', 'lib/updateView.ts', 'lib/claude-limit.ts'];
  const src = new URL('../src/', import.meta.url);
  const files = readdirSync(src, { recursive: true }).filter((f) => /\.tsx?$/.test(f) && !f.startsWith('proto/') && !own.includes(f));
  const found = files.flatMap((f) => [...readFileSync(new URL(f, src), 'utf8').matchAll(/^.*toLocale(?:Date|Time)?String\([^)]*(?:hour|month|weekday|dateStyle|timeStyle).*$/gm)].map(([l]) => `${f}: ${l.trim()}`));
  assert.deepEqual(found, []);
});
