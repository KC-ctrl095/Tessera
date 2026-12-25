// lib/usageView.ts: the time side of Settings → Usage, in two time zones (run with TZ of a zone behind UTC too).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/usageView.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const v = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const d = v.dayNo;
const key = (span) => span.map((x) => v.keyOf(x));
const today = d('2026-12-22'); // a Tuesday
const plain = (s) => s.replace(/[\u2009\u202f\u00a0]/g, ' ');

test('days are numbers and come back as themselves', () => {
  for (const k of ['1970-01-01', '2024-02-29', '2026-11-01', '2026-12-31', '2027-01-01']) assert.equal(v.keyOf(d(k)), k);
  assert.equal(d('2026-11-02') - d('2026-11-01'), 1); // some places have a day of 25 hours here
  assert.equal(v.dayOf(new Date(2026, 10, 1, 23, 59).getTime()), d('2026-11-01'));
  assert.equal(v.dayOf(new Date(2026, 10, 1).getTime()), d('2026-11-01'));
  assert.equal(v.instantOf(d('2026-11-01')), new Date(2026, 10, 1).getTime());
  assert.equal(v.instantOf(d('2026-11-01') + 15 * v.HOUR), new Date(2026, 10, 1, 15).getTime());
  assert.equal(v.instantOf(d('2026-11-01') + 23 * v.HOUR), new Date(2026, 10, 1, 23).getTime());
});

test('weeks begin on Monday, months and years on their first day', () => {
  assert.equal(v.keyOf(v.startOf(today, 'week')), '2026-12-21');
  assert.equal(v.keyOf(v.startOf(d('2026-12-27'), 'week')), '2026-12-21');
  assert.equal(v.keyOf(v.startOf(d('2026-12-28'), 'week')), '2026-12-28');
  assert.equal(v.keyOf(v.startOf(today, 'month')), '2026-12-01');
  assert.equal(v.keyOf(v.plus(d('2026-12-01'), 'month')), '2027-01-01');
  assert.equal(v.keyOf(v.plus(d('2026-12-01'), 'month', -12)), '2025-12-01');
  assert.equal(v.keyOf(v.plus(d('2026-01-01'), 'year')), '2027-01-01');
  assert.equal(v.startOf(today + 14.7 / 24, 'hour'), today + 14 / 24);
});

test('the ranges end today, whatever the history', () => {
  const first = d('2026-10-05');
  const span = (r) => key(v.rangeSpan(r, first, today));
  assert.deepEqual(span('1d'), ['2026-12-22', '2026-12-23']);
  assert.deepEqual(span('1w'), ['2026-12-16', '2026-12-23']);
  assert.deepEqual(span('1m'), ['2026-11-23', '2026-12-23']);
  assert.deepEqual(span('3m'), ['2026-09-23', '2026-12-23']);
  assert.deepEqual(span('1y'), ['2025-12-23', '2026-12-23']);
  assert.deepEqual(span('all'), ['2026-10-05', '2026-12-23']);
  // A history of two days still shows a week.
  assert.deepEqual(key(v.rangeSpan('all', today - 1, today)), ['2026-12-16', '2026-12-23']);
});

test('a column is a day, a week, a month or a year, never too narrow', () => {
  // A folded phone, an unfolded one, a computer.
  assert.deepEqual([1, 7, 30, 91, 365, 1100, 4000].map((n) => v.unitFor(n, 250)), ['hour', 'day', 'day', 'week', 'month', 'month', 'year']);
  assert.deepEqual([1, 7, 30, 91, 365, 1100, 4000].map((n) => v.unitFor(n, 600)), ['hour', 'day', 'day', 'day', 'week', 'month', 'year']);
  assert.deepEqual([91, 365, 1100].map((n) => v.unitFor(n, 760)), ['day', 'week', 'month']);
  assert.equal(v.unitFor(1, 600, false), 'day'); // an older server can't tell hours
});

