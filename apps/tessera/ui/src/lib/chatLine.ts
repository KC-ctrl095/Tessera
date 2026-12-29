// What a chat that is open here says it does, worked out once for every place that says it: its turn's line, its header,
// its tab and its row in the list (lib/chatState.ts). Loaded with the names of the steps, once a turn works.
import { createComputed, createMemo, createRoot, createSignal, onCleanup, untrack } from "solid-js";
import { sameActivity } from "./activity";
import { HOLD, setLine } from "./chatState";
import { onSessionRemoved, state } from "./store";
import { currentActivity, stepNames, type Activity } from "./turnState";
export * from "./liveToolLabel";

/**
 * What it does as its line says it. A burst of calls has small gaps, and between two steps an agent writes a note: a
 * step's words stay until the next one, or until it has thought for a few seconds. Real actions, asks and approvals win
 * at once.
 */
function steady(activity: () => Activity | null) {
  const raw = createMemo(activity, null, { equals: (a, b) => sameActivity(a ?? undefined, b ?? undefined) });
  const [shown, show] = createSignal(untrack(raw));
  /** Since when nothing runs any more, and since when it writes. */
  let over = 0, writes = 0;
  createComputed(() => {
    const a = raw(), was = untrack(shown), now = performance.now();
    const ran = was && /^(tool|writing)$/.test(was.kind);
    writes = a?.kind !== "writing" ? 0 : writes || now;
    over = a && ran && /^(thinking|preparing|ready|working)$/.test(a.kind) ? over || now : 0;
    const left = !a || !was || a.kind === was.kind ? 0 : writes ? writes + HOLD / 2 - now
      : over ? over + HOLD - now : /^(ready|working)$/.test(a.kind) && /^(thinking|preparing)$/.test(was.kind) ? 480 : 0;
    if (left <= 0) return void show(a);
    if (ran && was.since) show({ ...was, since: null });
    const timer = setTimeout(show, left, a);
    onCleanup(() => clearTimeout(timer));
  });
  return shown;
}

const lines = new Map<string, { now: () => Activity | null; end: () => void }>();
const gone = (id: string) => { lines.get(id)?.end(); lines.delete(id); };
/** What the chat `id` does, the same for every place that says it: its line, its header, its tab, its row. Undefined: it isn't open here. */
export function activityOf(id: string): Activity | null | undefined {
  if (!state.sessions[id]?.loaded) return;
  // (What draws a turn brings this file along: until the names are known by it too, the server's words are better than none.)
  if (!stepNames.get()) return void stepNames.load();
  onSessionRemoved(gone);
  // (While it is worked out for the first time it isn't asked for itself.)
  if (!lines.has(id)) {
    lines.set(id, { now: () => null, end() {} });
    lines.set(id, createRoot((end) => ({ end, now: steady(() => { const s = state.sessions[id]; return s ? currentActivity(s) : null; }) })));
  }
  return lines.get(id)!.now();
}

/** Its words. (A long call being written shows its growing size: it is not stuck.) */
export const lineWords = (a: Activity) => a.kind === "preparing" && a.detail ? `${a.verb} · ${a.detail}` : a.verb;
setLine(() => (id: string) => { const a = activityOf(id); return a && { words: lineWords(a), since: a.since }; });
