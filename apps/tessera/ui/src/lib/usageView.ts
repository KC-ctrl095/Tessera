// Settings → Usage as a stock chart: which part of the history is shown, in columns of what, what they add up to and
// what they are called. Days are whole numbers (days since 1970 by the calendar), so no time zone or summer time can
// shift one. The days themselves are this device's (the server cuts them that way).
import type { DayUsage } from "../proto/DayUsage";
import type { UsageTotals } from "../proto/UsageTotals";

export type Unit = "hour" | "day" | "week" | "month" | "year";
/** From a day up to another one, which isn't part of it. An hour is a 24th of a day. */
export type Span = readonly [number, number];
export type Range = "1d" | "1w" | "1m" | "3m" | "1y" | "all";

export const RANGES: { value: Range; label: string; name: string; days: number }[] = [
  { value: "1d", label: "1D", name: "Today", days: 1 },
  { value: "1w", label: "1W", name: "The last 7 days", days: 7 },
  { value: "1m", label: "1M", name: "The last 30 days", days: 30 },
  { value: "3m", label: "3M", name: "The last 3 months", days: 91 },
  { value: "1y", label: "1Y", name: "The last year", days: 365 },
  { value: "all", label: "All", name: "Everything since the first use", days: 0 },
];

const DAY = 86_400_000;
export const HOUR = 1 / 24;
/** The narrowest part zooming goes to. An hour's columns are one tap further. */
export const MIN_DAYS = 5;

export const dayNo = (key: string) => Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10)) / DAY;
export const keyOf = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
/** The day an instant falls on, here. */
export const dayOf = (time: number) => {
  const d = new Date(time);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
};
/** The instant a day (or an hour of it) begins, here. */
export const instantOf = (at: number) => {
  const day = Math.floor(at + HOUR / 2), d = new Date(day * DAY);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Math.round((at - day) * 24)).getTime();
};
export const same = (a: Span | null, b: Span | null) => a === b || (!!a && !!b && Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6);

/** The first day of the week (Monday), month or year a day is in; an hour's own beginning. */
export function startOf(at: number, unit: Unit): number {
  if (unit === "hour") return Math.floor(at * 24 + 1e-6) / 24;
  const day = Math.floor(at + 1e-6);
  if (unit === "day") return day;
  if (unit === "week") return day - ((day + 3) % 7);
  const d = new Date(day * DAY);
  return Date.UTC(d.getUTCFullYear(), unit === "month" ? d.getUTCMonth() : 0, 1) / DAY;
}
/** `n` weeks, months … after a beginning. */
export function plus(start: number, unit: Unit, n = 1): number {
  if (unit === "hour") return (Math.round(start * 24) + n) / 24;
  if (unit === "day") return start + n;
  if (unit === "week") return start + 7 * n;
  const d = new Date(start * DAY);
  return Date.UTC(d.getUTCFullYear() + (unit === "year" ? n : 0), d.getUTCMonth() + (unit === "month" ? n : 0), 1) / DAY;
}
const nearest = (at: number, unit: Unit) => {
  const a = startOf(at, unit), b = plus(a, unit);
  return at - a < b - at ? a : b;
};

export const rangeSpan = (range: Range, first: number, today: number): Span =>
  [range === "all" ? Math.min(first, today - 6) : today + 1 - RANGES.find((r) => r.value === range)!.days, today + 1];

/**
 * What a column stands for: always wide enough to see and to slide a finger along. Six and a half pixels nominal: the
 * shortest months, and the ones a view takes in beyond the time asked for, still stay five and more.
 */
export function unitFor(days: number, width: number, hours = true): Unit {
  if (days <= 1) return hours ? "hour" : "day";
  const px = width / days;
  return px >= 6.5 ? "day" : px * 7 >= 6.5 ? "week" : px * 30.4 >= 6.5 ? "month" : "year";
}

/**
 * The columns in view. One that a period begins in the middle of (`cut`) is two: only the later part belongs to it.
 * A later part of fewer than `least` days (a sliver nobody can hit) goes with the column after it.
 */
export function columnsOf([a, b]: Span, unit: Unit, cut?: number, least = 0): Span[] {
  const out: Span[] = [];
  for (let s = startOf(a, unit); s < b - 1e-6; ) {
    const e = plus(s, unit);
    if (cut !== undefined && cut > s + 1e-6 && cut < e - 1e-6) out.push([s, cut], [cut, e]);
    else out.push([s, e]);
    s = e;
  }
  const list = out.filter((c) => c[1] > a + 1e-6);
  if (list.length > 1 && list[0][1] - list[0][0] < least) list.splice(0, 2, [list[0][0], list[1][1]]);
  return list;
}

