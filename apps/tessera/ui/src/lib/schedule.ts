// When a scheduled task runs, in words. Apart from its editor: a chat that makes one says it too.
/** As the server reads schedules (crates/core/src/jobs.rs `next_run`). */
export function validSchedule(s: string): boolean {
  const v = s.trim();
  const every = /^@every\s*(\d+)\s*(s|secs?|m|mins?|h|hr|hours?|d|days?)?$/i.exec(v);
  if (every) return Number(every[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(every[2] ?? "m").toLowerCase()[0] as "s" | Unit] >= 60;
  return !!onceOf(v) || !!read(v);
}

/** What a schedule stands for, as a person would say it. */
export type Plan =
  /** On one date ("2026-12-24") at a time ("18:00"). */
  | { on: "once"; date: string; time: string }
  /** On these days of the week (0 is Sunday) at a time. */
  | { on: "days"; days: number[]; time: string }
  /** On this day of every month (LAST_DAY: whichever is its last) at a time. */
  | { on: "month"; day: number; time: string }
  /** Again after so many minutes, hours or days. */
  | { on: "every"; n: number; unit: Unit }
  /** Every so many hours between two times, on these days of the week. */
  | { on: "hours"; n: number; from: string; to: string; days: number[] };
type Unit = "m" | "h" | "d";

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
export const WORK_DAYS = [1, 2, 3, 4, 5];
/** `L` for the server, behind all the others. */
export const LAST_DAY = 99;
export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const sameDays = (a: number[], b: number[]) => a.length === b.length && a.every((d) => b.includes(d));

const SHORT: Record<string, string> = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *" };
/** The five fields: minute, hour, day of the month, month, day of the week. */
const fields = (s: string) => {
  const parts = (SHORT[s.trim()] ?? s.trim()).split(/\s+/);
  // A leading field for seconds isn't read by the server either.
  return parts.length === 6 ? parts.slice(1) : parts.length === 5 ? parts : undefined;
};

const any = (field: string) => /^[*?]$/.test(field);
/** The numbers a field stands for (`1-5`, `MON,WED`, `*\/6`), sorted. */
function values(field: string, names: string[], from: number, to: number): number[] | undefined {
  const one = (v: string) => {
    const named = names.findIndex((n) => n.slice(0, 3).toLowerCase() === v.toLowerCase());
    return named >= 0 ? named + from : /^\d+$/.test(v) ? Number(v) : NaN;
  };
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [range, apart = "1", more] = part.split("/");
    const [a, b = part.includes("/") ? to : a, rest] = any(range) ? [from, to] : range.split("-").map(one);
    if (more !== undefined || rest !== undefined || !(a >= from && b <= to && a <= b && /^0*[1-9]\d*$/.test(apart))) return;
    for (let v = a; v <= b; v += Number(apart)) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}
/** Sunday is 0 and 7. */
const weekdays = (field: string) => {
  const days = any(field) ? ALL_DAYS : values(field, DAY_NAMES, 0, 7);
  return days && [...new Set(days.map((d) => d % 7))].sort((a, b) => a - b);
};

/** The days of the month, `L` as LAST_DAY. */
const datesIn = (field: string) => {
  const parts = field.split(","), rest = parts.filter((p) => !/^l$/i.test(p));
  const days = rest.length ? values(rest.join(","), [], 1, 31) : [];
  return days && (rest.length < parts.length ? [...days, LAST_DAY] : days);
};
/** What the five fields stand for. Nothing when one of them can't be read. */
function read(s: string) {
  const [minute, hour, day, month, dow] = fields(s) ?? [];
  if (!minute) return;
  const minutes = values(minute, [], 0, 59), hours = values(hour, [], 0, 23), dates = datesIn(day), months = values(month, MONTH_NAMES, 1, 12), days = weekdays(dow);
  return minutes && hours && dates && months && days && { minutes, hours, dates, months, days };
}

const pad = (n: number | string) => String(n).padStart(2, "0");
/** One date, as the server keeps it: `@once 2026-12-24 12:00`. */
const onceOf = (s: string): Extract<Plan, { on: "once" }> | undefined => {
  const [, y, m, d, hour, minute] = /^@once\s+(\d{4})-(\d\d)-(\d\d)[ T](\d\d?):(\d\d)$/.exec(s.trim()) ?? [];
  const time = y && timeIn(minute, hour);
  return time && Number(m) && Number(m) < 13 && Number(d) && Number(d) <= new Date(Number(y), Number(m), 0).getDate() ? { on: "once", date: `${y}-${m}-${d}`, time } : undefined;
};
const timeIn = (minute: string, hour: string) =>
  /^\d{1,2}$/.test(minute) && /^\d{1,2}$/.test(hour) && Number(minute) < 60 && Number(hour) < 24 ? `${pad(hour)}:${pad(minute)}` : undefined;
/** `*` or `*\/6` of 24: how many apart. `*\/7` runs at 0, 7 … 56 and then at 0 again: that isn't every seven. */
const step = (field: string, of: number) => {
  const n = field === "*" ? 1 : Number(/^(?:\*|0)\/(\d+)$/.exec(field)?.[1]);
  return n >= 1 && n < of && of % n === 0 ? n : undefined;
};

/** The plan behind a schedule. Nothing when only its code says it. */
export function planOf(schedule: string): Plan | undefined {
  const every = /^@every\s*(\d+)\s*([smhd])?[a-z]*$/i.exec(schedule.trim());
  if (every) {
    const seconds = every[2]?.toLowerCase() === "s", n = Number(every[1]) / (seconds ? 60 : 1);
    return n >= 1 && Number.isInteger(n) ? { on: "every", n, unit: (seconds ? "m" : every[2]?.toLowerCase() ?? "m") as Unit } : undefined;
  }
  const once = onceOf(schedule);
  if (once) return once;
  const [minute, hour, day, month, dow] = fields(schedule) ?? [];
  if (!month || !any(month)) return;
  if (any(day) && any(dow)) {
    const m = hour === "*" && step(minute, 60);
    if (m) return { on: "every", n: m, unit: "m" };
    const h = minute === "0" && step(hour, 24);
    if (h) return { on: "every", n: h, unit: "h" };
  }
  const [, from, to, n = "1"] = /^(\d{1,2})-(\d{1,2})(?:\/(\d+))?$/.exec(hour) ?? [], days = any(day) && from && weekdays(dow);
  if (days && days.length && timeIn(minute, from) && timeIn(minute, to)) return { on: "hours", n: Number(n), from: timeIn(minute, from)!, to: timeIn(minute, to)!, days };
  const time = timeIn(minute, hour);
  if (!time) return;
  if (any(day)) {
    const days = weekdays(dow);
    return days?.length ? { on: "days", days, time } : undefined;
  }
  const dates = any(dow) && /^(\d{1,2}|l)$/i.test(day) && datesIn(day);
  if (dates) return { on: "month", day: dates[0], time };
}

/** The code for a plan, as the server reads it. */
export function scheduleOf(p: Plan): string {
  // Every hour is on the hour. Anything longer or shorter is counted from the last run (the first: from saving it).
  if (p.on === "every") return p.unit === "h" && p.n === 1 ? "0 * * * *" : `@every ${p.n}${p.unit}`;
  if (p.on === "once") return `@once ${p.date} ${p.time}`;
  const [h, m] = (p.on === "hours" ? p.from : p.time).split(":").map(Number);
  if (p.on === "month") return `${m} ${h} ${p.day === LAST_DAY ? "L" : p.day} * *`;
  const days = sameDays(p.days, ALL_DAYS) ? "*" : sameDays(p.days, WORK_DAYS) ? "1-5" : [...p.days].sort((a, b) => a - b).join(",");
  if (p.on === "days") return `${m} ${h} * * ${days}`;
  // From 8:30 to 6:00 the last hour that counts is the one before six.
  const [last, end] = p.to.split(":").map(Number);
  return `${m} ${h}-${end < m ? last - 1 : last}${p.n > 1 ? `/${p.n}` : ""} * * ${days}`;
}

/** "6:00 PM", as this device writes a time. */
export const timeWords = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
};
/** "1st", "22nd", "last day". */
export const nth = (n: number) => n === LAST_DAY ? "last day" : `${n}${(n % 100 > 10 && n % 100 < 14) || n % 10 > 3 ? "th" : ["th", "st", "nd", "rd"][n % 10]}`;
/** What a day of the month leaves out. */
export const leavesOut = (day: number) => ({ 29: "in February only in leap years", 30: "not in February", 31: "not in Feb, Apr, Jun, Sep and Nov" } as Record<number, string>)[day] ?? "";
const and = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
export const everyWords = (n: number, unit: Unit) => {
  const word = { m: "minute", h: "hour", d: "day" }[unit];
  return n === 1 ? `Every ${word}` : `Every ${n} ${word}s`;
};

