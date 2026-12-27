// What a chat is doing: the one place that decides it, for its row in the list, its tab, its
// window and the phone (components/StateLine.tsx draws it). In this order: what was pressed for it and
// waits for the network, what it needs from the person, a message to it that did not get out, what it does, what it waits for, what goes on without
// it in the background, why it stopped, what came out that nobody has seen.
// The words come with the chat itself (SessionInfo.now, crates/core/src/engine/chat_now.rs): right
// also for a chat this device never opened, and never a command, a search, an address or an ID.
import { createComputed, createMemo, createSignal, onCleanup } from "solid-js";
import type { SessionInfo } from "../proto/SessionInfo";
import { clock, second } from "./sharedClock";
import { seenHere, unseenChat } from "./inboxState";
import { chatInfo, needsYou, state, type SessionState } from "./store";
import { fmtDuration } from "./util";
import { whenIn } from "./when";
import { onScreen } from "./workspace";

export interface ChatState {
  /** `goal`: it rests, and this is how the goal stands that the person set. */
  kind: "needs" | "working" | "waiting" | "stopped" | "done" | "goal";
  words: string;
  /** What goes with them: "and 1 more", the step its plan is at ("4 of 7"), until when or why it waits, what helps, "in the background". */
  more?: string;
  /** Since when (ms), and at work since when it does just that. */
  since?: number | null;
}

/** The same line where nothing needs a sign: a quiet one. */
export type StateSaid = Omit<ChatState, "kind"> & Partial<Pick<ChatState, "kind">>;
type Doing = Pick<ChatState, "words" | "since">;
/**
 * What the turn's own line says of a chat that is open here, the same for its header, its tab and its row. It is written
 * in lib/turnState.ts, which comes with the first chat that is opened.
 */
const [line, setLine] = createSignal<(id: string) => Doing | null | undefined>(() => undefined);
export { setLine };

/** What was pressed without a network and is done when that is back (lib/outbox.ts), by chat: "Stop waits for the network". */
export const [kept, setKept] = createSignal<Record<string, string>>({});

/** What this device knows beside the chat's own words. */
interface Here {
  /** What was pressed here and waits for the network. */
  kept?: string;
  /** It waits for the person, as an older server tells it. */
  asks?: boolean;
  /** Its answer is on no screen yet, on any device (as an older server's notifications tell it). */
  unseen?: boolean;
  /** How it ended is no news any more: the person was in it. */
  seen?: boolean;
  /** For its own window, where what came out can be read. */
  inside?: boolean;
  /** What it does, where it is open here. */
  doing?: () => Doing | null | undefined;
  /** What was written here did not get out: the server turned it down, or it still waits. */
  unsent?: "refused" | "waits";
  /** Since when it works, as an older server doesn't say. */
  began?: number | null;
  /** Since when it has the status it has: how long it shortens its history is not how long it works. */
  status?: number;
}

const atWork = (info: SessionInfo) => /^(running|awaiting_approval|compacting)$/.test(info.status);

/**
 * What of its own it waits for, in the same words in the lists and in its turn's line (lib/turnState.ts). One that rests
 * says that it goes on by itself, and when it looks again. `still`: nothing goes on for it meanwhile (its model doesn't
 * answer), so for how long it has worked is not the question. `helpers`: they do.
 */
export function waitOf(info: SessionInfo, t: number) {
  const now = info.now, model = atWork(info) && (info.local_model_wait || info.waiting);
  const said = now?.waits || model;
  if (!said) return;
  // How often a model was asked says nothing to the person: that it is asked again does.
  const [, words, why] = /^(Waiting for the local model): (.+)$/.exec(said) ?? [said, said.replace(/ \(\d+ of \d+\)$/, "")];
  const helpers = /\d helpers?\b/.test(words), rests = !atWork(info) && !info.helper_queued && !helpers, at = now?.until ? whenIn(now.until, true, t) : undefined;
  return { words, why: why ?? (rests ? "goes on by itself" : undefined), until: at && (rests ? `looks again ${/^\d/.test(at) ? "at " : ""}${at}` : `until ${at}`), still: !!model || !!info.helper_queued, helpers };
}

/** A step's words stay until the next one, and so long (ms) into what the agent thinks after it. */
export const HOLD = 3000;

/** (It has no clock: how long an answer is being written says nothing.) */
export const WRITES = "Writing a reply";

/** What a chat does: as its own line has it where it is open here, else as its server says it. */
function doing(info: SessionInfo, here: Here, t: number): Doing {
  const own = here.doing?.(), now = info.now ?? {}, over = now.step_over;
  if (own) return own;
  if (over) return t - over < HOLD ? { words: now.doing!, since: undefined } : { words: "Thinking", since: over };
  return { words: now.doing || "Working", since: info.status === "compacting" ? here.status : now.step_since ?? (now.doing === WRITES ? undefined : now.since ?? here.began) };
}

/** Commands that go on while no turn waits for them: what it does if it is one, else how many. An older server says only that. */
export function inBackground({ commands: all = [], background_jobs }: Pick<SessionInfo, "commands" | "background_jobs">): ChatState | undefined {
  const n = all.length || background_jobs;
  if (!n) return;
  const runs = all.filter((c) => !c.waits), what = n === 1 && all[0]?.what, many = n === 1 ? "1 command" : `${n} commands`;
  // (No processor is free for it yet.)
  if (all.length && !runs.length) return { kind: "waiting", words: what || many, more: "waiting for its turn" };
  return { kind: "working", words: what || `${many} in the background`, more: what ? "in the background" : undefined, since: runs[0]?.since };
}