test('the columns in view, and the one a period begins in the middle of', () => {
  const span = v.rangeSpan('3m', d('2026-01-07'), today);
  const view = v.viewOf(span, 'week', d('2026-01-07'));
  assert.deepEqual(key(view), ['2026-09-23', '2026-12-28']); // the running week gets its full width
  const cols = v.columnsOf(view, 'week', span[0]);
  assert.deepEqual(key(cols[0]), ['2026-09-23', '2026-09-28']);
  assert.deepEqual(key(cols[1]), ['2026-09-28', '2026-10-05']);
  assert.deepEqual(key(cols.at(-1)), ['2026-12-21', '2026-12-28']);
  assert.equal(cols.length, 14);
  // Everything: the first use's month whole, nothing is before it.
  const all = v.rangeSpan('all', d('2025-03-20'), today);
  assert.deepEqual(key(v.viewOf(all, 'month', d('2025-03-20'))), ['2025-03-01', '2027-01-01']);
  assert.equal(v.columnsOf(v.viewOf(all, 'month', d('2025-03-20')), 'month', all[0] === d('2025-03-20') ? undefined : all[0]).length, 22);
  assert.equal(v.columnsOf([today, today + 1], 'hour').length, 24);
});

test('a sliver a period begins with goes with the column after it', () => {
  // 1Y seen on the second to last day of a month: it begins on the last day of a November.
  const now = d('2026-11-29'), span = v.rangeSpan('1y', d('2024-01-01'), now), view = v.viewOf(span, 'month', d('2024-01-01'));
  assert.deepEqual(key(span), ['2025-11-30', '2026-11-30']);
  assert.deepEqual(key(v.columnsOf(view, 'month', span[0])[0]), ['2025-11-30', '2025-12-01']);
  const cols = v.columnsOf(view, 'month', span[0], 8);
  assert.deepEqual(key(cols[0]), ['2025-11-30', '2026-01-01']); // still only the days asked for
  assert.deepEqual(key(cols[1]), ['2026-01-01', '2026-02-01']);
  assert.equal(cols.length, v.columnsOf(view, 'month', span[0]).length - 1);
  // A part wide enough stays a column of its own.
  assert.equal(v.columnsOf(view, 'month', span[0], 1).length, v.columnsOf(view, 'month', span[0]).length);
});

test('no column is under five pixels, whatever the history, the screen and the day', () => {
  // As the chart does it: the unit and the sliver by the width less AXIS (40), drawn beside a scale up to 53 wide.
  const narrowest = (range, first, now, wrap) => {
    const win = v.rangeSpan(range, first, now), unit = v.unitFor(win[1] - win[0], wrap - 40), view = v.viewOf(win, unit, first), len = view[1] - view[0];
    const cols = v.columnsOf(view, unit, win[0] <= first ? undefined : win[0], (6 * len) / (wrap - 40));
    return [Math.min(...cols.map((c) => c[1] - c[0])) * ((wrap - 53) / len), unit, cols.length];
  };
  // The narrowest the chart gets, a folded phone, a phone, an unfolded one, a computer, a tablet.
  const widths = [200, 280, 345, 419, 684, 900];
  for (const wrap of widths) {
    for (let n = 1; n <= 4000; n += n < 800 ? 1 : 7) {
      const [px, unit] = narrowest('all', today - n + 1, today, wrap);
      assert.ok(px >= 5, `All after ${n} days at ${wrap}: ${unit} columns of ${px.toFixed(2)} px`);
    }
    for (let k = 0; k < 400; k++)
      for (const range of ['1w', '1m', '3m', '1y']) {
        const [px, unit] = narrowest(range, d('2020-01-01'), today - k, wrap);
        assert.ok(px >= 5, `${range} on ${v.keyOf(today - k)} at ${wrap}: ${unit} columns of ${px.toFixed(2)} px`);
      }
  }
});

test('after pinching or dragging, whole columns and never past the ends', () => {
  const first = d('2026-01-07');
  assert.deepEqual(key(v.settled([d('2026-06-03') + 0.4, d('2026-09-10') + 0.7], 'week', first, today)), ['2026-06-01', '2026-09-14']);
  assert.deepEqual(key(v.settled([d('2025-12-20'), d('2026-05-20')], 'month', first, today)), ['2026-01-07', '2026-06-01']);
  assert.deepEqual(key(v.settled([d('2026-11-20'), today + 9], 'day', first, today)), ['2026-11-20', '2026-12-23']);
  // What reaches now, or begins with the first use, keeps doing so: rounding would cut those days off.
  assert.deepEqual(key(v.settled([d('2026-07-01'), today + 1], 'week', first, today)), ['2026-06-29', '2026-12-23']);
  assert.deepEqual(key(v.settled([d('2026-01-10'), d('2026-05-20')], 'week', d('2026-01-10'), today)), ['2026-01-10', '2026-05-18']);
});

