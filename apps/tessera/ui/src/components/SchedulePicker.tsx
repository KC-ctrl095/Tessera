// When a scheduled task runs: one choice in words ("Once", "Every 6 hours", "Weekdays") and what goes with it, a date, a
// time or some days. The code the server reads stands only under "Custom".
import { For, Show, createSignal } from "solid-js";
import { ALL_DAYS, DAY_NAMES, LAST_DAY, WORK_DAYS, everyWords, nth, planOf, sameDays, scheduleOf, type Plan } from "../lib/schedule";
import { state } from "../lib/store";
import { Choose } from "./form";
import { closeMenu, openMenu, type MenuItem } from "./primitives";

type Mode = "once" | "day" | "weekdays" | "week" | "month" | "every" | "custom";
const NAMES = { once: "Once", day: "Every day", weekdays: "Weekdays", week: "Every week", month: "Every month", custom: "Custom" };
const HOURS = [1, 2, 3, 4, 6, 8, 12];
const MINUTES = [5, 10, 15, 20, 30];

const modeOf = (p: Plan | undefined): Mode =>
  !p ? "custom" : p.on === "hours" ? "every" : p.on !== "days" ? p.on : sameDays(p.days, ALL_DAYS) ? "day" : sameDays(p.days, WORK_DAYS) ? "weekdays" : "week";

/** The week begins where this device's calendar begins it. */
const weekStart = () => {
  try {
    const l = new Intl.Locale(navigator.language) as Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?: () => { firstDay: number } };
    return ((l.getWeekInfo?.() ?? l.weekInfo)?.firstDay ?? 7) % 7;
  } catch {
    return 0;
  }
};

/** "18:00", also typed as "6 pm" where the field is plain text (not every desktop's web engine has one for a time). */
const readTime = (v: string) => {
  const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?m?\.?\s*$/i.exec(v);
  if (!m || (!m[2] && !m[3])) return;
  const h = m[3] ? (Number(m[1]) % 12) + (m[3].toLowerCase() === "p" ? 12 : 0) : Number(m[1]);
  return h < 24 && Number(m[2] ?? 0) < 60 && (!m[3] || Number(m[1]) <= 12) ? `${String(h).padStart(2, "0")}:${m[2] ?? "00"}` : undefined;
};

/** "2026-12-24", also typed as "Dec 24, 2026". */
const dateOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const readDate = (v: string) => {
  const [, y, m, d] = /^\s*(\d{4})-(\d\d?)-(\d\d?)\s*$/.exec(v) ?? [], at = y ? new Date(Number(y), Number(m) - 1, Number(d)) : new Date(v);
  return at.getFullYear() >= new Date().getFullYear() ? dateOf(at) : undefined;
};
/** Today while the time is still to come, else tomorrow. */
const nextDate = (time: string) => {
  const now = new Date();
  return dateOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + Number(time <= `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`)));
};