/** Nothing to say (it rests, and what came out was seen): undefined. */
export function stateOf(info: SessionInfo, here: Here, t: number): ChatState | undefined {
  if (here.kept) return { kind: "waiting", words: here.kept };
  const now = info.now ?? {};
  const needs = now.needs ?? [];
  if (needs.length) return { kind: "needs", words: needs[0].what, more: needs.length > 1 ? `and ${needs.length - 1} more` : undefined, since: needs[0].since };
  // (An older server doesn't say for what, and what a helper needs stands on the chat it works for.)
  if (here.asks && (!info.now || info.kind === "subagent")) return { kind: "needs", words: "Waiting for your answer" };
  // (Nobody knows whether one that got no answer arrived: the list says no more than the message itself.)
  if (here.unsent) return here.unsent === "refused" ? { kind: "stopped", words: "Message not sent" } : { kind: "waiting", words: "Message waits for the network" };
  const busy = atWork(info), wait = waitOf(info, t);
  // Helpers at work are work.
  if (wait && / working$/.test(wait.words)) return { kind: "working", words: wait.words, since: now.step_since ?? now.since };
  // Until when is worth more than since when: never both.
  if (wait) return { kind: "waiting", words: wait.words, more: wait.until ?? wait.why, since: wait.until || wait.still ? undefined : now.since ?? (busy ? undefined : info.updated_at) };
  if (busy) return { kind: "working", ...doing(info, here, t), more: now.far && `${now.far[0]} of ${now.far[1]}` };
  const on = inBackground(info);
  if (on) return on;
  const why = now.stopped || (info.status === "error" && "Stopped with an error");
  // One that was seen and left alone is no news after a week.
  if (why && (here.unseen || t - info.updated_at < 7 * 86_400_000)) {
    return { kind: "stopped", words: why, more: !now.until ? now.helps : now.until > t ? `resets ${whenIn(now.until, true, t)}` : "Try again", since: info.updated_at };
  }
  // How it ended is news until the person was in it.
  const done = here.seen ? undefined : now.done, news = !!done || !!here.unseen, since = done?.at ?? info.updated_at;
  const goal = now.goal, steps = goal?.steps, age = t - info.updated_at;
  // How a command went that ended after its turn. In its window also when it is no news, until it works again.
  if (now.ended && (news || (here.inside && !goal))) return { kind: "done", words: now.ended, since };
  // The goal the person set says more than its last words.
  if (goal && (news || age < (goal.reached ? 1 : 7) * 86_400_000)) {
    return { kind: news ? "done" : "goal", words: goal.reached ? "Goal reached" : "Goal not reached yet", more: goal.reached || !steps ? undefined : `${steps[0]} of ${steps[1]}`, since };
  }
  // A plan it left open says so. Else what came out, or how long it took.
  if (done?.far) return { kind: "done", words: `${done.far[0]} of ${done.far[1]} done, stopped`, since };
  if (done ? here.inside || !info.preview : news && !info.preview) return { kind: "done", words: "Done", more: done && fmtDuration(done.took), since };
  if (news) return { kind: "done", words: info.preview, since };
}

/** How long ago in few signs ("12m", "1h 5m", "3d"). Nothing in the first minute. */
export function howLong(since: number | null | undefined, t: number): string {
  const m = since ? Math.floor((t - since) / 60_000) : 0;
  return m < 1 ? "" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${Math.floor(m / 1440)}d`;
}

/** For how long: what works by the second, the rest by the minute. */
export const lasts = (s: StateSaid): string =>
  s.kind !== "working" ? howLong(s.since, clock()) : s.since && second() - s.since >= 1000 ? fmtDuration(second() - s.since) : "";

/** What goes with the words carries their sentence on ("… and 1 more", "… until 3:00 PM"), or stands apart from them. */
export const goesOn = (s: StateSaid) => /^(and|until|in) /.test(s.more ?? "");

const HEAD = { needs: "Needs you", working: "Working", waiting: "", stopped: "Stopped", done: "New answer", goal: "" };
/** The line as text, for labels and tooltips, where no sign tells what kind it is. */
export function stateWords(s: ChatState | undefined): string {
  const text = s ? [s.words, s.more].filter(Boolean).join(goesOn(s) ? " " : ", ") : "";
  return !s || s.words === "Done" || text.startsWith(HEAD[s.kind]) ? text : `${HEAD[s.kind]}: ${text}`;
}

const unsent = (s: SessionState) => s.pending.some((p) => p.refused) ? "refused" : s.pending.some((p) => p.waits && !p.sent) ? "waits" : undefined;

/** What this chat is doing now. In its own `window` a message that did not get out says so itself, where it stands. */
export function chatState(id: string | null | undefined, window = false): ChatState | undefined {
  // (One in the archive has no more here than its facts, until it is opened.)
  const s = id ? state.sessions[id] : undefined, info = chatInfo(id);
  return info && stateOf(info, { kept: kept()[info.id], asks: needsYou(id), unsent: window || !s ? undefined : unsent(s), unseen: !window && unseenChat(info.id) && !onScreen(info.id), seen: seenHere(info), inside: window, doing: () => line()(info.id), began: s?.turnStart, status: s?.statusSince },
    info.now?.step_over ? second() : clock());
}

/**
 * The same for its own window. When it rests, its last words stay for a moment: one turn often follows the other, and
 * nothing in the window may come and go for that.
 */
export function windowState(id: () => string | undefined) {
  const now = createMemo(() => chatState(id(), true));
  const [said, say] = createSignal<ChatState>();
  let of: string | undefined;
  createComputed(() => {
    const s = now(), chat = id();
    if (s || chat !== of || !state.sessions[chat!]) { of = chat; say(s); return; }
    const timer = setTimeout(() => say(), 300);
    onCleanup(() => clearTimeout(timer));
  });
  return said;
}