test('one period back or forward, as far as there is one', () => {
  const first = d('2024-05-17');
  const next = (span, by, from = first) => key(v.nextTo(span.map((x) => (typeof x === 'string' ? d(x) : x)), by, from, today));
  assert.deepEqual(next(['2026-11-01', '2026-12-01'], -1), ['2026-10-01', '2026-11-01']);
  assert.deepEqual(next(['2026-10-01', '2026-11-01'], 1), ['2026-11-01', '2026-12-01']);
  assert.deepEqual(next(['2026-11-01', '2026-12-01'], 1), ['2026-12-01', '2026-12-23']); // still going on
  assert.deepEqual(next(['2026-12-01', '2026-12-23'], -1), ['2026-11-01', '2026-12-01']);
  assert.deepEqual(next(['2025-01-01', '2026-01-01'], -1), ['2024-01-01', '2025-01-01']);
  assert.deepEqual(next(['2026-11-23', '2026-12-23'], -1), ['2026-10-24', '2026-11-23']);
  assert.deepEqual(next(['2026-12-10', '2026-12-17'], 1), ['2026-12-16', '2026-12-23']); // as much as before, up to today
  assert.deepEqual(next(['2024-06-01', '2024-06-20'], -1), ['2024-05-17', '2024-06-05']); // … and from the first use
  assert.deepEqual(next(['2026-12-22', '2026-12-23'], -1), ['2026-12-21', '2026-12-22']);
  assert.deepEqual(next(['2025-12-23', '2026-12-23'], -1, d('2026-10-05')), ['2025-12-23', '2026-12-23']);
});

test('any part of the history adds up at once', () => {
  const day = (k, a, b) => ({ day: k, totals: { requests: a + b }, models: [{ provider: 'p', model: 'a', totals: { requests: a } }, ...(b ? [{ provider: 'p', model: 'b', totals: { requests: b } }] : [])] });
  const base = d('2026-12-01');
  const t = v.trackOf([day('2026-12-01', 3, 1), day('2026-12-05', 0.1, 0.2), day('2026-12-22', 7, 0), day('2026-11-30', 99, 0)], (u) => u.requests, base, 22);
  assert.equal(v.sum(t, null, [base, today + 1]), 3 + 1 + 0.1 + 0.2 + 7);
  assert.equal(v.sum(t, 'p/a', [base, base + 1]), 3);
  assert.equal(v.sum(t, 'p/b', [base + 5, today + 1]), 0); // no traces of 0.1 + 0.2
  assert.equal(v.sum(t, 'p/none', [base, today + 1]), 0);
  assert.equal(v.sum(t, null, [base - 40, base]), 0);
  assert.equal(v.sum(t, null, [base - 40, today + 9]), v.sum(t, null, [base, today + 1]));
  const h = v.trackOf([{ day: '2026-12-22 15', totals: { requests: 4 }, models: [] }], (u) => u.requests, today, 24, v.HOUR);
  assert.equal(v.sum(h, null, [today + 15 / 24, today + 16 / 24]), 4);
  assert.equal(v.sum(h, null, [today, today + 15 / 24]), 0);
  assert.equal(v.sum(h, null, [today, today + 1]), 4);
});

