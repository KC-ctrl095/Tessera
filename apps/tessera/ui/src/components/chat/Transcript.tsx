import { For, Show, Suspense, lazy, createComputed, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack, type JSX } from "solid-js";
import { unwrap } from "solid-js/store";
import { Dynamic } from "solid-js/web";
import { goesFrom } from "../../lib/editing";
import { inChat, isBotDm, isBusy, isRoom, pendingAsks, plainText, type SessionState } from "../../lib/store";
import { typedText } from "../../lib/images";
import { isQuestion } from "../../lib/boards";
import { VisualPlacement } from "../../lib/visuals";
import { placedPart } from "../../lib/mdstream";
import type { ApprovalRequest } from "../../proto/ApprovalRequest";
import type { LearnedItem } from "../../proto/LearnedItem";
import type { SharedFile as SharedFileInfo } from "../../proto/SharedFile";
import { fileMeta } from "../../lib/files";
import { NEEDS_GUARD, ToolDurationIndex, makesTask } from "../../lib/tools";
import { CUT_OFF, WOKE, TranscriptDeriver, LiveRows, RowBoxes, continuesThinking, drawSteps, foldAt, visibleProse, isSaid, itemSeq, openLogins, progressReport, quietCheckOpen, startsTurn, thinkingRun, turnText, type FoldItem, type FoldRow, type LiveParts, type LiveRow, type Row } from "../../lib/transcript";
import { possibleCheckAck } from "../../lib/completion";
import { chatReading, jumpTarget, offlineLate, toastError } from "../../lib/ui";
import { prefs } from "../../lib/prefs";
import { replyId, returnLabel } from "../../lib/viewState";
import { sameActivity, turnAnnouncement, turnEnding, type TurnState } from "../../lib/activity";
import { afterMotion } from "../../lib/motion";
import { reducedMotion } from "../../lib/util";
import { onDemand } from "../../lib/onDemand";
import { Icon } from "../icons";
import { usePane } from "../PaneContext";
import { AssistantText, AuthoredMessage, CompactionDivider, GoalNote, HarnessNote, LearnedNotice, NoticeLine, Speaker, StopLine, TurnFooter, UserMessage, learnedItems } from "./Messages";
import { Made, filePart, fileSlot } from "./FileSlot";
import { ReportsSlot } from "./SubagentGate";
import { DurationContext, StepsGroup, Thought, ToolCard, toolView } from "./ToolCard";
import { BoardCallCard, ChatAsks } from "../board/BoardCard";
import { onPaneAction } from "../../lib/bus";
import { wentTo } from "../../lib/workspace";
import { focusCard, needsYouFor } from "../../lib/needs";
import { chatState, windowState } from "../../lib/chatState";
import { answersHere, readerAway, saysState } from "../../lib/told";
import { stepNames, type Activity } from "../../lib/turnState";
import { marksReader, saidByMarks, sameMarks, savedSecrets, type Mark } from "../../lib/marks";
import { TurnFold, TurnLine } from "./TurnFold";
import { PartError } from "../PartError";
import { transcriptScroll, type Reply, type TranscriptScroll } from "./TranscriptScroll";


/** Draws a turn at work and an opened one. Fetched once the app has settled (App.tsx): the first line pressed finds it. */
export const workPart = () => import("./LiveNotes");
export const notesPart = onDemand(workPart);
/** Messages on their way. Fetched as early: without a network it is too late. */
export const unreadPart = onDemand(() => import("./Unread"));
const approvalPart = onDemand(() => import("./Approval"), "Approval");
const loginPart = onDemand(() => import("./SecretEntry"));
const secretPart = onDemand(() => import("./SecretNotice"));
/** Earlier messages, jumps, and what holds a reader's place. */
const historyPart = onDemand(() => import("./TranscriptHistory"), "TranscriptHistory");

const ChatFind = lazy(() => import("./ChatFind"));

/** Items rendered at first; "Show earlier" adds more. */
const PAGE = 60;
/** The newest items never skip rendering (see `.item.settled` in chat.css). */
const TAIL = 8;
const isAsk = (it: Row) => it.k === "user" || it.k === "authored";

interface Folds {
  detail: (key: string) => import("../../lib/workPage").Detail | undefined;
  /** What a row of a turn's work is (lib/workPage.ts `Told`). */
  told: (key?: string) => import("../../lib/workPage").Told | undefined;
  /** The same for a text being written: it may still be a note between two steps. */
  noting: (index: number) => import("../../lib/workPage").Told | undefined;
  open: (key: string) => boolean;
  toggle: (key: string) => void;
  /** The reader's own press on a turn's line. */
  press: (key: string) => void;
  activity: () => Activity | undefined;
  /** The turn at work has something its line stands for. */
  begun: () => boolean;
  watched: (key: string) => boolean;
  kept: (key: string) => boolean;
  writing: () => boolean;
  /** Words are being written where the agent's latest ones stood. */
  replaced: () => boolean;
  goal: (key: string) => import("../../lib/goal").GoalStatus | undefined;
  /** The notice of the failure the chat stopped at (its place in the history): what helps stands by it. */
  failed: () => number | undefined;
  /** This notice stands under the line of a turn that a restart ended, which says so. */
  cut: (seq: number) => boolean;
  foreground: () => boolean;
  /** What stands under a message of the user's: whether the agent has read it. */
  read: (it: Extract<Row, { k: "user" }>) => string | undefined;
  /** What a name in message `id` of the user's stands for: a password that was taken out of it. */
  mark: (name: string, id?: string, text?: () => string) => Mark | undefined;
}

export interface FollowHandle {
  /** The keys scroll it. */
  focus: () => void;
}

/**
 * The conversation, following its tail while the reader is at the bottom. How it scrolls is
 * ./TranscriptScroll.ts; who decides where the page is, lib/viewState.ts.
 */
