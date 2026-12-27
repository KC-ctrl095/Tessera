// Where a chat stands, in the words of one line. They are written here and nowhere else, for the turn's own line,
// the one above the message box and a helper's row. All of it is meant for the person: never a command's text, an
// address or an ID. Those stand one tap deeper.
//
//   needs you   what the chat says of itself wherever it is said ("Needs you: Delete 2 folders?", lib/chatState.ts)
//   waits       what the list says it waits for: a model, a limit, its helpers ("Birch is busy, trying again in 40s")
//   works       the step at hand (lib/liveToolLabel.ts) and for how long that runs · Thinking · Writing a reply ·
//               Shortening the chat history · Working, and how far the plan is ("step 3 of 7") unless it stands right above
//   goes on     what its helpers do or a command in the background, after its turn (lib/chatState.ts)
//   has ended   Worked for 4s · Thought for 4s · Stopped · 4s of work, and what came out of it
//   failed      why, as the server says it ("Birch is busy."), else The model is busy · didn’t answer
import type { TaskLedger } from "../proto/TaskLedger";
import { WRITES, kept, waitOf } from "./chatState";
import { claudeLimitText } from "./claude-limit";
import { needsYouFor } from "./needs";
import { NEEDS_GUARD } from "./tools";
import { onDemand } from "./onDemand";
import { botById, isBusy, pendingAsks, type LiveTool, type SessionState } from "./store";
import type { FoldItem } from "./transcript";
import { fmtDuration, plural } from "./util";

/** The names of the steps are a long list that only a turn at work needs. With them comes what a chat that is open here says of itself. */
export const stepNames = onDemand(() => import("./chatLine"));

export interface Activity {
  kind: "local" | "compacting" | "approval" | "waiting" | "helpers" | "tool" | "preparing" | "thinking" | "writing" | "ready" | "working";
  verb: string;
  /** How long a call being written already is. */
  detail?: string;
  file?: string;
  /** Since when it does just that. Null: that says nothing, or it is over. */
  since: number | null;
  /** The call that runs. */
  call?: string;
  tone?: "warn";
  /** How far the plan is this turn works on. */
  step?: string;
  /** When a model that didn't answer is asked again (ms). */
  until?: number;
}

/** What the agent is doing right now, and for whom it waits. Null: nothing runs. */
export function currentActivity(s: SessionState): Activity | null {
  const { info } = s, pressed = kept()[info.id];
  if (!isBusy(info)) return null;
  if (pressed) return { kind: "waiting", verb: pressed, since: null };
  const names = stepNames.get();
  if (!names) void stepNames.load();
  if (info.status !== "compacting" && (pendingAsks(info.id).length || info.status === "awaiting_approval" || s.approvals.length)) {
    // (A question is the title of the card right under this line: once is enough.)
    return { kind: "approval", verb: info.now?.needs?.[0]?.kind === "question" ? "Needs you" : needsYouFor(s), since: null, tone: "warn" };
  }
  const wait = waitOf(info, Date.now()), waits = [wait?.words, wait?.until].filter(Boolean).join(" ");
  if (wait?.still) return { kind: "local", verb: waits, since: null, until: info.retry_at };
  const since = names ? names.turnSince(s) : s.turnStart;
  // (The clock stands still while the person is waited for: the plan was not touched any earlier for it.)
  const step = planStep(info.task, since && since - (info.waited_ms ?? 0));
  if (wait?.helpers) return { kind: "helpers", verb: waits, since: info.now?.step_since ?? since, step };
  return wait ? { kind: "waiting", verb: waits, since, step } : { ...doing(s, since), step };
}

function doing(s: SessionState, since: number | null): Activity {
  const { info } = s, names = stepNames.get();
  // Since compacting began, not since the turn did: a 3-minute compaction
  // late in a 30-minute turn must not show the time for the whole turn.
  if (info.status === "compacting") return { kind: "compacting", verb: "Shortening the chat history", since: s.statusSince };
  // The newest, as the server has it: of those that began together the last.
  const running = Object.values(s.running).reduce<LiveTool | undefined>((a, b) => a && a.startedAt > b.startedAt ? a : b, undefined);
  if (running && names) return { kind: "tool", ...names.stepAt(s, running), since: running.startedAt, call: running.call_id };
  const st = s.streaming && !s.streaming.ended ? s.streaming : null;
  const room = info.kind === "channel";
  const who = st?.author && room ? botById(st.author) : undefined;
  const index = st ? st.content.findLastIndex(Boolean) : -1;
  const last = st?.content[index];
  if (st && last) {
    if (last.type === "thinking" && !st.thinkEnd) {
      const summary = st.thinkingSummary && last.text.trim().slice(-240).replace(/\s+/g, " ");
      return { kind: "thinking", verb: summary || (who ? `@${who.handle} is thinking` : "Thinking"), since: st.thinkStart ?? st.startedAt };
    }
    if (last.type !== "tool_call") return { kind: "writing", verb: who ? `@${who.handle} is replying` : WRITES, since: null };
    if (names) return { kind: "preparing", ...names.stepNamed(last.name, undefined, true), detail: names.inputSize(st.inputBytes?.[index]), since: st.startedAt };
  }
  // (As its server says it: it has the word, and nothing of what it says is there yet.)
  if (who) return { kind: "ready", verb: `@${who.handle} is replying`, since: null };
  // Its answer is there: until the turn is over nothing else is going on. (One from before this turn is no answer of it.)
  const end = room ? undefined : s.entries.at(-1);
  if (end?.kind === "assistant" && end.stop === "stop" && end.ts >= (info.now?.since ?? s.turnStart ?? 0)) return { kind: "writing", verb: WRITES, since: null };
  // No step runs and no word arrives: the agent is at work all the same, also before its very first word.
  return { kind: "working", verb: "Working", since };
}

