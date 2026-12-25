// How lists of chats are ordered, headed and marked.
import type { SessionInfo } from "../proto/SessionInfo";

/**
 * Pinned ones first, where the person put them. The others by `updated_at`: when the
 * person last wrote or the agent last finished, so nothing moves while a chat works.
 */
export const listOrder = (a: SessionInfo, b: SessionInfo) =>
  Number(b.pinned) - Number(a.pinned) || (a.pinned ? (a.pin_order ?? a.created_at) - (b.pin_order ?? b.created_at) : b.updated_at - a.updated_at);

/** The heading for a chat from `t`, and since when it holds. `today`: when this day began. */
export function dayGroup(t: number, today: number): { label: string; from: number } {
  const now = new Date(today);
  const back = (days: number) => new Date(today).setDate(now.getDate() - days);
  // Weeks begin on Monday, as on the Usage page.
  for (const [label, from] of [["Today", today], ["Yesterday", back(1)], ["This week", back((now.getDay() + 6) % 7)]] as const)
    if (t >= from) return { label, from };
  const d = new Date(t);
  return { label: dateOf(t, { month: "long" }, today), from: +new Date(d.getFullYear(), d.getMonth()) };
}

/**
 * Names that begin like another one in the list ("Photos from Lisbon, sorted by day", "… by place"), in two parts: a
 * short place takes from the first one, so what tells them apart always shows.
 */
export function apart(names: string[]): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>(), all = [...new Set(names)].sort();
  const alike = (a = "", b = "") => { let n = 0; while (n < a.length && a[n] === b[n]) n++; return n; };
  all.forEach((name, i) => {
    // From where they differ, but whole words. (A short name shows all of itself anyway.)
    const at = name.lastIndexOf(" ", Math.max(alike(name, all[i - 1]), alike(name, all[i + 1]))) + 1;
    if (at >= 16 && at < name.length) out.set(name, [name.slice(0, at), name.slice(at)]);
  });
  return out;
}

/**
 * How many lines a name takes in a row that grows with it (from text size Large on), one or two, where a line has `room`
 * px: the list counts its rows' heights before they are drawn. A hair more than measured: bold names are wider, and the
 * browser rounds.
 */
export function nameLines(font: string, room: number): (name: string) => 1 | 2 {
  const pen = document.createElement("canvas").getContext("2d")!, known = new Map<string, 1 | 2>();
  pen.font = font;
  return (name) => {
    let lines = known.get(name);
    if (!lines) known.set(name, (lines = pen.measureText(name).width * 1.02 > room ? 2 : 1));
    return lines;
  };
}

/** A date in few words, with the year only when it is another one. */
const dateOf = (t: number, parts: Intl.DateTimeFormatOptions, now: number) =>
  new Date(t).toLocaleDateString(undefined, { ...parts, year: new Date(t).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric" });