export function Transcript(props: {
  session: SessionState;
  paneId: string;
  handle?: (h: FollowHandle) => void;
}) {
  const s = () => props.session;
  /** How often it was asked for since it is there. */
  const [finding, setFinding] = createSignal(0);
  const pane = usePane();
  const cache = new TranscriptDeriver();
  const busy = () => isBusy(s().info) || !!s().streaming;
  const running = () => busy() && !ahead();
  /** The agent is visibly working (the composer's status line is up). */
  const live = () => isBusy(s().info) || (!!s().streaming && !s().streaming!.ended);
  const channel = () => s().info.kind === "channel";
  const speakers = () => channel() || !!s().info.bot_id;
  // Stored entries change only on history events, not token deltas. Track that boundary once:
  // scanning thousands of reactive entry/part properties otherwise creates and cleans up tens
  // of thousands of subscriptions per append, even though only PAGE rows are mounted.
  const entries = createMemo(() => {
    s().entriesVersion;
    const all = s().entries;
    all.length;
    return unwrap(all);
  }, undefined, { equals: false });
  /** The last entry when nothing was at work here: what a turn had said by then is read, whatever takes it up again. */
  const rested = createMemo<number>((was) => busy() ? was : entries().at(-1)?.seq ?? 0, 0);
  /** What it is at is the message sent from here just now, whose place in the chat is still on its way (a photo comes back
   *  whole, over a slow line long after the word that it works). Until then the turn before it rests. (Once it writes, it is
   *  at something else: a turn can go on without a new message, and this one is said to it meanwhile.) */
  const ahead = createMemo(() => busy() && !s().streaming?.content.length && (entries().at(-1)?.seq ?? 0) <= rested() && s().pending.some((p) => p.going || p.sent));
  // Without the part that draws a turn at work its answer would be gone: one taken up again (a helper's report, a
  // check) stays as it was at rest until that is here.
  const atWork = createMemo(() => running() && (!!notesPart.get() || !!notesPart.error() || (entries().findLast(startsTurn)?.seq ?? 0) >= rested()));
  const items = createMemo(() =>
    cache.derive(entries(), atWork(), {
      speakers: speakers(),
      defaultAuthor: channel() ? undefined : s().info.bot_id,
      collapseAll: channel(),
      // Nobody types into a bot DM: an older message without an author came from one of the user's chats.
      userAuthor: isBotDm(s().info) ? "chat:" : undefined,
      fold: !channel(),
      // Long turns start before the newest page: their rest folds too.
      headless: s().hasOlderHistory,
    }, s().entriesVersion),
  );
  // Where the chat draws each visual (lib/visualPlaces.ts), known once the part that draws them is here.
  const visuals = {
    board: (id: string) => placedPart.get()?.boardForBlock(s(), id),
    place: (key: string) => placedPart.get()?.placesOf(s())().get(key),
    show: (el: HTMLElement) => follow.showFigure(el),
    hand: () => follow.hand(),
    resized: (el: HTMLElement) => follow.resized(el),
  };
  const opened = () => chatReading(s()).opened;
  /** Where all work is open a turn is noted when it is closed: what they chose for it with the other settings stays theirs. */
  const noted = (key: string) => prefs.work === "open" && key.startsWith("fold:") ? `shut:${key}` : key;
  let scroller: HTMLElement | undefined;
  let content!: HTMLElement;
  const [foreground, setForeground] = createSignal(false);
  const [revealed, setRevealed] = createSignal<number>();
  const folds: Folds = {
    detail: key => flat()?.details.get(key),
    told: key => flat()?.told.get(key!),
    noting: index => {
      const p = liveParts().parts.find(p => p.index === index);
      return p?.report || p?.note ? folds.open(liveFold()?.key ?? "") ? "said" : p.report ? "report" : "note" : undefined;
    },
    open: (key) => opened()[0]().has(noted(key)) === (noted(key) === key),
    toggle: (key) => {
      const [get, set] = opened();
      const next = new Set(get());
      if (!next.delete(noted(key))) next.add(noted(key));
      set(next);
    },
    press: (key) => {
      folds.toggle(key);
      const reading = chatReading(s());
      if (prefs.work !== "open" && key === items().findLast(it => it.k === "fold")?.key) reading.stays = folds.open(key) && (reading.stays || running());
    },
    activity: () => activity(),
    begun: () => begun(),
    watched: key => watched() === key,
    kept: key => kept() === key,
    writing: () => writing(),
    replaced: () => liveParts().parts.some(p => p.type === "text"),
    goal: key => layout()?.home === key ? layout()?.goal : undefined,
    failed: () => failed(),
    cut: seq => foldAt(items(), seq)?.stopped === "restart",
    foreground,
    read: (it) => {
      if (it.key !== lastAsk() || waiting().length || sending().length) return;
      // Claude Code has it, and has not taken it up yet.
      const unread = s().info.unread?.includes(it.entry.seq);
      if (unread) sent.set(it.entry.client_id!, true);
      return unread ? "Sent" : sent.get(it.entry.client_id!) ? "Read" : undefined;
    },
    mark: (name, id, text) => marks().get(name) ?? unreadPart.get()?.markOf(s().info.id, name, id, text),
  };
  /** Open the folded turn that holds entry `seq` (a search or a link jumps into it). */
  const reveal = (seq: number) => {
    setRevealed(seq);
    const f = foldAt(untrack(items), seq);
    if (f && !folds.open(f.key)) folds.toggle(f.key);
  };
  /** The bot that spoke last (null after a user message). */
  const lastSpeaker = createMemo(() => {
    const all = items();
    for (let i = all.length - 1; i >= 0; i--) {
      const it = all[i];
      if (it.k === "speaker" || it.k === "authored") return it.author;
      if (it.k === "user") return null;
    }
    return null;
  });
  /** The bot about to speak in the reply being streamed (shown above it when it's a new voice). */
  const liveAuthor = () => {
    const st = s().streaming;
    if (!speakers() || !st) return null;
    const a = st.author ?? (channel() ? undefined : s().info.bot_id);
    return a && a !== lastSpeaker() ? a : null;
  };
  const liveFold = createMemo(() => running() ? items().findLast((it): it is FoldItem => it.k === "fold" && !!it.live) : undefined);
  const liveFolded = createMemo(() => !!liveFold());
  createComputed(on(() => liveFold()?.key, key => { if (key && chatReading(s()).stays && !folds.open(key)) folds.toggle(key); }));
  const [limit, setLimit] = createSignal(PAGE);
  // Page the history up to the latest question. Its reply and controls belong to that
  // turn, not to the page budget: saving them must not evict rows above the reader.
  const ask = createMemo(() => items().findLastIndex(isAsk));
  const lastAsk = createMemo(() => items()[ask()]?.key ?? "");
  // Said to the agent and not in the chat's history yet: on its way, or waiting for the agent to read it.
  // Every message this view drew before it had its place there, by ID, and whether the agent was at work.
  const sent = new Map<string, boolean>();
  const waiting = createMemo(() => s().queued.filter((q) => {
    const here = inChat(s().info, q);
    if (here && q.client_id) sent.set(q.client_id, true);
    return here;
  }));
  const sending = createMemo(() => s().pending.filter((p) => {
    if (!sent.has(p.id)) sent.set(p.id, false);
    // What becomes a card (for after this turn, or said in a room at work) is here only as long as it can't go.
    const card = isBusy(s().info) && (p.delivery === "follow_up" || isRoom(s().info));
    return !s().queued.some((q) => q.client_id === p.id) && (!card || p.waits || p.refused);
  }));
  const readMarks = marksReader();
  const marks = createMemo(() => readMarks(entries(), s().entriesVersion, s().queued, s().info.id), undefined, { equals: sameMarks });
  createEffect(() => { if (running() || sending().length) void unreadPart.load(); });
  // Once it is read, the row with Copy and More ends what the agent has said and done before it. It has its place over
  // the message from the start: nothing moves down when it comes.
  const footed = createMemo(() => !!(waiting().length || sending().length) && !!(liveFold()?.body.length ||
    (liveFold() && s().streaming?.content.some(p => p && p.type !== "thinking" && (p.type === "tool_call" || p.text.trim())))));
  // Here before the first question comes: a card appears at once, also with the connection gone slow.
  createEffect(() => { if (running() || s().approvals.length) void approvalPart.load(), stepNames.load(); });
  createEffect(() => { if (sending().length) void secretPart.load(); });
  const failed = createMemo(() => {
    if (running() || s().info.status !== "error" || waiting().length || sending().length) return;
    const e = entries().findLast(e => e.kind !== "notice" || e.level === "error");
    return e?.kind === "notice" ? e.seq : undefined;
  });
  const hidden = () => Math.max(0, (channel() || ask() < 0 ? items().length : ask() + 1) - limit());
  const page = createMemo(() => hidden() ? items().slice(hidden()) : items());
  const task = () => s().info.task;
  createEffect(() => {
    if ((busy() || failed() || task()?.goal || task()?.plan?.length || task()?.done_criteria?.length || opened()[0]().size || s().info.now || s().info.commands?.length || page().some(it => it.k === "tool" || (it.k === "fold" && folds.open(it.key)))) && !notesPart.get()) void notesPart.load();
  });
  const hides = () => prefs.work === "hidden";
  /** The turn seen at work here last: where work is hidden its line stays too, until that is chosen anew or the next turn begins. */
  const watched = createMemo(on([() => liveFold()?.key, hides], ([live, only], was, kept: string | undefined): string | undefined => live ?? (was?.[1] === only ? kept : undefined)));
  const [seenAt, setSeenAt] = createSignal(Infinity);
  /**
   * The turn that ended while its reader was away from the end: its plan and what it had said on the way stay on the
   * page, they may be reading just that. Until they ask something, or leave the chat from its end.
   */
  const kept = createMemo<string | undefined>(on([() => liveFold()?.key, lastAsk, () => pane.visible() || seenAt() < Infinity, hides], (now, was, kept) =>
    !now[0] && was?.[0] ? (seenAt() < Infinity ? was[0] : undefined) : was && now.every((v, i) => v === was[i]) ? kept as string | undefined : undefined));
  // A plan stays with the turn that last changed it. Asked for by name (/goal) while its turn is
  // not on the page, it is shown with the newest turn until the next message.
  const [goalAsked, setGoalAsked] = createSignal<string>();
  const layout = createMemo(() => notesPart.get()?.workPage(page(), task(), running(), entries, liveFold()?.key ?? kept(), goalAsked() === lastAsk()));
  const begun = createMemo(() => {
    const at = layout(), fold = at?.items.findLast((it): it is FoldItem => it.k === "fold" && !!it.live);
    return !!fold && !!notesPart.get()?.begun(fold, s(), at!.home);
  });
  const list = createMemo(() => { const part = notesPart.get(); return part && new part.WorkList(); });
  let fits: TranscriptScroll["fits"] | undefined;
  const flat = createMemo(() => {
    const at = layout(), rows = list();
    if (!at || !rows) return;
    rows.rename(items(), opened());
    return rows.draw(at, s(), folds.open, key => fits?.(key) ?? 0, begun, revealed(), kept());
  });
  // (Worked out again with the same rows in it, it is the same list: `rows` hands a live row to a new one only.)
  const visible = createMemo(() => flat()?.rows ?? page(), undefined, { equals: (a, b) => a.length === b.length && a.every((r, i) => r === b[i]) });
  // The reply being streamed shows as rows after the items; when it's committed, its rows stay
  // and show the committed items (lib/transcript.ts LiveRows): no second render, nothing moves.
  const liveRows = new LiveRows();
  // Tokens change a row's text, not the list's shape. Keep that boundary stable:
  // otherwise every token reconciles all the history the reader has opened.
  // The first words of a turn are most often its answer. Wait a moment before they take the line's place: a
  // call that follows at once makes them a note under it.
  const [ready, setReady] = createSignal<object>();
  const leading = createMemo(() => {
    const st = s().streaming;
    return st && liveFolded() && st.content.some(p => p?.type === "text" && p.text.trim()) ? st : undefined;
  });
  createEffect(() => {
    const st = leading();
    if (!st) return;
    const timer = setTimeout(() => setReady(st), 180);
    onCleanup(() => clearTimeout(timer));
  });
  /** The turn at work has done a step: its next words are more often a note than the answer. */
  const acted = createMemo(() => !!liveFold()?.body.some(it => it.k === "tool" || it.k === "steps" || it.k === "orphan"));
  /** Texts being written that stand by themselves whatever follows, and whether as a labelled report. More words never change that: no need to read them again. */
  const prose = new WeakMap<object, boolean>();
  const liveParts = createMemo<LiveParts>(() => {
    const st = atWork() ? s().streaming : null;
    const parts: LiveParts["parts"] = [];
    // A legacy check buffers only acknowledgement-shaped prefixes; release
    // substantive text as soon as it stops being a possible protocol mark.
    const quiet = !!st && quietCheckOpen(entries());
    // Reasoning and calls being written belong in the running turn's line while it is folded.
    const folded = liveFolded();
    // A reader who opened the running turn sees its reasoning as it streams, under the opened line.
    // After other work it will be inside that work's line, which must not come and go under it.
    const unfolded = folded && folds.open(liveFold()!.key) && visible().at(-1)?.k !== "work";
    if (!st) return { stream: st, speaker: liveAuthor(), parts };
    const f = liveFold();
    const goal = layout()?.home === f?.key ? layout()?.goal : undefined;
    // The first words after a message sent while it worked answer that: they stand right under it from the first letter on.
    const replies = !!f?.asked && st.content.find(p => p && p.type !== "thinking" && (p.type === "tool_call" || p.text.trim()))?.type === "text";
    // A call it goes on to: what it says is a note, unless that hands over what it speaks of. Once it has ended any
    // call tells that more is to come: a turn's last message has none.
    const calls = st.content.filter(p => p?.type === "tool_call");
    const goesOn = calls.some(p => notesPart.get()?.works(p));
    const answers = !goesOn && ((st.ended && !calls.length) || goal?.phase === "done" || (!goal && !acted() && ready() === st));
    st.content.forEach((p, index) => {
      if (!p || st.author === "harness:completion") return;
      let note = false;
      // Appends cannot revoke prose. Stop subscribing to this part's growing
      // text once only its Markdown needs to change.
      if (p.type !== "text" || !prose.has(unwrap(p))) {
        if (quiet && (p.type === "thinking" || (p.type === "tool_call" && p.name === "task") || (p.type === "text" && possibleCheckAck(p.text)))) return;
        if (folded && !(unfolded && p.type === "thinking")) {
          if (p.type !== "text" || !p.text.trim()) return;
          if (replies || visibleProse(p, !!goal?.steps.length)) prose.set(unwrap(p), !replies && progressReport(p.text));
          else if (!answers) {
            if (!goesOn && !acted()) return;
            note = true;
          }
        }
      }
      parts.push({ index, type: p.type, id: p.type === "tool_call" ? p.id : undefined, note, report: prose.get(unwrap(p)) });
    });
    return { stream: st, speaker: liveAuthor(), parts, before: replies ? f!.key : undefined };
  }, { stream: null, speaker: null, parts: [] }, { equals: (a, b) => a.stream === b.stream && a.before === b.before && a.speaker === b.speaker && a.parts.length === b.parts.length && a.parts.every((p, i) => p.index === b.parts[i].index && p.type === b.parts[i].type && p.id === b.parts[i].id && !p.note === !b.parts[i].note && !p.report === !b.parts[i].report) });
  const writing = createMemo(() => {
    const st = s().streaming;
    // An answer in passing is not the end of the work: its line goes on under it.
    // What comes after the words (a call being written) is told by the line again.
    if (st) return !liveFold()?.asked && liveParts().parts.some(p => p.type === "text" && !p.note) && st.content.findLast(p => p && (p.type !== "text" || p.text.trim()))?.type === "text";
    // Between the last delta and idle, don't flash the footer back into view.
    return liveFold()?.body.at(-1)?.k === "text";
  });
  // An update that would move a row that stays (lib/transcript.ts drawSteps) is drawn in steps: the
  // first now, each next one right after it (a microtask), before the next paint.
  const [step, setStep] = createSignal(0);
  let drawn: Row[] = [];
  let later: Row[][] = [];
  let seen: { vis: ReturnType<typeof visible>; now: LiveParts } | null = null;
  const rows = createMemo(() => {
    step();
    const vis = visible();
    const now = liveParts();
    // Clearing the stream can reach us before the same update's committed rows.
    // Only hand off a live row to a new list, never to the list it came after.
    if (seen?.now.stream && !now.stream && seen.vis === vis) return drawn;
    // The next step of an update already worked out (or a late tick: nothing new).
    if (seen?.vis === vis && seen.now === now) {
      if (later.length) drawn = later.shift()!;
    } else {
      seen = { vis, now };
      [drawn, ...later] = drawSteps(drawn, untrack(() => liveRows.merge(vis, now)));
    }
    if (later.length) queueMicrotask(() => setStep((n) => n + 1));
    return drawn;
  });
  // What was read further back stands in boxes (lib/transcript.ts RowBoxes): the browser skips a whole one out of view.
  const inBoxes = new RowBoxes();
  const split = createMemo(() => inBoxes.split(rows()));
  /** From this row on those outside the boxes never skip rendering. */
  const tail = createMemo(() => split().rest.length - TAIL);
  const activity = createMemo(() => liveFolded() ? stepNames.get()?.activityOf(s().info.id) ?? undefined : undefined, undefined, { equals: sameActivity });
  createEffect(() => {
    if (!liveFolded()) return;
    const update = () => setForeground(!document.hidden && pane.visible());
    createEffect(update);
    document.addEventListener("visibilitychange", update);
    onCleanup(() => document.removeEventListener("visibilitychange", update));
  });
  // One at a time, the oldest first, and the same card for as long as it waits: nothing comes or moves
  // under a finger that is about to answer it.
  const waits = createMemo(() => s().approvals[0]?.id);
  const login = createMemo(() => openLogins(entries())[0]);
  /** The card that waits for an answer, of whatever kind. */
  const card = createMemo(() => waits() ?? login() ?? pendingAsks(s().info.id)[0]?.ask!.id);
  // One voice for a screen reader, and only for what changes for the person: the turn now waits for
  // them, or it ended. The action lines are not live regions (they change every second).
  const turnState = createMemo<TurnState>(() => !running() ? "idle" : pendingAsks(s().info.id).length ? "question"
    : s().info.status === "awaiting_approval" || s().approvals.length ? "approval" : "working");
  // A card that waits for the person stands at the page's end. The place kept there is for the row under an
  // answer, which comes only after it.
  const needsThem = () => turnState() === "approval" || turnState() === "question" || !!login();
  const [said, setSaid] = createSignal("");
  createEffect(on(turnState, (to, from) => {
    if (from === undefined) return;
    // Emptied when work starts, so the same words are heard again at the next end.
    setSaid(turnAnnouncement(from, to, to === "idle" ? turnEnding(untrack(entries)) : undefined, untrack(() => needsYouFor(s()))));
  }));
  // A new question already makes the preceding footer historical, not its eventual answer.
  const lastTurnKey = createMemo(() => items().findLast(it => it.k === "turn" || isAsk(it))?.key);

  // Tool durations: measured live when we saw them run, else the time stored with the result, else from timestamps.
  const timings = new ToolDurationIndex();
  const derived = createMemo(() => timings.update(entries(), s().entriesVersion), undefined, { equals: false });
  const durationOf = (id: string) => s().toolMs[id] ?? derived()[id];

  // Count finished answers (one per turn) and messages from other speakers. A work note,
  // progress report, or the reader's own question is not another reply. Paging adds no news.
  const newCount = createMemo(() => {
    let n = 0;
    const since = seenAt();
    if (since === Infinity) return 0;
    const all = items();
    for (let i = all.length - 1; i >= 0 && itemSeq(all[i]) > since; i--) {
      const it = all[i];
      if ((it.k === "authored" && it.author !== WOKE) || (it.k === "turn" && turnText(entries(), it.first, it.entry.seq))) n++;
    }
    return n;
  });

  // ── scrolling (./TranscriptScroll.ts) ─────────────────────────────────
  /** Items mounted after this point settle in with a short animation. */
  let settleNew = false;
  // The words a reading room is made for: what the turn at work writes under its line, or under the last thing it said
  // for the reader before it went on. Its notes stand in one place one after the other, and so does the answer then.
  // (In an opened turn they are rows of its list.)
  const reply = createMemo<Reply | undefined | null>(() => {
    const key = liveFold()?.key;
    if (!key) return;
    // Until the page's layout is there the reply is not known (`null`): one could pass for two.
    const after = layout()?.after;
    if (after === undefined) return null;
    const all = rows();
    let n = 0, first = "";
    // (What answers a message sent into the work is written right above the line.)
    for (let i = (liveParts().before ? all.findLastIndex(r => r.key === key) : all.length) - 1; i >= 0; i--) {
      const r = all[i], it = r.k === "live" ? r.item() : r;
      if (r.k === "foldrow" || isAsk(r) || it?.key === after || (it && "entry" in it && it.entry.seq <= rested())) break;
      const told = it ? folds.told(it.key) : r.k === "live" ? folds.noting(r.index) : undefined;
      if (told === "said") break;
      // Other words are being written in its place.
      if (it && told === "note" && folds.replaced()) continue;
      if (it ? it.k === "text" || it.k === "narr" : r.k === "live" && r.part === "text") { n++; first = r.key; }
      else if (it && (it.k === "tool" || it.k === "thinking")) break;
    }
    return { id: replyId(key, first), after, rows: n };
  }, undefined, { equals: (a, b) => a === b || (!!a && !!b && a.id === b.id && a.after === b.after && a.rows === b.rows) });
  // (It may fail to load: without a network, or after the server was updated. The next time asks anew.)
  const readerHistory = async (failed?: string) => {
    const part = await (untrack(historyPart.error) ? historyPart.retry() : historyPart.load());
    if (!part && failed) toastError(historyPart.error()?.message, failed);
    return part;
  };
  // The turn that is on the page, by what was asked. As its row is drawn, not before: an update is drawn in steps, and
  // between them a message of mine stands in neither of its places.
  const story = createMemo<string>((was) => rows().findLast(isAsk)?.key ?? (ask() < 0 ? "" : was), "");
  const follow = transcriptScroll({
    session: s, items, limit: () => page().length, setLimit, reveal, running, live, story, reply,
    working: () => running() && (!!s().streaming || entries().findLast(e => e.kind === "assistant")?.stop !== "stop"),
    visible: () => pane.visible(), asks: () => !!card(), news: () => newCount() > 0 || !!card(),
    called: () => { const to = wentTo(); return to?.id === s().info.id ? to : undefined; },
    shorter: (key, n) => !!list()?.shorter(key, n),
    history: readerHistory,
    onReading: (reading) => setSeenAt(reading ? untrack(() => s().entries.at(-1)?.seq ?? 0) : Infinity),
  });
  fits = follow.fits;

  onMount(() => {
    // What is already there appears at once; what arrives from now on settles in.
    const entrance = setTimeout(() => (settleNew = true), 400);
    props.handle?.({ focus: () => scroller?.focus({ preventScroll: true }) });
    onCleanup(() => clearTimeout(entrance));
  });

  let alive = true;
  onCleanup(() => { alive = false; });
  onCleanup(onPaneAction(props.paneId, action => {
    if (action === "find") return setFinding(finding() + 1), true;
    // What waits stands at the chat's end: into view, and the keyboard with it.
    if (action === "waiting") {
      const card = scroller?.querySelector<HTMLElement>(".need-card");
      if (!card) return;
      follow.attach();
      if (card.getBoundingClientRect().top < scroller!.getBoundingClientRect().top) follow.showFigure(card);
      focusCard(card);
      return true;
    }
    // The work is shown at its end, and pressed again there it is put away. Without any that is the end of the chat:
    // whose turn it is in a room, why it stopped.
    if (action === "work") {
      const key = liveFold()?.key;
      if (!key) return void follow.attach();
      const open = folds.open(key);
      if (!open || !follow.detached()) folds.press(key);
      if (!open || follow.detached()) follow.attach();
      return;
    }
    if (action !== "goal") return;
    void notesPart.load().then(() => {
      if (!alive) return;
      if (!layout()?.home) setGoalAsked(lastAsk());
      const home = layout()?.home;
      if (!home) return;
      // The turn watched live shows its plan above its line, any other inside its work.
      const key = home, plan = liveFold()?.key === home || home === "current-plan" ? `plan:${home}` : home;
      if (!folds.open(plan)) folds.toggle(plan);
      requestAnimationFrame(() => { if (alive) follow.showLine(key); });
    });
  }));

  // Its card came: down to its buttons, whatever was held at the top for the reader until then.
  createEffect(on(card, (id) => { if (id) follow.asked(); }, { defer: true }));

  createEffect(() => readerAway(props.paneId, follow.detached()));
  onCleanup(() => readerAway(props.paneId, false));
  // Words that are being written say that it is at work. In a room a turn has no line of its own: there who is about to
  // write says it too, a thought, and the step at hand. One that goes on after a step has nothing on the page at first.
  // (Not while what one said meanwhile waits under them: that is what one sees, and the line over the message box says the rest.)
  const writes = createMemo(() => {
    const st = s().streaming, now = liveParts();
    if (waiting().length || sending().length) return false;
    if (!channel()) return !!st && writing();
    return Object.keys(s().running).length > 0 || (!!st && !st.ended && (!!now.speaker || now.parts.length > 0));
  });
  createEffect(() => { if (writes()) saysState(props.paneId, "writes", content.lastElementChild!); });
  // Why it stopped is said by the notice about it: the last one, unless something came after it.
  const stopped = createMemo(() => {
    if (running() || !(s().info.now?.stopped || s().info.status === "error")) return;
    const e = entries().findLast(e => e.kind !== "notice" || e.level !== "info");
    return e?.kind === "notice" ? e.seq : undefined;
  });
  createEffect(() => {
    const at = stopped();
    if (at === undefined) return;
    // (Drawn anew with the rows, and when the part that draws it has loaded.)
    rows(), notesPart.get();
    const el = content.querySelector(`[data-seq="${at}"] .notice`);
    if (el) saysState(props.paneId, "stopped", el);
  });
  /** The line over the message box has something to say, or had while the way back stands over it: that one stands still. */
  const says = windowState(() => s().info.id);
  const overLine = createMemo<boolean>((was) => follow.detached() && (was || !!says()), false);

  // Sidebar search, recall cards and the palette can point outside the newest page.
  createEffect(on(() => [jumpTarget(), s().loaded] as const, ([j, loaded]) => {
    if (j && loaded && j.paneId === props.paneId && j.sessionId === s().info.id) j.find ? setFinding(finding() + 1) : follow.jumpTo(j);
  }));

  // Your own rewind: once the rewound rows are gone, follow the (new) end again,
  // where your message waits in the composer.
  createEffect(
    on(
      () => s().rewind,
      (r, prev) => {
        // Only once the rows are really gone (a failed rewind leaves everything where it was).
        if (prev?.local && !r && untrack(() => s().entries.at(-1)?.seq ?? 0) <= prev.from) requestAnimationFrame(() => follow.attach());
      },
      { defer: true },
    ),
  );

  createEffect(on(() => s().pending.length, (n, prev = 0) => { if (n > prev && s().pending.at(-1)?.paneId === props.paneId) follow.sent(); }));
  const goes = createMemo(() => goesFrom(s(), props.paneId));
  /** Whether an item mounting now should settle in: new arrivals only, and never the
   *  final copy of something that was already on screen (streamed text, a sent message). */
  const entering = (it: Row) => {
    if (!settleNew || reducedMotion()) return false;
    if (it.k === "live") return it.part !== "text";
    if (it.k === "user") return !sent.has(it.entry.client_id!);
    return it.k === "report" || it.k === "reports" || it.k === "goal" || it.k === "harness" || it.k === "notice" || it.k === "compaction" || it.k === "authored" || it.k === "stop";
  };

  const streamParts = createMemo(() => (s().streaming?.content ?? []).filter(Boolean));
  const orphanRunning = createMemo(() => {
    // (The rows have read every call of the history already: `cache`.)
    items();
    return Object.values(s().running).filter((r) => !cache.has(r.call_id) && !streamParts().some((p) => p.type === "tool_call" && p.id === r.call_id));
  });
  const row = (it: Row, settled: () => boolean) =>
    <ItemView item={it} session={s()} paneId={props.paneId} lastTurn={lastTurnKey() === it.key} settled={settled()} enter={entering(it)} goes={goes()} folds={folds} />;
  return (
    <DurationContext.Provider value={durationOf}>
      <VisualPlacement.Provider value={visuals}>
      <div class="transcript-wrap">
        <Show when={finding()}><Suspense><ChatFind session={s()} asked={finding()} items={items} open={folds.open} toggle={folds.toggle} reveal={reveal} draw={(n) => setLimit(Math.max(limit(), n))} scroll={follow} page={content} close={() => setFinding(0)} /></Suspense></Show>
        <div class="transcript" ref={(el) => { scroller = el; follow.watch(el); }} tabIndex={-1}>
          <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">{said()}</div>
          <div
            class="transcript-inner"
            ref={(el) => follow.page(content = el)}
            classList={{ "no-work": hides(), "at-work": liveFolded() && !needsThem() }}
          >
            <Show when={hidden() > 0 || s().hasOlderHistory || s().loadingOlderHistory}>
              <div class="load-more" aria-busy={s().loadingOlderHistory}>
                <button type="button" class="link-btn" disabled={s().loadingOlderHistory} onClick={follow.showEarlier}>
                  {s().loadingOlderHistory ? offlineLate() ? "Waiting for the network" : "Loading earlier messages…" : hidden() ? `Show earlier · ${hidden()} more` : "Show earlier"}
                </button>
              </div>
            </Show>
            <For each={split().boxes}>{(box) => <ItemPage><For each={split().rows.get(box)}>{(it) => row(it, () => true)}</For></ItemPage>}</For>
            <For each={split().rest}>{(it, i) => row(it, () => i() < tail())}</For>
            <Show when={footed()}><div class="item item-foot" aria-hidden="true"><div class="turn-foot"><i class="icon-btn sm" /></div></div></Show>
            <Show when={waiting().length}>
              <Show when={unreadPart.get()} fallback={<For each={waiting()}>{(q) => <div class="item item-user"><UserMessage content={[{ type: "text", text: q.text }]} mark={folds.mark} /></div>}</For>}>
                {(part) => <Dynamic component={part().Unread} session={s()} paneId={props.paneId} rows={waiting()} last={!sending().length} mark={folds.mark} />}
              </Show>
            </Show>
            <For each={sending()}>{(p) => (
              <Show when={unreadPart.get()} fallback={<div class="item item-user unsent"><UserMessage content={p.content} waits={p.waits} words={null} /></div>}>
                {(part) => <Dynamic component={part().Unsent} session={s()} paneId={props.paneId} message={p} last={sending().at(-1) === p} mark={folds.mark} />}
              </Show>
            )}</For>
            <Show when={ahead()}><div class="item item-fold"><div class="turn-fold live"><TurnLine open={false}><span class="turn-fold-sum turn-fold-now">{chatState(s().info.id, true)?.words ?? "Working"}</span></TurnLine></div></div></Show>
            <For each={orphanRunning()}>{(r) => <ToolCard view={toolView(s(), r.call_id, r.name, {})} session={s()} />}</For>
            <Show when={login()} keyed>{(id) => <Login card session={s()} paneId={props.paneId} callId={id} />}</Show>
            <Show when={waits()} keyed>{(id) => {
              const request = createMemo<ApprovalRequest>((was) => s().approvals.find((a) => a.id === id) ?? was!);
              return <Show when={approvalPart.get()} fallback={<Show when={approvalPart.error()}><PartError error={approvalPart.error()} retry={approvalPart.retry} /></Show>}>
                {(part) => <Dynamic component={part().ApprovalCard} session={s()} paneId={props.paneId} request={request()} onAnswer={follow.answered} />}
              </Show>;
            }}</Show>
            <ChatAsks session={s()} paneId={props.paneId} />
            <div class="transcript-end" />
          </div>
        </div>
        {/* The one way back to the end, there whenever the reader is away from it (lib/viewState.ts), but never over
            what answers a card. What the agent is doing changes its words, never whether it is there. */}
        <Show when={follow.detached() && !answersHere(props.paneId)}>
          <button type="button" class="jump-latest" classList={{ "has-new": newCount() > 0, over: overLine() }} aria-label="Jump to latest" data-tip="Jump to latest" onClick={follow.attach}>
            <Icon name="arrowDown" size={14} />
            <span>{returnLabel(newCount())}</span>
          </button>
        </Show>
      </div>
      </VisualPlacement.Provider>
    </DurationContext.Provider>
  );
}