/** What is drawn for a period: the running week, month … gets its full width, and so does the one of the very first use. */
export const viewOf = ([a, b]: Span, unit: Unit, first: number): Span => [a <= first ? startOf(a, unit) : a, plus(startOf(b - HOUR / 2, unit), unit)];

/**
 * A period after pinching or dragging: whole columns, nothing before the first use or after today. An end it was left
 * at stays there: rounding it to a column would take the first days, or today and this week, out of what is shown.
 */
export function settled([a, b]: Span, unit: Unit, first: number, today: number): Span {
  const lo = Math.min(first, today - 6), hi = today + 1;
  const from = a < lo + 1e-6 ? lo : nearest(a, unit), to = b > hi - 1e-6 ? hi : Math.max(plus(from, unit), nearest(b, unit));
  return [Math.max(lo, from), Math.min(hi, to)];
}

/** The period before (−1) or after (1), as far as there is one: the month or year next to a whole one, else as many days. */
export function nextTo(span: Span, step: 1 | -1, first: number, today: number): Span {
  const [a, b] = span, end = today + 1, n = b - a;
  // (The one still going on too, unless it is as good as a week.)
  for (const unit of ["year", "month"] as const)
    if (startOf(a, unit) === a && (plus(a, unit) === b || (b === end && plus(a, unit) > b && n > (unit === "year" ? 31 : 7))))
      return step < 0 ? [plus(a, unit, -1), a] : [b, Math.min(end, plus(b, unit))];
  const to = step < 0 ? Math.max(a - n, Math.min(first, a)) : Math.min(b, end - n);
  return [to, to + n];
}

// ── numbers ──────────────────────────────────────────────────────────────

/** Running sums per model, so any part of the history adds up at once. */
export interface Track {
  base: number;
  step: number;
  total: Float64Array;
  models: Map<string, Float64Array>;
}
/** `rows` are days, or hours of one day (`step` HOUR), from `base` on. */
export function trackOf(rows: Iterable<DayUsage>, value: (u: UsageTotals) => number, base: number, count: number, step = 1): Track {
  const total = new Float64Array(count + 1), models = new Map<string, Float64Array>();
  for (const r of rows) {
    const i = step === 1 ? dayNo(r.day) - base : +r.day.slice(11, 13);
    if (!(i >= 0 && i < count)) continue;
    total[i + 1] += value(r.totals);
    for (const m of r.models) {
      const key = `${m.provider}/${m.model}`;
      let t = models.get(key);
      if (!t) models.set(key, (t = new Float64Array(count + 1)));
      t[i + 1] += value(m.totals);
    }
  }
  for (const t of [total, ...models.values()]) for (let i = 1; i <= count; i++) t[i] += t[i - 1];
  return { base, step, total, models };
}
/** What one model (null: all) used from one day up to another. */
export function sum(track: Track, model: string | null, [from, to]: Span): number {
  const t = model === null ? track.total : track.models.get(model);
  if (!t) return 0;
  const n = t.length - 1, at = (x: number) => t[Math.max(0, Math.min(n, Math.round((x - track.base) / track.step)))];
  const v = at(to) - at(from);
  // Sums of prices leave a trace where there was nothing.
  return v > t[n] * 1e-12 ? v : 0;
}

/** 0 and three or four round steps up to at least `max`. */
export function niceTicks(max: number): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw * (1 - 1e-9)) ?? 10 * p;
  const out: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) out.push(+v.toPrecision(12));
  return out;
}

// ── words ────────────────────────────────────────────────────────────────

const formats = new Map<string, Intl.DateTimeFormat>();
/** Days are formatted as they are, in no zone. */
const format = (o: Intl.DateTimeFormatOptions) => {
  const key = JSON.stringify(o);
  let f = formats.get(key);
  if (!f) formats.set(key, (f = new Intl.DateTimeFormat(undefined, { ...o, timeZone: "UTC" })));
  return f;
};
const date = (at: number) => new Date(Math.round(at * DAY));
const yearOf = (at: number) => date(at).getUTCFullYear();
/** The year, unless it is this one. */
const year = (span: Span, today: number): Intl.DateTimeFormatOptions => (yearOf(span[0]) === yearOf(today) && yearOf(span[1] - HOUR) === yearOf(today) ? {} : { year: "numeric" });

