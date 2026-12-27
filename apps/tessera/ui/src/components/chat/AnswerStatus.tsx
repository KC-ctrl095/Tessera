// The `status` answer fence: a short list of things and where each stands
// (a checklist, a health report, the steps of a plan). Its JSON is data, never markup.
import { For, Show, createRoot } from "solid-js";
import { insert } from "solid-js/web";
import "../../styles/answer-status.css";
import { object, strings, text } from "./answerData";

type State = "done" | "warn" | "bad" | "active" | "todo" | "skip";
type Item = { label: string; state: State; value?: string; detail?: string };
type Status = { title?: string; items: Item[]; note?: string };

// Models reach for different words for the same thing: take the common ones.
const states: Record<string, State> = {
  done: "done", ok: "done", good: "done", pass: "done",
  warn: "warn", warning: "warn",
  bad: "bad", fail: "bad", error: "bad",
  active: "active", doing: "active", running: "active",
  todo: "todo", pending: "todo", open: "todo",
  skip: "skip", skipped: "skip",
};
const words: Record<State, string> = { done: "Done", warn: "Check", bad: "Problem", active: "In progress", todo: "To do", skip: "Skipped" };

function read(x: unknown): Status | null {
  if (!object(x) || !strings(x, { title: 64, note: 180 }) || !Array.isArray(x.items) || x.items.length < 1 || x.items.length > 12) return null;
  const items: Item[] = [];
  for (const it of x.items) {
    if (!object(it) || !text(it.label, 64) || !it.label.trim() || !strings(it, { value: 32, detail: 180 })) return null;
    const state = typeof it.state === "string" && Object.hasOwn(states, it.state) ? states[it.state] : null;
    if (!state) return null;
    items.push({ label: it.label, state, value: it.value as string | undefined, detail: it.detail as string | undefined });
  }
  return { title: x.title as string | undefined, items, note: x.note as string | undefined };
}

function Glyph(props: { state: State }) {
  const s = props.state;
  return <svg class="answer-status-glyph" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
    {s === "done" ? <path d="M3.4 8.6l3 3 6.2-7" />
      : s === "warn" ? <><path d="M8 2.4l6 10.6H2z" /><path d="M8 6.6v3M8 11.3v.1" /></>
      : s === "bad" ? <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
      : s === "active" ? <><circle cx="8" cy="8" r="5.4" /><circle class="fill" cx="8" cy="8" r="2.4" /></>
      : s === "todo" ? <circle cx="8" cy="8" r="5.4" />
      : <path d="M4.5 8h7" />}
  </svg>;
}

function View(props: { status: Status }) {
  const { title, items, note } = props.status;
  const settled = items.filter((i) => i.state === "done" || i.state === "skip").length;
  // A count only helps while something is still to do.
  const counting = items.some((i) => i.state === "todo" || i.state === "active");
  return <div class="answer-status-body">
    <Show when={title || counting}><div class="answer-chart-title">
      <strong>{title}</strong>
      <Show when={counting}><span>{settled} of {items.length}</span></Show>
    </div></Show>
    <ul class="answer-status-list">
      <For each={items}>{(i) => <li class={i.state}>
        <Glyph state={i.state} />
        <span class="answer-status-label"><span class="sr-only">{words[i.state]}: </span>{i.label}</span>
        <Show when={i.value}><span class="answer-status-value">{i.value}</span></Show>
        <Show when={i.detail}><span class="answer-status-detail">{i.detail}</span></Show>
      </li>}</For>
    </ul>
    <Show when={note}><p class="answer-status-note">{note}</p></Show>
  </div>;
}

/** Draws a valid block into `el` and returns true. Returns false, leaving `el` untouched, for anything else. */
export function drawStatus(el: HTMLElement, value: unknown): boolean {
  const status = read(value);
  if (!status) return false;
  createRoot((dispose) => { insert(el, <View status={status} />); dispose(); });
  return true;
}