/** A login the agent asks for: its card at the chat's end while it waits, one line in its place afterwards. */
function Login(props: { card?: boolean; session: SessionState; paneId: string; callId: string }) {
  void loginPart.load();
  return (
    <Show when={loginPart.get()} fallback={<Show when={props.card && loginPart.error()}><PartError error={loginPart.error()} retry={loginPart.retry} /></Show>}>
      {(m) => <Dynamic component={props.card ? m().LoginCard : m().LoginLine} session={props.session} paneId={props.paneId} callId={props.callId} />}
    </Show>
  );
}

/** A shared file; until the part that draws it is here, the frame it will take. */
function SharedFile(props: { session: SessionState; callId: string; args: unknown }) {
  void filePart.load();
  const slot = () => {
    const f = (props.session.results[props.callId]?.details as { file?: SharedFileInfo } | undefined)?.file;
    return fileSlot(f, f && fileMeta(f));
  };
  return <Show when={filePart.get()} fallback={slot()}>{(part) => {
    const Call = part().SharedFileCall;
    return <Call {...props} />;
  }}</Show>;
}

// Measure a page together. A separate rAF per row interleaved each offsetHeight
// with containment changes and the detached reader's mutation observer, forcing
// another history layout for every single row in the page.
const pendingRows: (() => () => void)[] = [];
function afterLayout(measure: () => () => void) {
  if (pendingRows.push(measure) === 1) requestAnimationFrame(() => requestAnimationFrame(() => {
    const writes = pendingRows.splice(0).map(read => read());
    for (const write of writes) write();
  }));
}
/** To the hundredth: whole numbers add up over a page of rows, and the words on the screen take up the difference. */
const heightOf = (el: HTMLElement) => parseFloat(getComputedStyle(el).height) || 0;
let leaving: IntersectionObserver | undefined;
/** Skipped once it is out of sight. Switched on the screen it is laid out anew under the reader's eyes: a chat just opened moved. */
function skipOnceGone(el: HTMLElement) {
  leaving ??= new IntersectionObserver((all) => {
    for (const { target, isIntersecting } of all) if (!isIntersecting) { leaving!.unobserve(target); target.classList.add("settled"); }
  });
  leaving.observe(el);
}
/** A page of earlier messages. It has its height before it is skipped for the first time, as its rows have theirs. */
function ItemPage(props: { children: JSX.Element }) {
  let el!: HTMLDivElement;
  onMount(() => afterLayout(() => {
    // Nobody sees its rows settle in out of view, and in a page that is skipped they would never be done with it: the browser
    // looks after such a motion in every frame.
    const box = el.getBoundingClientRect(), view = el.closest(".transcript")?.getBoundingClientRect();
    if (view && (box.bottom < view.top || box.top > view.bottom)) for (const row of el.children) row.classList.remove("enter");
    const height = heightOf(el);
    return () => {
      el.style.containIntrinsicSize = `auto ${height}px`;
      skipOnceGone(el);
    };
  }));
  return <div ref={el} class="item-page">{props.children}</div>;
}
/**
 * Finished items away from the live tail may skip rendering while off screen
 * (content-visibility), which keeps paint cheap in long chats. Seed the
 * fallback with the first layout's real height, before offscreen rows can
 * skip layout and before `auto` has remembered any size.
 */
