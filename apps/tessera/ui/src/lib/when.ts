// When something happened or will, in the one way every list, answer, card and page writes it. How long work takes is
// lib/util.ts fmtDuration's.
import { clock } from "./sharedClock";

/** Making a formatter costs many times what using it does, and a list has one time a row: one for each kind, until the zone is another. */
let formats: Record<string, Intl.DateTimeFormat> = {}, zone: number;
function words(at: Date, parts: Intl.DateTimeFormatOptions) {
  const here = new Date().getTimezoneOffset(), key = Object.keys(parts).join();
  if (zone !== here) formats = {};
  zone = here;
  return (formats[key] ??= new Intl.DateTimeFormat(undefined, parts)).format(at);
}
const midnight = (t: number) => new Date(t).setHours(0, 0, 0, 0);

/** The clock alone, where a heading says the day. */
export const timeOf = (t: number) => words(new Date(t), { hour: "numeric", minute: "2-digit" });

/**
 * "6:11 PM" today, "Yesterday", "Mon" for six days, "Dec 19", "Dec 19, 2025" when that was another year (24 hours where
 * the device's language has them). `minute`: with the time behind the day. What is less than 20 hours ahead needs no day,
 * also past midnight.
 */
export function when(t: number, minute = false, now = clock()): string {
  const at = new Date(t), days = Math.round((midnight(t) - midnight(now)) / 86_400_000);
  if (isNaN(+at)) return "";
  if (!days || (t > now && t - now < 72_000_000)) return timeOf(t);
  const day = days === -1 ? "Yesterday" : Math.abs(days) < 7 ? words(at, { weekday: "short" })
    : words(at, at.getFullYear() === new Date(now).getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  return minute ? `${day}${days !== -1 && Math.abs(days) < 7 ? "" : ","} ${timeOf(t)}` : day;
}

/** What comes next, in a list: its day alone once that is more than six days away, and the year only where "Jan 15" could be another one. */
export function ahead(t: number, now = clock()): string {
  const far = (t - now) / 86_400_000;
  return far < 6 ? when(t, true, now) : words(new Date(t), far < 330 ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** The same inside a sentence: "Last run yesterday, 9:00 AM". */
export const whenIn = (t: number, minute = false, now = clock()) => when(t, minute, now).replace(/^Y/, "y");

/** What failed says how long ago that was. */
export function ago(t: number, now = clock()): string {
  const m = Math.floor((now - t) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : m < 10080 ? `${Math.floor(m / 1440)}d ago` : whenIn(t, false, now);
}