const daysWords = (days: number[]) =>
  sameDays(days, ALL_DAYS) ? "Every day"
  : sameDays(days, WORK_DAYS) ? "Weekdays"
  : sameDays(days, [0, 6]) ? "Weekends"
  : days.length === 1 ? `Every ${DAY_NAMES[days[0]]}`
  : days.length < 3 ? and(days.map((d) => `${DAY_NAMES[d]}s`)) : and(days.map((d) => DAY_NAMES[d].slice(0, 3)));

/** What stands in a row. */
const rowsOf = (list: number[]) => list.reduce<number[][]>((rows, n) => {
  if (rows.at(-1)?.at(-1) === n - 1) rows.at(-1)!.push(n);
  else rows.push([n]);
  return rows;
}, []);
/** "1st to 9th", "Oct to Apr": three and more in a row are a stretch. */
const stretches = (rows: number[][], name: (n: number) => string) =>
  and(rows.flatMap((r) => (r.length > 2 ? [`${name(r[0])} to ${name(r.at(-1)!)}`] : r.map(name))));
/** ", Oct to Apr" or " in Dec", also over New Year. */
function monthsWords(months: number[]) {
  const rows = rowsOf(months);
  if (rows.length > 1 && rows[0][0] === 1 && rows.at(-1)!.at(-1) === 12) rows[0] = [...rows.pop()!, ...rows[0]];
  return (rows.some((r) => r.length > 2) ? ", " : " in ") + stretches(rows, (m) => MONTH_NAMES[m - 1]);
}