function ItemView(props: { item: Row; session: SessionState; paneId: string; lastTurn: boolean; settled: boolean; enter: boolean; goes: number; folds: Folds }) {
  const node = (<ItemBody item={props.item} session={props.session} paneId={props.paneId} lastTurn={props.lastTurn} folds={props.folds} />) as unknown;
  // Hot reloading (dev) hands back an accessor instead of the element itself.
  const el = () => {
    const n = typeof node === "function" ? (node as () => unknown)() : node;
    return n instanceof HTMLElement ? n : undefined;
  };
  const first = el();
  if (untrack(() => props.enter) && first) {
    first.classList.add("enter");
    onCleanup(afterMotion(first, "animation", "settle", "--t", () => first.classList.remove("enter")));
  }
  const [laidOut, setLaidOut] = createSignal(false);
  onMount(() => afterLayout(() => {
    const n = el();
    // `auto` remembers sizes only once containment is active, not the layout
    // before adding it. Seed the fallback so offscreen prepends never use 80px.
    const height = n && heightOf(n);
    return () => {
      if (n) n.style.containIntrinsicSize = `auto ${height}px`;
      setLaidOut(true);
    };
  }));
  createEffect(() => {
    const n = el();
    if (!n) return;
    if (props.settled && laidOut()) return void (n.classList.contains("settled") || skipOnceGone(n));
    leaving?.unobserve(n);
    n.classList.remove("settled");
  });
  const it = props.item;
  // Being rewound: fade out before the store drops it.
  const seq = () => (it.k === "foldrow" ? it.fold().from : it.k === "work" ? it.seq : it.k !== "live" ? itemSeq(it) : it.item() ? itemSeq(it.item()!) : Infinity);
  createEffect(() => {
    const r = props.session.rewind;
    // (A turn's line and what is being written are drawn by a part of their own.)
    let n = node;
    while (typeof n === "function") n = n();
    if (n instanceof HTMLElement) {
      n.classList.toggle("leaving", !!r && seq() > r.from);
      // It goes once the message that is being changed is sent. (None is: what is being written stays as clear as the rest.)
      n.classList.toggle("goes", props.goes < Infinity && seq() >= props.goes);
    }
    el()?.setAttribute("data-key", it.k === "live" ? it.item()?.key ?? "" : it.key);
  });
  return node as JSX.Element;
}

