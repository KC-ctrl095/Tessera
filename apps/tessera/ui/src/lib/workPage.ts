// What a turn at work and an opened one keep on the page: the line first, the plan with it, what was said for
// the reader below. Kept apart from the components so the choice can be tested by itself.
import { setsGoal } from "./images";
import { goalShown, goalStatus, lastLedgerChange, type GoalStatus } from "./goal";
import type { Entry } from "../proto/Entry";
import type { TaskLedger } from "../proto/TaskLedger";
import { createSignal, untrack, type Signal } from "solid-js";
import { planTrail } from "./planTrail";
import type { SessionState } from "./store";
import { quietTool, isAnswerBookkeeping, toolPresentation } from "./tools";
import { foldAt, halted, itemSeq, type WorkRow, answerParts, progressReport, isSaid, isWorkLeadIn, type FoldItem, type Item } from "./transcript";

// A goal can arrive before any actions, or still be open when the agent pauses without a
// call. Give it a place immediately before that answer, never below its footer.
function withGoal(page: Item[], task: TaskLedger | undefined, running: boolean, entries: () => readonly Entry[], adopt: boolean) {
  const g = goalStatus(task, running, entries);
  if (!g) return { items: page };
  const last = page.findLastIndex(it => it.k === "user" || it.k === "authored");
  // A goal belongs to the turn that last changed it. A plan stopped half way does not attach itself
  // to the answer of the next, unrelated question; taken up again, it is the newest turn's from the
  // moment that turn changes it (or the person asks for it by name: `adopt`).
  const asked = page[last] as Extract<Item, { k: "user" | "authored" }> | undefined;
  // A message that set it started its turn. Until there is more to it than its words, the message says it all.
  const sets = !!asked && setsGoal(asked.entry.content);
  if (sets && g.phase === "set" && !adopt) return { items: page };
  // Equal timestamps cannot order two turns. Sequence can, but only when
  // the changing entry is loaded. An unknown owner is not the latest one.
  const timed = !!g.updatedAt && g.updatedAt !== asked?.entry.ts;
  const changed = !timed && !adopt ? lastLedgerChange(entries()) : -1;
  const mine = goalShown(g) && (adopt || sets || (timed ? !asked || g.updatedAt > asked.entry.ts : changed > (asked?.entry.seq ?? -1)));
  const home = mine
    ? page.findLast((it, i) => it.k === "fold" && i > last)
    : page.find((it, i) => it.k === "fold" && i < last && (timed ? it.at >= g.updatedAt : it.from <= changed && changed <= it.to));
  if (home) return { items: page, goal: g, home: home.key };
  // Older ledgers can predate the loaded history. A still-active plan needs
  // its own line at the end, not the last unrelated turn's work or timer.
  if (!mine && g.phase === "done") return { items: page };
  let i = mine ? last + 1 : page.length;
  while (page[i]?.k === "speaker" || page[i]?.k === "goal") i++;
  const key = mine ? `fold:${page[last]?.key ?? "goal"}` : "current-plan";
  const fold: FoldItem = { k: "fold", key, ms: 0, at: g.updatedAt, body: [], shown: [], from: 0, to: 0, live: (mine && running) || undefined };
  return { items: [...page.slice(0, i), fold, ...page.slice(i)], home: key, goal: g };
}

export interface WorkLayout {
  items: Item[];
  goal?: GoalStatus;
  /** The fold the goal is shown with. */
  home?: string;
  /** The last thing the turn at work said for the reader before it went on working (its key): what it writes next stands under that. */
  after?: string;
}
/**
 * The page with the plan in its place, and with what the turn at work (`live`: its key) has said for the reader so
 * far: the same choice the saved turn makes once it has ended (`answerParts`), so that nothing changes then.
 * (It can have ended meanwhile, with a reader who is not to lose what they read: `kept` below.)
 */