/** "Today", "Sat, Nov 21", "Nov 17 – 23", "Dec 24 – Jan 31, 2026", "November 2026", "2025", "Sat, Nov 21, 3 – 4 PM". */
export function spanText(span: Span, today: number): string {
  const [a, b] = span, end = Math.min(b, today + 1), y = year([a, end], today);
  if (b - a < 1 - 1e-6) {
    // Up to midnight the two ends are on two days, and a range of hours would name both of them in full.
    const f = format({ hour: "numeric" });
    const hour = startOf(b, "day") > b - 1e-6 ? `${f.format(date(a))}\u2009\u2013\u2009${f.format(date(b))}` : f.formatRange(date(a), date(b));
    return `${a >= today ? "Today" : format({ weekday: "short", month: "short", day: "numeric", ...y }).format(date(Math.floor(a + 1e-6)))}, ${hour}`;
  }
  if (end - a <= 1) return a === today ? "Today" : format({ weekday: "short", month: "short", day: "numeric", ...y }).format(date(a));
  if (startOf(a, "month") === a && plus(a, "month") === b) return format({ month: "long", year: "numeric" }).format(date(a));
  if (startOf(a, "year") === a && plus(a, "year") === b) return String(yearOf(a));
  const text = format({ month: "short", day: "numeric", ...y }).formatRange(date(a), date(end - 1));
  // Over New Year the year at the end says both, unless it is most of a year.
  return yearOf(a) < yearOf(end - 1) && end - a < 200 ? text.replace(`, ${yearOf(a)}`, "") : text;
}
/** The same inside a sentence: "today", "on Sat, Nov 21", "in November 2026", "from Nov 17 to Nov 23". */
export function whenText(span: Span, today: number): string {
  const text = spanText(span, today), [a, b] = span, end = Math.min(b, today + 1);
  if (a >= today) return text.replace(/^Today/, "today");
  if (end - a <= 1) return `on ${text}`;
  if (!/\d.*[–-]/.test(text)) return `in ${text}`;
  const one = format({ month: "short", day: "numeric", ...year([a, end], today) });
  return `from ${one.format(date(a))} to ${one.format(date(end - 1))}`;
}

/** The words under the columns, where a calendar has them: Mondays, the months' names, and the year at January. */
export function timeLabels([a, b]: Span, unit: Unit, width: number): { at: number; text: string }[] {
  const px = width / (b - a), out: { at: number; text: string }[] = [];
  if (unit === "hour") {
    const step = px / 8 >= 46 ? 3 : 6, day = Math.floor(a + 1e-6);
    for (let h = 0; h < 24; h += step) out.push({ at: day + (h + 0.5) / 24, text: format({ hour: "numeric" }).format(date(day + h / 24)) });
    return out;
  }
  if (unit === "day") {
    const step = [1, 2, 7, 14, 28].find((n) => n * px >= (n === 1 && b - a <= 8 ? 26 : 52)) ?? 56;
    for (let d = startOf(a, "day"); d < b; d++) {
      // Counted from a Monday long ago, so they stay on their days while the chart moves.
      if ((d + 3) % step) continue;
      const week = b - a <= 8 && step === 1;
      out.push({ at: d + 0.5, text: format(week ? { weekday: "short" } : { month: "short", day: "numeric" }).format(date(d)) + (week && px >= 58 ? ` ${date(d).getUTCDate()}` : "") });
    }
    return out;
  }
  if (unit === "year") {
    const step = [1, 2, 5, 10].find((n) => n * 365 * px >= 34) ?? 20;
    for (let y = startOf(a, "year"); y < b; y = plus(y, "year")) if (yearOf(y) % step === 0) out.push({ at: (y + plus(y, "year")) / 2, text: String(yearOf(y)) });
    return out;
  }
  const step = [1, 2, 3, 6, 12].find((n) => n * 30.4 * px >= (n === 12 ? 34 : 32)) ?? 24;
  for (let m = startOf(a, "month"); m < b; m = plus(m, "month")) {
    const month = date(m).getUTCMonth();
    if (month % step || (step > 12 && yearOf(m) % (step / 12))) continue;
    out.push({ at: unit === "week" ? startOf(m, "week") + 3.5 : (m + plus(m, "month")) / 2, text: month ? format({ month: "short" }).format(date(m)) : String(yearOf(m)) });
  }
  return out;
}