/** The turn from `first` on ended, and Windows on the server's computer refused a program of it that the person can allow. */
const refusedByWindows = (s: SessionState, first: number) => !isBusy(s.info) && s.info.kind !== "subagent" && s.entries.some(e =>
  e.kind === "tool_result" && e.is_error && e.seq >= first && e.tool !== "machines" && NEEDS_GUARD.test(plainText(e.content)));
/** The person stopped the chat's last turn, and nothing went on since. */
const stoppedHere = (s: SessionState) => !isBusy(s.info) && !/^(channel|subagent)$/.test(s.info.kind) && turnEnding(s.entries) === "stopped";

/** A turn's line: one node while the turn runs and after it ends, showing its latest fold (`FoldRow`). */
function FoldLine(props: { paneId: string; row: FoldRow; session: SessionState; folds: Folds }) {
  const row = props.row;
  const f = props.folds;
  return <TurnFold fold={row.fold()} session={props.session} part={notesPart.get()} watched={f.watched(row.key)} kept={f.kept(row.key)} open={f.open(row.key)} toggle={() => f.press(row.key)}
    foreground={f.foreground()} goal={f.goal(row.key)} begun={f.begun()}
    activity={f.activity()} />;
}

const workRow = (row?: ReturnType<Folds["told"]>) => ({ "work-history": row === "said" || row === "step", "work-step": row === "step", "work-note": row === "note", "work-report": row === "report" });