export function workPage(page: Item[], task: TaskLedger | undefined, running: boolean, entries: () => readonly Entry[], live?: string, adopt = false): WorkLayout {
  const layout: WorkLayout = withGoal(page, task, running, entries, adopt);
  if (!live) return layout;
  const i = layout.items.findLastIndex(it => it.key === live);
  const fold = layout.items[i];
  if (fold?.k !== "fold") return layout;
  // Its last message ended without a call: that is the answer, chosen as it will be when the turn has ended.
  const answer = new Set<string>();
  if (entries().findLast(e => e.kind === "assistant")?.stop === "stop") for (const p of answerParts(entries())) answer.add(`${p.seq}:${p.index}`);
  const pinned = new Set(fold.shown);
  const prose = (it: Item) => {
    if (it.k !== "narr" && it.k !== "text") return false;
    if (answer.has(`${it.entry.seq}:${it.key.split(":").at(-1)}`)) return true;
    // The same reply repeated by a verification is history, not a second report.
    if (it.k === "text" && (isWorkLeadIn(it.text) || fold.body.some(other => other !== it && other.k === "text" && other.entry.seq < it.entry.seq && other.text === it.text))) return false;
    return isSaid(it);
  };
  const shown = fold.body.filter(it => pinned.has(it) || prose(it));
  let said = "", after = "";
  for (const row of fold.body) for (const it of row.k === "steps" ? row.items : [row]) {
    if (prose(it)) said = it.key;
    else if ("call" in it && !isAnswerBookkeeping(it.call.name)) after = said;
  }
  if (shown.length === fold.shown.length) return { ...layout, after };
  const items = layout.items.slice();
  items.splice(i, 1 + fold.shown.length, { ...fold, shown }, ...shown);
  return { ...layout, items, after };
}

/**
 * Whether the turn at work has something its line stands for: a plan (`home`: the turn the goal is shown with), a
 * thought, a step, a note between steps. What it said for the reader or made for them is on the page itself, and
 * quiet bookkeeping leaves no line once the turn has ended.
 */
export function begun(fold: FoldItem, session: SessionState, home?: string): boolean {
  const shown = new Set(fold.shown);
  return home === fold.key ||
    fold.body.flatMap(row => row.k === "steps" ? row.items : [row]).some(it => !shown.has(it) && it.k !== "turn" && it.k !== "text" && (it.k !== "tool" || seen(fold, session, it))) ||
    !!session.streaming?.content.some(p => p && (p.type === "thinking" ? p.text.trim() : p.type === "tool_call" && works(p))) ||
    planTrail(fold, undefined, { result: id => session.results[id] }).steps.length > 0;
}
/** A call being written that is a step, not something handed over (its card is on the page, or will be) or bookkeeping. */
export const works = (call: { name: string; arguments: unknown }) =>
  !!call.name && !/^(?:mcp__tessera__)?(?:share_file|whiteboard|note|save_secret)$/.test(call.name) && !toolPresentation(call.name, call.arguments).housekeeping;
/** Bookkeeping that will be quiet once it is done makes no row for the moment it runs either. */
function seen(fold: FoldItem, session: SessionState, item: Extract<Item, { k: "tool" }>): boolean {
  const { name, id, arguments: args } = item.call, result = session.results[id];
  return result || !fold.live ? !quietTool(name, args, result) : !toolPresentation(name, args).housekeeping;
}

/** Rows of the page that are no item of the history: what is further back or further on (`next` of them a tap), and that the agent is at work. */
export type Detail = { earlier: number; next: number; show: () => void } | { more: number; next: number; show: () => void } | { now: true };
/** What a row of a turn's work is: something said in an opened turn, a step of it, or (closed) the agent's latest words, a report on the way. */
export type Told = "said" | "step" | "note" | "report";
/** How many rows of an opened finished turn are shown at first: it is read from its beginning. */
const FINISHED = 60;
/** How many more one tap brings in: several hundred at once would hold up the page. */
const PORTION = 120;
/** That few more are not worth a tap. */
const FEW = 3;
/** Rows around a place found by a search. */
const NEAR = 10;
/** The fewest rows a turn at work opens with, however little room there is under its line. */
const LEAST = 4;