/** `onCustom`: its code stands there, or no longer. */
export function SchedulePicker(props: { value: string; onChange: (schedule: string) => void; onCustom: (custom: boolean) => void }) {
  const stored = props.value, first = planOf(stored);
  // A choice that stands as it was keeps its code to the letter: another way to write "Every 6 hours" runs at other times.
  const code = (p: Plan) => (first && scheduleOf(p) === scheduleOf(first) ? stored : scheduleOf(p));
  const [mode, setMode] = createSignal<Mode>(modeOf(first));
  // What was chosen stays while another choice is looked at: back at "Every day", the time is still there.
  const [time, setTime] = createSignal(first && "time" in first ? first.time : "09:00");
  const [days, setDays] = createSignal(first?.on === "days" && modeOf(first) === "week" ? first.days : [1]);
  const [day, setDay] = createSignal(first?.on === "month" ? first.day : 1);
  const [date, setDate] = createSignal(first?.on === "once" ? first.date : "");
  const [every, setEvery] = createSignal<{ n: number; unit: "m" | "h" | "d" }>(first?.on === "every" ? { n: first.n, unit: first.unit } : { n: first?.on === "hours" ? first.n : 6, unit: "h" });
  // "Every 2 hours" all day long, or while a shop is open.
  const [between, setBetween] = createSignal(first?.on === "hours");
  const [open, setOpen] = createSignal(first?.on === "hours" ? { from: first.from, to: first.to, days: first.days } : { from: "08:00", to: "18:00", days: ALL_DAYS });
  const choose = (next: Mode) => {
    setMode(next);
    props.onCustom(next === "custom");
    // Custom starts with the code of what was chosen.
    if (next === "custom") return;
    if (next === "once" && !date()) setDate(nextDate(time()));
    props.onChange(code(
      next === "every" ? (between() && every().unit === "h" ? { on: "hours", n: every().n, ...open() } : { on: "every", ...every() })
      : next === "once" ? { on: "once", date: date(), time: time() }
      : next === "month" ? { on: "month", day: day(), time: time() }
      : { on: "days", days: next === "day" ? ALL_DAYS : next === "weekdays" ? WORK_DAYS : days(), time: time() }));
  };
  const words = () => { const m = mode(); return m === "every" ? everyWords(every().n, every().unit) : NAMES[m]; };
  const menu = (anchor: HTMLElement) => {
    const row = (m: keyof typeof NAMES): MenuItem => ({ label: NAMES[m], checked: mode() === m, onSelect: () => choose(m) });
    const again = (unit: "m" | "h", list: number[], name: string): MenuItem[] => {
      const here = mode() === "every" && every().unit === unit;
      const rows = [...list, ...(here && !list.includes(every().n) ? [every().n] : [])].sort((a, b) => a - b).map((n): MenuItem => ({
        label: everyWords(n, unit), checked: here && every().n === n, onSelect: () => { setEvery({ n, unit }); choose("every"); },
      }));
      return here ? [{ separator: true }, ...rows, { separator: true }] : [{ label: name, more: rows }];
    };
    openMenu(anchor, [
      ...(state.server?.job_reminders || mode() === "once" ? [row("once")] : []), row("day"), row("weekdays"), row("week"), row("month"),
      ...again("h", HOURS, "Every few hours"), ...again("m", MINUTES, "Every few minutes"), row("custom"),
    ], "bottom-start");
  };
  const start = weekStart();
  const At = (p: { word: string; label: string; value: string; onChange: (time: string) => void }) => (
    <label class="when-at">
      <span>{p.word}</span>
      <input class="input" type="time" aria-label={p.label} value={p.value}
        onInput={(e) => { const t = readTime(e.currentTarget.value); if (t) { p.onChange(t); choose(mode()); } }}
        onBlur={(e) => { if (readTime(e.currentTarget.value) !== p.value) e.currentTarget.value = p.value; }} />
    </label>
  );
  const Days = (p: { days: number[]; onChange: (days: number[]) => void }) => (
    <div class="when-days" role="group" aria-label="On which days">
      <For each={ALL_DAYS.map((d) => (d + start) % 7)}>
        {(d) => (
          <button type="button" aria-pressed={p.days.includes(d)} aria-label={DAY_NAMES[d]} title={DAY_NAMES[d]}
            onClick={() => {
              const next = p.days.includes(d) ? p.days.filter((x) => x !== d) : [...p.days, d];
              // One day has to stay.
              if (next.length) { p.onChange(next); choose(mode()); }
            }}>{DAY_NAMES[d][0]}</button>
        )}
      </For>
    </div>
  );
  return (
    <div class="when" data-mode={mode()} classList={{ between: mode() === "every" && every().unit === "h" && between() }}>
      <Choose class="when-pick" label="How often" value={mode()} options={[]} onChange={choose} open={menu}>{words()}</Choose>
      <Show when={mode() === "once"}>
        <label class="when-at">
          <span>on</span>
          <input class="input" type="date" aria-label="Date" min={dateOf(new Date())} value={date()}
            onInput={(e) => { const d = /^\d{4}-/.test(e.currentTarget.value) && readDate(e.currentTarget.value); if (d) { setDate(d); choose("once"); } }}
            onBlur={(e) => { const d = readDate(e.currentTarget.value); if (d && d !== date()) { setDate(d); choose("once"); } e.currentTarget.value = date(); }} />
        </label>
      </Show>
      <Show when={mode() === "week"}><Days days={days()} onChange={setDays} /></Show>
      <Show when={mode() === "every" && every().unit === "h"}>
        <Choose class="when-pick" label="Between which times" value={between() ? "between" : "all"} options={[{ value: "all", label: "All day" }, { value: "between", label: "Between two times" }]}
          onChange={(v) => { setBetween(v === "between"); choose("every"); }} />
        <Show when={between()}>
          <At word="from" label="From" value={open().from} onChange={(from) => setOpen({ ...open(), from })} />
          <At word="to" label="To" value={open().to} onChange={(to) => setOpen({ ...open(), to })} />
          <Days days={open().days} onChange={(days) => setOpen({ ...open(), days })} />
        </Show>
      </Show>
      <Show when={mode() === "month"}>
        <span class="when-at">
          <span>on the</span>
          <Choose class="when-date" label="Day of the month" value={String(day())} options={[]} onChange={() => {}} open={(anchor) => openMenu(anchor, [], "bottom-start", { sheet: false, class: "when-dates", content: () => (
            <div class="when-dates-grid" role="group" aria-label="Day of the month">
              <For each={Array.from({ length: 31 }, (_, i) => i + 1)}>
                {(d) => <button type="button" aria-pressed={d === day()} onClick={() => { setDay(d); choose("month"); closeMenu(); }}>{d}</button>}
              </For>
              <Show when={state.server?.job_reminders || day() === LAST_DAY}>
                <button type="button" class="when-last" aria-pressed={day() === LAST_DAY} onClick={() => { setDay(LAST_DAY); choose("month"); closeMenu(); }}>Last day</button>
              </Show>
            </div>
          ) })}>{nth(day())}</Choose>
        </span>
      </Show>
      <Show when={mode() !== "every" && mode() !== "custom"}><At word="at" label="Time" value={time()} onChange={setTime} /></Show>
      <Show when={mode() === "custom"}>
        <input class="input mono when-code" aria-label="Schedule expression" value={props.value} onInput={(e) => props.onChange(e.currentTarget.value)} spellcheck={false} autocapitalize="off" autocomplete="off" />
      </Show>
    </div>
  );
}