function ItemBody(props: { item: Row; session: SessionState; paneId: string; lastTurn: boolean; folds: Folds }) {
  const it = props.item;
  switch (it.k) {
    case "work": {
      const Detail = notesPart.get()!.WorkDetail;
      // (Words being written stand under these rows: a line that came in here for a call after them would push them down.)
      return <Detail detail={props.folds.detail(it.key)} session={props.session} activity={props.folds.activity()} writing={props.folds.writing() || props.folds.replaced()} foreground={props.folds.foreground()} />;
    }
    case "foldrow":
      return <FoldLine paneId={props.paneId} row={it} session={props.session} folds={props.folds} />;
    case "live":
      return <LiveRowView row={it} session={props.session} folds={props.folds} />;
    case "speaker":
      return (
        <div class="item item-speaker" data-seq={it.seq}>
          <Speaker author={it.author} />
        </div>
      );
    case "authored":
      return (
        <div class="item" classList={{ "item-authored": it.author !== WOKE }}>
          <AuthoredMessage entry={it.entry} author={it.author} session={props.session} />
        </div>
      );
    case "report":
      return (
        <div class="item" data-seq={it.entry.seq}>
          <ReportsSlot items={[it]} />
        </div>
      );
    case "goal":
      return (
        <div class="item" data-seq={it.entry.seq}>
          <GoalNote entry={it.entry} />
        </div>
      );
    case "harness":
      return (
        <div class="item" classList={workRow(props.folds.told(it.key))} data-seq={it.entry.seq}>
          <HarnessNote entry={it.entry} />
        </div>
      );
    case "reports":
      return (
        <div class="item" data-seq={it.items[0].entry.seq}>
          <ReportsSlot items={it.items} />
        </div>
      );
    case "user": {
      const read = createMemo(() => props.folds.read(it));
      return (
        <div class="item item-user">
          <UserMessage content={it.entry.content} ts={it.entry.ts} seq={it.entry.seq} session={props.session} paneId={props.paneId}
            state={read() === "Sent" && unreadPart.get()?.given(props.session, props.paneId, it.entry.client_id!) || read()}
            mark={(name) => props.folds.mark(name, it.entry.client_id ?? undefined, () => typedText(it.entry.content, ""))} />
        </div>
      );
    }
    case "text":
    case "narr": {
      return (
        <div class="item" classList={workRow(props.folds.told(it.key))} hidden={props.folds.told(it.key) === "note" && props.folds.replaced()}>
          <AssistantText text={it.text} seq={it.entry.seq} visualKey={isSaid(it) ? it.key : undefined} />
        </div>
      );
    }
    case "thinking":
      return (
        <div class="item" classList={workRow(props.folds.told(it.key))}>
          <Thought of={props.session} name={it.key} text={it.text} ms={props.session.thinkMs[it.entry.seq]} brief={!!props.folds.told(it.key)} />
        </div>
      );
    case "tool":
    case "orphan": {
      // The result of a call further back than what is loaded: its arguments come with that.
      const view = () => it.k === "tool" ? toolView(props.session, it.call.id, it.call.name, it.call.arguments) : toolView(props.session, it.entry.call_id, it.entry.tool, {});
      return (
        <div class="item" classList={workRow(props.folds.told(it.key))}>
          {/* A turn's step is told in words, not by its tool's name, and so is one that stands by itself. */}
          <ToolCard view={view()} session={props.session} ts={it.k === "tool" ? it.entry.ts : undefined} words={notesPart.get()?.StepLine} />
        </div>
      );
    }
    // While it waits, its card stands at the end of the chat.
    case "login":
      return (
        <Show when={!openLogins(props.session.entries).includes(it.call.id)}>
          <div class="item"><Login session={props.session} paneId={props.paneId} callId={it.call.id} /></div>
        </Show>
      );
    case "steps":
      return (
        <div class="item">
          <StepsGroup items={it.items} tools={it.tools} session={props.session} />
        </div>
      );
    case "notice": {
      // `learned` is optional in practice: older entries don't have it.
      const learned = it.entry.level === "info" ? learnedItems(it.entry.text, (it.entry as { learned?: LearnedItem[] }).learned) : null;
      const secrets = savedSecrets(it.entry);
      if (secrets) void secretPart.load();
      // The line of a turn that a restart ended says that: under it stands what helps.
      const text = () => props.folds.cut(it.entry.seq) ? it.entry.text.replace(CUT_OFF, "") : it.entry.text;
      return (
        <div class="item" classList={workRow(props.folds.told(it.key))} data-seq={it.entry.seq} hidden={!text() || saidByMarks(it.entry, props.folds.mark)}>
          <Show when={!secrets} fallback={<Show when={secretPart.get()} fallback={<div class="secret-slot" />}>{(part) => <Dynamic component={part().SecretNotice} saved={secrets!} text={it.entry.text} sessionId={props.session.info.id} ts={it.entry.ts} />}</Show>}>
            <Show when={learned} fallback={<Dynamic component={(it.entry.level === "error" && notesPart.get()?.Failed) || NoticeLine} level={it.entry.level} text={text()} session={props.session} last={props.folds.failed() === it.entry.seq} />}>
              <LearnedNotice items={learned!} />
            </Show>
          </Show>
        </div>
      );
    }
    case "compaction":
      return (
        <div class="item" classList={workRow(props.folds.told(it.key))}>
          <CompactionDivider entry={it.entry} />
        </div>
      );
    case "stop":
      return (
        <div class="item">
          <StopLine entry={it.entry} />
        </div>
      );
    case "board": {
      // A page being shown has no shape until its result: no generic card meanwhile
      // (the live footer says what is happening), then the page at its final size. A question that
      // waits stands at the chat's end (ChatAsks).
      const waitingPage = () => (it.call.name === "browser" || isQuestion(it.call.name, it.call.arguments)) && !props.session.results[it.call.id];
      return (
        <Show when={!waitingPage()}>
          <div class="item item-board">
            <BoardCallCard session={props.session} callId={it.call.id} name={it.call.name} args={it.call.arguments} />
          </div>
        </Show>
      );
    }
    case "file":
      return (
        <div class="item">
          <SharedFile session={props.session} callId={it.call.id} args={it.call.arguments} />
        </div>
      );
    case "note": {
      const task = makesTask(it.call.name, it.call.arguments);
      // A task has its card once it was allowed and made: until then the question itself says all of it.
      const made = () => { const r = props.session.results[it.call.id]; return !!r && !r.is_error; };
      return (
        <Show when={!task || made()}>
          <div class="item">
            <Made card={task ? "ScheduleCard" : "NoteCallCard"} session={props.session} callId={it.call.id} args={it.call.arguments} />
          </div>
        </Show>
      );
    }
    case "turn":
      return (
        <div class="item item-foot">
          <Show when={props.lastTurn && refusedByWindows(props.session, it.first)}><Dynamic component={(void notesPart.load(), notesPart.get()?.Refused)} session={props.session} /></Show>
          <Show when={props.lastTurn && stoppedHere(props.session)}><Dynamic component={(void notesPart.load(), notesPart.get()?.GoOn)} session={props.session} /></Show>
          <TurnFooter entry={it.entry} first={it.first} session={props.session} last={props.lastTurn} check={it.check} />
        </div>
      );
  }
}