/**
 * The turn's rows: its line first, then what stays on the page. Closed, a turn at work ends with the agent's
 * latest words, where the answer will stand; opened, everything it said and did follows the line in the order in
 * which it happened, one row each. Only the reader opens and closes it. (`kept`: a finished one that still shows
 * what it said on the way.) Run on an entry, ledger or disclosure change, never on a token or output chunk.
 */
export class WorkList {
  /** The turn ended with an answer, not only with a report on the way. */
  static answered(fold: FoldItem): boolean {
    return !fold.live && !fold.stopped && !fold.shown.some(it => halted(it) || it.k === "stop" || (it.k === "notice" && it.entry.level === "error")) &&
      fold.shown.some(it => (it.k === "text" || it.k === "narr") && !progressReport(it.text));
  }

  private keys = new Map<string, WorkRow>();
  /**
   * The row each opened turn's list begins with (it was opened at work, at its end) or ends with (it had
   * finished, and is read from its beginning); none: all of it. Kept while it is open: a row on the page never leaves it.
   */
  private cut = new Map<string, { from?: string; to?: string }>();
  private asked = createSignal(0);
  private revealed?: number;
  /** Leaves `n` more of the first rows of the opened turn `key` (at least as many as are worth a tap, and never the last few) to a tap further back. False: there are none to leave. */
  shorter: (key: string, n: number) => boolean = () => false;

  /**
   * A turn whose beginning isn't loaded is named by where its loaded part starts (lib/transcript.ts `foldTurns`).
   * Once more of it arrives, what was open stays open under its new name.
   */
  rename(items: readonly Item[], [get, set]: Signal<ReadonlySet<string>>) {
    const open = untrack(get);
    const now = new Set<string>();
    for (const key of open) {
      const [, what = "", name, seq] = /^(plan:|shut:)?(fold:@(\d+))$/.exec(key) ?? [];
      const to = seq && foldAt(items, +seq)?.key;
      now.add(to ? what + to : key);
      const cut = to && to !== name && this.cut.get(name);
      if (cut) {
        this.cut.delete(name);
        this.cut.set(to, cut);
      }
    }
    if ([...now].some(key => !open.has(key))) set(now);
  }