test('what is shown is called what people call it', () => {
  const text = (a, b) => plain(v.spanText([typeof a === 'string' ? d(a) : a, typeof b === 'string' ? d(b) : b], today));
  assert.equal(text(today, today + 1), 'Today');
  assert.equal(text('2026-11-21', '2026-11-22'), 'Sat, Nov 21');
  assert.equal(text('2025-11-21', '2025-11-22'), 'Fri, Nov 21, 2025');
  assert.equal(text('2026-11-16', '2026-11-23'), 'Nov 16 – 22');
  assert.equal(text('2026-12-21', '2026-12-28'), 'Dec 21 – 22'); // the running week, so far
  assert.equal(text('2026-11-23', '2026-12-23'), 'Nov 23 – Dec 22');
  assert.equal(text('2025-12-23', '2026-12-23'), 'Dec 23, 2025 – Dec 22, 2026');
  assert.equal(text('2025-12-24', '2026-02-01'), 'Dec 24 – Jan 31, 2026');
  assert.equal(text('2026-11-01', '2026-12-01'), 'November 2026');
  assert.equal(text('2026-12-01', '2027-01-01'), 'December 2026');
  assert.equal(text('2025-01-01', '2026-01-01'), '2025');
  assert.equal(text(today - 1 + 15 / 24, today - 1 + 16 / 24), 'Mon, Dec 21, 3 – 4 PM');
  assert.equal(text(today + 11 / 24, today + 12 / 24), 'Today, 11 AM – 12 PM');
  // The last hour ends on the next day: still the hours alone, no dates.
  assert.equal(text(today - 1 + 23 / 24, today), 'Mon, Dec 21, 11 PM – 12 AM');
  assert.equal(text(today + 23 / 24, today + 1), 'Today, 11 PM – 12 AM');
  const when = (a, b) => plain(v.whenText([typeof a === 'string' ? d(a) : a, typeof b === 'string' ? d(b) : b], today));
  assert.equal(when(today, today + 1), 'today');
  assert.equal(when('2026-11-21', '2026-11-22'), 'on Sat, Nov 21');
  assert.equal(when('2026-11-01', '2026-12-01'), 'in November 2026');
  assert.equal(when('2025-01-01', '2026-01-01'), 'in 2025');
  assert.equal(when('2026-11-16', '2026-11-23'), 'from Nov 16 to Nov 22');
  assert.equal(when('2025-12-23', '2026-12-23'), 'from Dec 23, 2025 to Dec 22, 2026');
});

test('the words under the chart stand where a calendar has them and keep their distance', () => {
  const words = (view, unit, w) => v.timeLabels(view, unit, w).map((l) => plain(l.text));
  assert.deepEqual(words([today, today + 1], 'hour', 250), ['12 AM', '6 AM', '12 PM', '6 PM']);
  assert.deepEqual(words([today - 6, today + 1], 'day', 250), ['Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue']);
  assert.deepEqual(words([today - 6, today + 1], 'day', 600), ['Wed 16', 'Thu 17', 'Fri 18', 'Sat 19', 'Sun 20', 'Mon 21', 'Tue 22']);
  assert.deepEqual(words([today - 29, today + 1], 'day', 250), ['Nov 23', 'Nov 30', 'Dec 7', 'Dec 14', 'Dec 21']);
  const weeks = v.viewOf(v.rangeSpan('1y', d('2020-01-01'), today), 'week', d('2020-01-01'));
  assert.deepEqual(words(weeks, 'week', 600), ['Dec', '2026', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
  assert.deepEqual(words([d('2023-01-01'), d('2027-01-01')], 'month', 250), ['2023', '2024', '2025', '2026']);
  for (const [view, unit] of [[[today - 90, today + 1], 'day'], [weeks, 'week'], [[d('2024-01-01'), d('2027-01-01')], 'month'], [[d('2010-01-01'), d('2027-01-01')], 'year']])
    for (const w of [250, 320, 600, 900]) {
      const at = v.timeLabels(view, unit, w).map((l) => (l.at * w) / (view[1] - view[0]));
      assert.ok(at.length >= 2, `${unit} at ${w}`);
      for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 28, `${unit} at ${w}: ${at[i] - at[i - 1]}`);
    }
});

test('the scale', () => {
  assert.deepEqual(v.niceTicks(0), [0, 1]);
  assert.deepEqual(v.niceTicks(10), [0, 2.5, 5, 7.5, 10]);
  assert.deepEqual(v.niceTicks(11), [0, 5, 10, 15]);
  assert.ok(v.niceTicks(5.7e9).at(-1) >= 5.7e9);
});