/** The step a plan is at, for the turn begun at `since`: a plan nobody touched since then belongs to earlier work. The
 *  server counts the same for the lists (`step_at` in crates/core/src/engine/chat_now.rs). */
export function planStep(task: TaskLedger | undefined, since: number | null): string | undefined {
  const plan = task?.plan ?? [];
  const at = ["in_progress", "blocked", "pending"].map(status => plan.findIndex(p => p.status === status)).find(i => i >= 0);
  if (at !== undefined && plan.length > 1 && (task!.updated_at ?? 0) >= (since ?? 0)) return `step ${at + 1} of ${plan.length}`;
}

/** The words of a wait at `now`: a model that is asked again later says when ("Birch is busy, trying again in 40s"). */
export const waitWords = (a: Activity, now: number) =>
  a.until && a.until - now > 500 ? `${a.verb} in ${fmtDuration(a.until - now)}` : a.verb;

/** Claude Code is a program too, and Windows wasn't told yet that AI may run programs. */
export const CANT_START = "Windows didn’t let Claude start.";
/** Why a turn ended without its answer, for the person, and what the provider said to that. An older server writes that alone. */
export function failure(text: string): { why: string; more: string } {
  if (NEEDS_GUARD.test(text)) return { why: CANT_START, more: "" };
  const said = claudeLimitText(text.trim()), old = said.replace(/^Model request failed: /, "");
  if (old !== said) return { why: /overloaded|HTTP 5(03|29)/i.test(old) ? "The model is busy." : "The model didn’t answer.", more: old };
  const [why, ...more] = said.split("\n");
  return { why, more: more.join("\n").trim() };
}

/** What a turn did and what came out of it, counted from its rows (components/chat/TurnFold.tsx). */
export interface Did {
  /** What it did. What is under way or never ran is no action yet, and none after it. */
  steps: number;
  /** What the person said no to: nothing failed. */
  denied: number;
  /** What else never ran: the chat may only read, nobody answered. Its step says why. */
  undone: number;
  helpers: number;
  thoughts: number;
  /** Anything else in it: what was said on the way, notes, compactions. */
  other: number;
  /** Paths of the files it changed, names of those it handed over, and what it wrote and drew. */
  changed: ReadonlySet<string>;
  shared: ReadonlySet<string>;
  notes: ReadonlySet<string>;
  pictures: ReadonlySet<string>;
  questions: ReadonlySet<string>;
}

const nameOf = (path: string) => path.split(/[/\\]/).at(-1)!;
const took = (f: Pick<FoldItem, "ms" | "partial">) => f.ms >= 1000 && !f.partial ? fmtDuration(f.ms) : "";
const line = (...facts: (string | number | false | undefined)[]) => facts.filter(Boolean).join(" · ");

/** How a turn went and for how long, by the server's clock: the same on every device. (Someone may have stopped it long
 *  after it began, with a question open all the while: the time is that of the work, and says so.) */
const went = (f: Pick<FoldItem, "ms" | "partial" | "stopped">, did = "Worked") =>
  f.stopped ? line(f.stopped === "restart" ? "Cut off by a restart" : "Stopped", took(f) && `${took(f)} of work`) : took(f) ? `${did} for ${took(f)}` : did;

/** The line of a turn: how it went and for how long, then what came out of it, else how much it did. An action that
 *  failed on the way says so itself: why a turn did not end well is said under it. `asks`: it waits for the person. */
export function turnWords(f: Pick<FoldItem, "ms" | "live" | "partial" | "stopped">, did: Did, asks = false): { line: string; out: string } {
  // Whole phrases, each with its own plural: nothing is built by adding letters to a word.
  const n = (k: number, one: string, many: string) => k && (f.partial ? `${k}+ ${many}` : plural(k, one, many));
  // One file is told by its name, unless that would fill the line.
  const named = (files: ReadonlySet<string>, how: string, one: string, many: string) => {
    const name = nameOf([...files][0] ?? "");
    return files.size === 1 && !f.partial && name.length < 25 ? `${name} ${how}` : n(files.size, one, many);
  };
  // A file it wrote and handed over is one thing.
  const changed = new Set([...did.changed].filter(path => !did.shared.has(nameOf(path))));
  const out = f.live ? "" : line(...[
    named(changed, "changed", "file changed", "files changed"),
    named(did.shared, "shared", "file shared", "files shared"),
    n(did.notes.size, "note", "notes"),
    n(did.pictures.size, "picture", "pictures"),
    n(did.questions.size, "question", "questions"),
  ].filter(Boolean).slice(0, 2));
  const { steps, helpers, thoughts, denied, undone } = did;
  const thought = !f.stopped && !steps && !helpers && !denied && !undone && !did.other && !out && thoughts;
  const lead = f.live ? !asks && "Working" : went(f, thought ? "Thought" : undefined);
  return {
    line: line(lead, out || n(steps, "action", "actions"), !out && n(helpers, "helper", "helpers"), denied && `${denied} denied`, undone && `${undone} not done`),
    out,
  };
}

/** The line of a finished turn that has its plan inside: how that ended is what matters. `status`: what its checks said, when they did not simply pass. */
export function planWords(f: Pick<FoldItem, "ms" | "partial" | "stopped">, plan: { done: number; total: number; status: string }, out: string): string {
  const count = `${plan.done} of ${plan.total}`;
  // (Without the word it could be the step it was at.)
  return plan.done === plan.total ? line(plan.status || "Done", count, took(f), out) : line(went(f), `${count} done`, out);
}