  draw(layout: WorkLayout, session: SessionState, open: (key: string) => boolean, fits: (key: string) => number, begun: () => boolean, reveal?: number, kept?: string) {
    const rows: (Item | WorkRow)[] = [];
    const details = new Map<string, Detail>();
    const told = new Map<string, Told>();
    this.asked[0]();
    const shown = new Set<Item>();
    const opened = new Set<string>();
    for (const fold of layout.items) {
      if (shown.has(fold)) continue;
      if (fold.k !== "fold" || (!fold.live && !open(fold.key) && fold.key !== kept)) { rows.push(fold); continue; }
      for (const item of fold.shown) shown.add(item);
      const expanded = open(fold.key);
      const add = (key: string, detail: Detail) => {
        let row = this.keys.get(key);
        if (!row) this.keys.set(key, row = { k: "work", key, seq: fold.from });
        details.set(key, detail);
        rows.push(row);
      };
      const own = (item: Item) => !shown.has(item);
      const visible = (item: Item) => item.k === "orphan" ? !quietTool(item.entry.tool, {}, item.entry)
        : item.k === "tool" ? seen(fold, session, item) : !(fold.stopped && halted(item)) && !repeated(item);
      const body = fold.body.flatMap(row => row.k === "steps" ? row.items : [row]);
      // A helper is listed once: under the step that started it, with what came out. Its report has no second row then.
      const listed = new Set(!expanded ? [] : body.flatMap(it => it.k === "tool" ? ((session.results[it.call.id]?.details as { subagents?: { session_id?: string }[] } | undefined)?.subagents ?? []).map(c => c?.session_id) : []));
      const repeated = (item: Item) => item.k === "report" ? listed.has(item.childId) : item.k === "reports" && item.items.every(r => listed.has(r.childId));
      const last = body.findLastIndex(it => it.k === "tool" && !isAnswerBookkeeping(it.call.name));
      const said = (item: Item): item is Extract<Item, { k: "text" | "narr" }> => item.k === "text" || item.k === "narr";
      // The list: everything that was done and everything that was said on the way, so whatever is left out of it is
      // left out in order. What was made for the reader and the answer are on the page either way.
      const work = expanded ? body.flatMap((it, i) => visible(it) && (own(it) || (said(it) && i < last)) ? [i] : []) : [];
      let first = 0, end = work.length;
      /** Show the rows from `a` to before `b`. */
      const keep = (a: number, b: number) => {
        first = a > FEW ? a : 0;
        end = work.length - b > FEW ? b : work.length;
        this.cut.set(fold.key, { from: first ? body[work[first]].key : undefined, to: end < work.length ? body[work[end - 1]].key : undefined });
      };
      if (expanded) {
        opened.add(fold.key);
        const cut = this.cut.get(fold.key);
        // A search opens the turn at the place it found, once.
        const found = reveal === undefined || this.revealed === reveal ? -1 : work.findIndex(i => itemSeq(body[i]) === reveal);
        if (found >= 0) this.revealed = reveal;
        if (!cut) {
          // At work it opens with what there is room for under its line (`shorter` for rows of several lines): what is
          // going on now is seen at once, and nothing moves for it.
          if (fold.live) keep(Math.min(work.length - Math.max(LEAST, fits(fold.key)), found < 0 ? work.length : found - NEAR), work.length);
          else {
            const from = found < FINISHED - NEAR ? 0 : found - NEAR;
            keep(from, from + FINISHED);
          }
        } else if (fold.live && cut.to) {
          // At work again (a helper's report woke it): what it does now is in the list, whatever that showed before.
          keep(0, work.length);
        } else {
          // By its place in the turn: the row a cut names can go quiet, or become part of the answer.
          const at = (key?: string) => key ? body.findIndex(it => it.key === key) : -1;
          const from = at(cut.from), to = at(cut.to);
          first = work.filter(i => i < from).length;
          if (to >= 0) end = work.filter(i => i <= to).length;
          if (found >= 0 && (found < first || found >= end)) keep(Math.min(first, found - NEAR), Math.max(end, found + NEAR));
        }
      }
      const show = (a: number, b: number) => () => { keep(a, b); this.asked[1](n => n + 1); };
      if (expanded) this.shorter = (key, n) => {
        const from = Math.max(Math.min(first + n, end - LEAST), FEW + 1);
        if (key !== fold.key || from <= first || end - from < LEAST) return false;
        show(from, end)();
        return true;
      };
      const next = (n: number) => n > PORTION + FEW ? PORTION : n;
      const hidden = new Set([...work.slice(0, first), ...work.slice(end)]);
      rows.push(fold);
      for (let i = 0; i <= body.length; i++) {
        if (first && i === work[first - 1] + 1) add(`${fold.key}:earlier`, { earlier: first, next: next(first), show: show(first - next(first), end) });
        if (i === work[end]) add(`${fold.key}:more`, { more: work.length - end, next: next(work.length - end), show: show(first, end + next(work.length - end)) });
        const item = body[i];
        if (!item) break;
        if (hidden.has(i) || repeated(item) || (own(item) && !(expanded && visible(item)))) continue;
        // A labelled report stays on the page until the turn has ended, and looks like the words on the way to the answer.
        if (!said(item)) own(item) && told.set(item.key, "step");
        else if (expanded ? own(item) || i < last : progressReport(item.text)) told.set(item.key, expanded ? "said" : "report");
        rows.push(item);
      }
      if (!fold.live) continue;
      const words = expanded ? undefined : body.findLast(said);
      // (Not an answer that a check only made it say again.)
      if (words && own(words) && words.text.trim() && !fold.shown.some(it => said(it) && it.text === words.text)) {
        told.set(words.key, "note");
        rows.push(words);
      }
      if (!begun()) add(`${fold.key}:now`, { now: true });
    }
    // A turn that was closed opens anew.
    for (const key of this.cut.keys()) if (!opened.has(key)) this.cut.delete(key);
    for (const key of this.keys.keys()) if (!details.has(key)) this.keys.delete(key);
    return { rows, details, told };
  }
}
