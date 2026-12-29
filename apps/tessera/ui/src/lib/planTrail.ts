// The ledger knows the destination. Replay the calls to find when each step started and ended.
// A grouped row can contain several changes of step.
import type { Entry } from "../proto/Entry";
import type { PlanItem } from "../proto/PlanItem";
import type { PlanStatus } from "../proto/PlanStatus";
import { argsObject } from "./tools";
import { isSaid, type FoldItem, type StepItem } from "./transcript";

export interface TrailStep extends PlanItem {
  /** The same from one replay to the next, also when the step is renamed or moves in the list. */
  id: string;
  start?: number;
  end?: number;
}
export interface Trail {
  goal: string;
  steps: TrailStep[];
}
/** What the calls themselves do not say. Both are asked only for Claude Code's task tools. */
export interface TrailSources {
  /** A call's result: a new task's id is in it ("Task #3 created successfully"). */
  result?: (callId: string) => { is_error: boolean; content: readonly { type: string; text?: string }[] } | undefined;
  /** The subject of a task made before this turn, by its id. */
  subject?: (taskId: string) => string | undefined;
  /** For how long a call waited for the person (ms): that is no work, in a step as in its turn. */
  waited?: (callId: string) => number | undefined;
}

const statuses = new Map<string, PlanStatus>([...["pending", "in_progress", "done", "blocked", "skipped"].map(s => [s, s as PlanStatus] as const), ["completed", "done"]]);
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : v == null ? [] : [v];
const record = (v: unknown) => (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
/** The server keeps the first line of a subject, at most 200 characters (util.rs `one_line`). */
const subjectOf = (a: Record<string, unknown>) => {
  for (const k of ["subject", "name", "title"]) {
    const line = typeof a[k] === "string" ? (a[k] as string).split(/\r?\n/).map(l => l.trim()).find(Boolean) : undefined;
    if (line) return [...line].length > 200 ? [...line].slice(0, 199).join("") + "…" : line;
  }
};
const taskIdOf = (v: unknown) => typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
/** The replay asks outside itself (results, older tasks): a kept trail holds while the answers do. */
type Asked = { ledger: string; results: [string, string | undefined, string | null | undefined][]; subjects: [string, string | undefined][] };
const cache = new WeakMap<FoldItem, { asked: Asked; trail: Trail }>();
// The store changes a plan inside the same array: compare what it says, not which array it is.
const ledgerKey = (ledger?: readonly PlanItem[]) => ledger ? ledger.map(p => `${p.status}\t${p.text}`).join("\n") : "-";

/** The UI has only the CLI's text, not its structured task id. An issue
 * reference, quoted example or a different task's confirmation proves nothing. */
function createdId(sources: TrailSources | undefined, callId: string, subject?: string): string | null | undefined {
  const r = sources?.result?.(callId);
  if (!r) return undefined;
  if (r.is_error) return null;
  const p = r.content[0];
  if (r.content.length !== 1 || p.type !== "text" || !p.text || !subject) return;
  const m = /^Task #([1-9][0-9]*) created successfully: ([^\r\n]+)$/.exec(p.text.trim());
  if (m && m[2] === subject) return m[1];
}

export function planTrail(fold: FoldItem, ledger?: readonly PlanItem[], sources?: TrailSources): Trail {
  const hit = cache.get(fold);
  if (hit && hit.asked.ledger === ledgerKey(ledger) && hit.asked.results.every(([id, subject, was]) => createdId(sources, id, subject) === was) && hit.asked.subjects.every(([id, was]) => sources?.subject?.(id) === was)) return hit.trail;
  const asked: Asked = { ledger: ledgerKey(ledger), results: [], subjects: [] };
  const seen = new Map<string, number>();
  // A step known only from the ledger is named by its text; one a call made, by that call. Both
  // stay the same as the turn grows, so a row on screen keeps its step whatever its number becomes.
  const named = (text: string) => {
    const n = (seen.get(text) ?? 0) + 1;
    seen.set(text, n);
    return `l:${n}:${text}`;
  };
  type Step = TrailStep & { taskId?: string; made?: true };
  const blank = (text: string, id: string): Step => ({ id, text, status: "pending" });
  const make = (step: Step | undefined, text: string, id: string): Step => {
    if (!step) step = blank(text, id);
    else if (!step.made) step.id = id;
    step.made = true;
    return step;
  };
  let steps: Step[] = ledger?.map(p => blank(p.text, named(p.text))) ?? [];
  let current: Step | undefined;
  /** When work without a running step began, since the last step ended. */
  let loose: number | undefined;
  let goal = "";
  /** The time the person was waited for until here. */
  let held = 0;
  const when = (it: { entry: { ts: number } }) => it.entry.ts - held;
  /** Steps a call settled that were never started. */
  let unstarted: Step[] = [];
  const ids = new Set<string>(), reused = new Set<string>();
  const result = (callId: string, subject?: string) => {
    const r = createdId(sources, callId, subject);
    asked.results.push([callId, subject, r]);
    return r;
  };
  const earlier = (id: string) => {
    const subject = sources?.subject?.(id);
    asked.subjects.push([id, subject]);
    return subject;
  };
  const move = (step: Step | undefined, status: unknown, ts: number) => {
    const next = statuses.get(String(status));
    if (!step || !next || step.status === next) return;
    step.status = next;
    if (next === "in_progress") {
      step.start ??= ts;
      step.end = undefined;
      current = step;
      loose = undefined;
      return;
    }
    if (next !== "pending") {
      if (step.start != null) step.end = ts;
      else if (next === "done") unstarted.push(step);
    }
    // What is done before the next step starts belongs to neither.
    if (current === step) current = undefined;
  };
  // The ledger has no ids. Only an unambiguous name can link its rows to
  // history. A change of name in the same slot is not evidence of a rename.
  const carry = (texts: string[]) => {
    const out = texts.map(text => {
      if (texts.indexOf(text) !== texts.lastIndexOf(text)) return;
      const candidates = steps.filter(s => s.text === text);
      const made = candidates.filter(s => s.made);
      return made.length === 1 ? made[0] : candidates.length === 1 ? candidates[0] : undefined;
    });
    if (current && !out.includes(current)) current = undefined;
    return out;
  };
  const apply = (it: Extract<StepItem, { k: "tool" }>) => {
    const name = it.call.name.replace(/^mcp__tessera__/, "");
    if (!/^(task|TodoWrite|TaskCreate|TaskUpdate)$/.test(name)) return;
    const a = argsObject(it.call.arguments);
    if (!a) return;
    const ts = when(it);
    if (name === "TaskCreate") {
      const subject = subjectOf(a);
      if (!subject) return;
      const id = result(it.call.id, subject);
      if (!id) return;
      if (ids.has(id) || earlier(id) != null) {
        // Without the structured result we cannot tell a replay from reuse.
        reused.add(id);
        steps = steps.filter(s => s.taskId !== id);
        current = undefined;
        return;
      }
      ids.add(id);
      const candidates = steps.filter(s => !s.taskId && !s.made && s.text === subject);
      const existing = candidates.length === 1 ? candidates[0] : undefined;
      const step = make(existing, subject, it.key);
      if (!existing) steps.push(step);
      step.taskId = id;
      return;
    }
    if (name === "TaskUpdate") {
      const id = taskIdOf(a.taskId);
      if (result(it.call.id) === null) return;
      let step = steps.find(s => s.taskId === id);
      if (!step && id && !reused.has(id)) {
        const subject = earlier(id);
        const matches = subject ? steps.filter(s => s.text === subject) : [];
        if (matches.length === 1 && !matches[0].taskId) {
          step = matches[0];
          step.taskId = id;
        }
      }
      // A missing page or an unknown id must not leave the previous step
      // taking the next actions. Nor can a later tick claim them as loose work.
      if (!step) { current = undefined; loose = undefined; return; }
      if (a.status === "deleted") {
        steps = steps.filter(s => s !== step);
        if (current === step) current = undefined;
        return;
      }
      move(step, a.status, ts);
      const subject = subjectOf({ subject: a.subject });
      if (subject) step.text = subject;
      return;
    }
    // Another goal is another plan: nothing of the old one is carried by its place in the list.
    const replaced = typeof a.goal === "string" && !!goal && !!a.goal.trim() && a.goal !== goal;
    if (replaced) {
      steps = [];
      current = undefined;
      loose = undefined;
    }
    if (typeof a.goal === "string") goal = a.goal;
    const plan = name === "task" ? a.plan : a.todos;
    if (Array.isArray(plan)) {
      const texts = plan.map(p => typeof p === "string" ? p : String(record(p).text ?? record(p).content ?? ""));
      steps = carry(texts).map((step, i) => {
        step = make(step, texts[i], `${it.key}:${i}`);
        move(step, record(plan[i]).status ?? "pending", ts);
        return step;
      });
    }
    for (const u of list(a.update)) {
      const { index, status } = record(u);
      if (typeof index === "number") move(steps[index - 1], status, ts);
    }
    for (const i of list(a.done)) if (typeof i === "number") move(steps[i - 1], "done", ts);
  };
  const shown = new Set(fold.shown);
  for (const row of fold.body) {
    if (shown.has(row)) continue;
    for (const item of row.k === "steps" ? row.items : [row]) {
      if (item.k === "text" || isSaid(item) || !("entry" in item)) continue;
      const was = current;
      if (item.k === "tool") {
        unstarted = [];
        apply(item);
        // One step ticked without ever being started: the work since the last step ended was its work.
        // Several at once cannot be told apart, and their work stays with no step.
        if (unstarted.length === 1 && loose != null && !current) {
          Object.assign(unstarted[0], { start: Math.min(loose, when(item)), end: when(item) });
          loose = undefined;
          continue;
        }
      }
      // The call that ends a step is still that step's.
      if (!current && !(was && steps.includes(was))) loose ??= when(item);
      if (item.k === "tool") held += sources?.waited?.(item.call.id) ?? 0;
    }
  }
  // Session state wins over unconfirmed calls. Never attach times to unrelated steps.
  if (ledger) {
    steps = carry(ledger.map(p => p.text)).map((step, i) => {
      step ??= blank(ledger[i].text, named(ledger[i].text));
      step.status = ledger[i].status;
      return step;
    });
  }
  const trail = { steps, goal };
  cache.set(fold, { asked, trail });
  return trail;
}

/** Claude Code's tasks made before entry `before`, by id, under the subject each had by then. */
export function earlierTasks(entries: readonly Entry[], before: number, result: TrailSources["result"]): Map<string, string> {
  const out = new Map<string, string>(), made = new Set<string>();
  for (const e of entries) {
    if (e.kind !== "assistant" || e.seq >= before) continue;
    for (const p of e.content) {
      if (p.type !== "tool_call" || (p.name !== "TaskCreate" && p.name !== "TaskUpdate")) continue;
      const a = argsObject(p.arguments);
      if (!a || result?.(p.id)?.is_error) continue;
      if (p.name === "TaskCreate") {
        const subject = subjectOf(a), id = createdId({ result }, p.id, subject);
        if (!id || !subject) continue;
        if (made.has(id)) out.delete(id);
        else out.set(id, subject);
        made.add(id);
        continue;
      }
      const id = taskIdOf(a.taskId);
      if (!out.has(id)) continue;
      const subject = subjectOf({ subject: a.subject });
      if (a.status === "deleted") out.delete(id);
      else if (subject) out.set(id, subject);
    }
  }
  return out;
}