/** Evenly spaced over the whole hour or day: how far apart. */
const evenly = (all: number[], of: number) => (all.every((v, i) => v === (i * of) / all.length) ? of / all.length : 0);
/** Always as far from the last as that one was from the one before. */
const apartBy = (all: number[]) => (all.every((v, i) => v === all[0] + i * (all[1] - all[0])) ? all[1] - all[0] : 0);

/** "Weekdays at 8:00 AM" (as this device writes the time), "Every 6 hours", … */
export function describeSchedule(s: string): string {
  if (!validSchedule(s)) return "Invalid schedule";
  const plan = planOf(s);
  if (plan?.on === "once") {
    const [y, m, d] = plan.date.split("-").map(Number);
    return `${MONTH_NAMES[m - 1]} ${d}${y === new Date().getFullYear() ? "" : `, ${y}`} at ${timeWords(plan.time)}`;
  }
  if (plan?.on === "every") return everyWords(plan.n, plan.unit);
  if (plan?.on === "month") return `Every month on the ${nth(plan.day)} at ${timeWords(plan.time)}`;
  if (plan?.on === "days") return `${daysWords(plan.days)} at ${timeWords(plan.time)}`;
  // Several times a day, some dates or some months: still words, not code.
  const [, hour, day, , dow] = fields(s) ?? [], parts = read(s);
  if (!parts) return `Every ${/\d+/.exec(s)} seconds`;
  const { minutes, hours } = parts, months = parts.months.length === 12 ? [] : parts.months;
  // With dates and days of the week a run comes on both.
  const all = parts.dates.length > 30, both = !any(day) && !any(dow);
  const days = both && all ? ALL_DAYS : parts.days, dates = all || (both && days.length === 7) ? [] : parts.dates;
  const yearly = !both && dates.length * months.length > 0 && dates.length * months.length < 5;
  const which = yearly ? `Every year on ${and(months.flatMap((m) => dates.map((d) => (d === LAST_DAY ? `the last day of ${MONTH_NAMES[m - 1]}` : `${MONTH_NAMES[m - 1]} ${d}`))))}`
    : dates.length ? `${months.length ? "On" : "Every month on"} the ${stretches(rowsOf(dates), nth)}${both ? ` and ${daysWords(days).replace(/^./, (c) => (/^W/.test(c) || days.length === 1 ? c.toLowerCase() : c))}` : ""}` : daysWords(days);
  const often = (words: string) => (which === "Every day" ? words : `${which}, ${words[0].toLowerCase()}${words.slice(1)}`);
  const at = (h: number, m: number) => timeWords(`${h}:${m}`), first = hours[0], last = hours.at(-1)!;
  const row = hours.length > 1 && last - first === hours.length - 1, past = minutes.length === 1 && minutes[0];
  const many = hours.length > 4 || hour.includes("/");
  const apart = past !== false && many && evenly(hours, 24), close = minutes.length > 1 && evenly(minutes, 60), steps = minutes.length > 3 && !minutes[0] && apartBy(minutes);
  const between = past !== false && many && hours.length > 2 && apartBy(hours);
  const when = apart ? often(everyWords(apart, "h") + (past ? ` at ${past} minute${past === 1 ? "" : "s"} past` : ""))
    : close && hours.length === 24 ? often(everyWords(close, "m"))
    : close && row ? often(`${everyWords(close, "m")} from ${at(first, 0)} to ${at(last, minutes.at(-1)!)}`)
    : between ? often(`${everyWords(between, "h")} from ${at(first, minutes[0])} to ${at(last, minutes[0])}`)
    : past !== false || minutes.length * hours.length < 7 ? `${which} at ${and(hours.flatMap((h) => minutes.map((m) => at(h, m))))}`
    : often((close ? everyWords(close, "m") : steps ? `${everyWords(steps, "m")}, starting again each hour` : `At ${stretches(rowsOf(minutes), String)} minutes past${hours.length === 24 ? " every hour" : ""}`)
      + (hours.length === 24 ? "" : `, ${and(rowsOf(hours).map((r) => `${at(r[0], 0)} to ${at(r.at(-1)!, 59)}`))}`));
  return when + (months.length && !yearly ? monthsWords(months) : "");
}
/** The same inside a sentence: "Saved: every day at 8:00 AM". */
export const scheduleWords = (s: string) => describeSchedule(s).replace(/^(?:Every|Weekdays|Weekends|On|At)\b/, (w) => w.toLowerCase());