/**
 * A part of the reply being streamed: what the stream has so far, then (same
 * components, same DOM) the committed item it became.
 */
function LiveRowView(props: { row: LiveRow; session: SessionState; folds: Folds }) {
  const row = props.row;
  const s = () => props.session;
  const st = () => s().streaming;
  const done = row.item;
  const part = () => (done() ? undefined : st()?.content[row.index]);
  // The stream can be gone a moment before its saved item has the row: what is on the page stays, the same nodes.
  const text = createMemo((was: string) => {
    const d = done();
    if (d && (d.k === "text" || d.k === "narr" || d.k === "thinking")) return d.text;
    const p = part();
    return p && p.type !== "tool_call" ? p.text : was;
  }, "");
  const seq = () => {
    const d = done();
    return d && "entry" in d ? d.entry.seq : undefined;
  };
  switch (row.part) {
    case "speaker": {
      const author = () => {
        const d = done();
        return d?.k === "speaker" ? d.author : (st()?.author ?? s().info.bot_id ?? "");
      };
      const typing = () => !done() && !!st() && !st()!.ended && !st()!.content.some((p) => p?.type === "text" && p.text);
      return (
        <div class="item item-speaker" data-seq={seq()}>
          <Speaker author={author()} typing={typing()} />
        </div>
      );
    }
    case "thinking": {
      const ms = () => {
        const d = st();
        if (done()) return s().thinkMs[seq()!];
        return d?.thinkEnd && d.thinkStart ? d.thinkEnd - d.thinkStart : undefined;
      };
      // A run of reasoning parts shows as one block, on the run's first row (as deriveItems does once committed).
      const lead = () => !!done() || !continuesThinking(st()?.content ?? [], row.index);
      // Once committed, a new stream is not a change to this Markdown.
      const shown = createMemo((was: string) => done() ? text() : st() ? thinkingRun(st()!.content, row.index) : was, "");
      const thinking = createMemo(() => !done() && !!st() && !st()!.ended && !st()!.thinkEnd);
      return (
        <Show when={lead() && shown()}>
          <div class="item" classList={workRow(done() ? props.folds.told(done()!.key) : "step")}>
            <Thought of={s()} name={done()?.key} brief={!done() || !!props.folds.told(done()!.key)} text={shown()} live={thinking()} startedAt={done() ? undefined : st()?.thinkStart} ms={ms()} />
          </div>
        </Show>
      );
    }
    case "text": {
      const streaming = createMemo(() => !done() && !!st() && !st()!.ended);
      // A part with nothing in it yet (or only spaces, as some providers send between tool calls)
      // draws no bubble: committed history leaves it out too.
      return (
        <Show when={text().trim()}>
          <div class="item" classList={{ "work-stream": !done(), ...workRow(done() ? props.folds.told(done()!.key) : props.folds.noting(row.index)) }}
            hidden={!!done() && props.folds.told(done()!.key) === "note" && props.folds.replaced()}>
            <AssistantText text={text()} seq={seq()} visualKey={done()?.key ?? `live:${row.index}`} streaming={streaming()} />
          </div>
        </Show>
      );
    }
    case "tool": {
      const view = () => {
        const d = done();
        if (d?.k === "tool") return toolView(s(), d.call.id, d.call.name, d.call.arguments);
        const p = part();
        const c = p?.type === "tool_call" ? p : undefined;
        return { ...toolView(s(), c?.id ?? row.callId ?? "", c?.name ?? "", c?.arguments ?? {}, true), inputSize: stepNames.get()?.inputSize(st()?.inputBytes?.[row.index]) };
      };
      return (
        <div class="item">
          <ToolCard view={view()} session={s()} ts={done()?.k === "tool" ? (done() as { entry: { ts: number } }).entry.ts : undefined} />
        </div>
      );
    }
  }
}
