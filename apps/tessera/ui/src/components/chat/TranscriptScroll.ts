// How the transcript scrolls: following the end, holding a reply's opening, keeping a reader's
// place. The state is lib/viewState.ts (its table is there). This file measures the page, tells
// the state what happened and does what it answers: every change of state goes through `dispatch`.
//
// What a person pressed stays where they pressed it, and so does the first line of an answer. What
// opens goes in below, what closes folds up to it. When there is less below than the view holds, the
// rest of the view stays empty (`reserve`, the one place that makes room), and new content takes it.
// One thing comes before an answer's place: a chat that has room for all it holds stands in the view whole,
// from its first line (`hold`).
//
// Gestures, not scroll events or layout, choose whether to follow (lib/follow.ts).
// One ResizeObserver watches both content and viewport: markdown bursts, late images,
// expanding cards, fonts, the composer, tile dividers and keyboard/window resizing all
// pin synchronously before paint. No smooth-scroll target can race a growing end.
// While detached, the reader's block keeps its place without native scroll anchoring. Only while they
// scroll, where no write of ours may move the page, the browser's own holds it (`data-scrolls`, chat.css).
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, type Accessor, type Setter } from "solid-js";
import { Follow } from "../../lib/follow";
import type { SessionState } from "../../lib/store";
import type { Item } from "../../lib/transcript";
import type { jumpTarget } from "../../lib/ui";
import { reducedMotion } from "../../lib/util";
import { VIEW_START, detached as away, viewStep, type ViewEvent } from "../../lib/viewState";
import { covered, linePlace } from "../../lib/told";
import { ignoreRelease } from "../primitives";
import type { HistoryHost } from "./TranscriptHistory";

// scrollHeight and clientHeight are integers, even at fractional zoom.
const REPIN = 1;
/** A turn's line: over its work, or a row further down as long as it stands for nothing yet (lib/workPage.ts `Detail`). */
const LINE = ".item-fold, .turn-fold";
/** The row under `row`, also where a page of earlier messages ends (lib/transcript.ts RowBoxes). */
const under = (row: Element | null) => {
  const next = row && (row.nextElementSibling ?? row.closest(".item-page")?.nextElementSibling ?? null);
  return next?.matches(".item-page") ? next.firstElementChild : next;
};

/**
 * The watched turn's reply as drawn: which one (lib/viewState.ts `replyId`), and how many rows at the
 * page's end are its parts. `undefined`: it has none; `null`: not known yet (the page's layout is still loading).
 */
export interface Reply {
  id: string;
  /** What it stands under (lib/workPage.ts `after`): another one once the turn has gone on working after what it wrote. */
  after: string;
  rows: number;
}

export interface ScrollHost {
  session: () => SessionState;
  items: () => Item[];
  limit: () => number;
  setLimit: Setter<number>;
  /** Open the folded turn holding entry `seq`. */
  reveal: (seq: number) => void;
  /** The pane is on screen. */
  visible: () => boolean;
  running: () => boolean;
  /** Its answer is not complete yet: it writes, or goes on with a step. */
  working: () => boolean;
  /** The agent is visibly working. */
  live: () => boolean;
  /** A card waits for them at its end. */
  asks: () => boolean;
  /** When the chat was last opened by its name (its row, a notification, a link): another one each time. */
  called: () => object | undefined;
  /** Something came at its end that they haven't seen, or waits for them there. */
  news: () => boolean;
  /** The turn watched in this view. */
  story: () => string | undefined;
  reply: () => Reply | undefined | null;
  /** Leave `n` more of the first rows of the opened turn `key` to a tap further back, if enough are left. */
  shorter: (key: string, n: number) => boolean;
  /** Paging and search jumps, loaded when a reader first needs them. None when that fails: `failed` says what they asked for and don't get. */
  history: (failed?: string) => Promise<typeof import("./TranscriptHistory") | null>;
  /** The reader took over by hand, or asked to follow again. */
  onReading: (reading: boolean) => void;
}

export interface TranscriptScroll {
  /** The scroll container. */
  watch: (el: HTMLDivElement) => void;
  /** Its content. */
  page: (el: HTMLDivElement) => void;
  /** Something is out of view below the reader: the way back is offered. */
  detached: Accessor<boolean>;
  /** How many steps have room under the line of turn `key`. */
  fits: (key: string) => number;
  /** Follow the end again (the reader asked for it). */
  attach: () => void;
  /** They sent a message, and it is on the page: it goes to the place where it is answered. */
  sent: () => void;
  /** A card that waits for them came: it is seen down to its buttons, whatever opening was held at the top. Who reads further up goes on reading. */
  asked: () => void;
  /** They answered what waited at the end. From further up they go there; with the end followed nothing moves for it. */
  answered: () => void;
  showEarlier: () => void;
  /** To a message found by search, wherever it is in the history. */
  jumpTo: (target: NonNullable<ReturnType<typeof jumpTarget>>) => void;
  /** Bring the line of turn `key` to the top of the view and read from there. */
  showLine: (key: string) => void;
  /** The same for a visual, in the middle of the view, or for a place in `el`. */
  showFigure: (el: HTMLElement, place?: Range) => void;
  /** The reader's wheel or finger is on a page in the chat. */
  hand: () => void;
  /** The reader's own tap changed the height of `el`: with the end out of view now, they read from there. */
  resized: (el: HTMLElement) => void;
}

export function transcriptScroll(host: ScrollHost): TranscriptScroll {
  let scroller!: HTMLDivElement;
  let content!: HTMLDivElement;
  let follow!: Follow;
  let alive = true;
  let view = VIEW_START;
  const [detached, setDetached] = createSignal(false);

  // ── the page's own room ────────────────────────────────────────────────
  /**
   * What is read stays where it is also where the page holds too little for that. It can be scrolled to `reserved`
   * however little is under it (the reader's own scroll gives back what it leaves), and with nothing further up to
   * scroll to it begins `lead` lower than the view.
   */
  let reserved = 0;
  let lead = 0;
  /** The tallest the view has been with that room under the page. */
  let given = 0;
  /** The room it has is meant to stay: for the answer to what was just sent, or for what was pressed to be where it was pressed. */
  let meant = false;
  const reserve = (top: number, px = lead) => {
    top = Math.max(0, Math.round(top));
    px = Math.max(0, px);
    if (!top && !px) meant = false;
    if (top === reserved && px === lead) return;
    given = scroller.clientHeight;
    content.style.minHeight = (reserved = top) ? `calc(100% + ${top - px}px)` : "";
    content.style.marginTop = (lead = px) ? `${px}px` : "";
  };
  /** Scroll to `top`, also where the page would have to be longer for that, or (below zero) begin further up. */
  const rest = (top: number) => {
    top -= lead;
    reserve(top, -top);
    follow.scrollTo(Math.max(0, top));
  };
  /** Where `el` is drawn, if it is. A row can be there without a box of its own (`display: contents`). */
  const boxOf = (el: Element) => el.getClientRects()[0] ?? el.firstElementChild?.getClientRects()[0];
  /** How far down the page `el` is. */
  const placeOf = (el: Element) => {
    const box = boxOf(el);
    return box && scroller.scrollTop + box.top - scroller.getBoundingClientRect().top;
  };
  const endTop = () => scroller.scrollHeight - scroller.clientHeight;
  /** The same for what the page holds, without the room under it. */
  const fullTop = () => Math.max(0, Math.ceil(placeOf(content.lastElementChild!)! + parseFloat(getComputedStyle(content).paddingBottom) - scroller.clientHeight));

  // ── the reader's place while away ──────────────────────────────────────
  let reading: { el: Element; at: number }[] = [];
  let readingHeight = 0;
  const pickReading = (target?: HTMLElement) => {
    // (Gone out of sight while the page still coasted: the place it had by then is the one.)
    if (!host.visible()) return;
    reading = [];
    given = Math.max(given, readingHeight = scroller.clientHeight);
    const box = scroller.getBoundingClientRect();
    const wheel = host.live() && !target ? follow.wheel : undefined;
    const x = box.left + box.width / 2;
    const y = Math.max(box.top + 1, Math.min(box.bottom - 1, wheel?.clientY ?? box.top + 1));
    // A wheel in the gutter still reads the row at that height. An explicit
    // disclosure or jump supersedes the wheel, even if its contents move.
    const underWheel = wheel && document.elementFromPoint(wheel.clientX, y);
    const mark = (block: Element | null | undefined, row: Element) => {
      // A fallback has to be on screen too. If the row goes away, a marker far
      // below it would drag the reader down by every line added since the gesture.
      const next = under(row);
      for (const el of [target ?? block, row, next, under(next)]) {
        const rect = el?.getClientRects()[0];
        if (el && rect && (el === target || rect.top < box.bottom)) reading.push({ el, at: rect.top - box.top });
      }
    };
    /** A row met in the space between two of its blocks. */
    let between: Element | undefined;
    for (let dy = 0; dy <= 64 && y + dy < box.bottom; dy += 8) {
      const hit = target ?? (!dy && underWheel?.closest(".item") ? underWheel : document.elementFromPoint(x, y + dy));
      const row = hit?.closest(".item");
      if (!row || !content.contains(row)) continue;
      if (between && row !== between) break;
      const block = hit?.closest("p,li,pre,h1,h2,h3,h4,h5,h6,table,blockquote");
      // Between two paragraphs the point is on the row itself, which does not move when
      // an earlier part of the same answer changes height: the next block down is what is read.
      if (!block && !target) { between = row; continue; }
      between = undefined;
      mark(block, row);
      break;
    }
    if (between) mark(undefined, between);
  };
  const held = () => reading.find(r => r.el.isConnected && r.el.getClientRects().length);
  /** `top`: where the view begins on the screen, if that was measured for this layout already. */
  const keepReading = (top?: number) => {
    if (view.mode !== "reading" || follow.gesturing || follow.gliding) return;
    if (history.restoreReading) return history.restoreReading();
    const a = held();
    if (!a) return;
    const height = scroller.clientHeight;
    const resized = height !== readingHeight;
    // A window that got taller (the keyboard went) shows no more of the room under the page than was in view before.
    if (height > given) {
      reserve(Math.min(reserved, Math.max(fullTop(), follow.top + given - height)));
      given = height;
    }
    const delta = a.el.getBoundingClientRect().top - (top ?? scroller.getBoundingClientRect().top) - a.at;
    readingHeight = height;
    if (rise()) return;
    // (A chat that stands whole goes on doing that: `hold`.)
    if (!follow.top && !lead && !fullTop()) return pickReading(a.el as HTMLElement);
    // Measure only the residual shift. An engine with native anchoring may already have done the work.
    if (Math.abs(delta) > 0.5) {
      const to = scroller.scrollTop + delta;
      // Keep space for a collapsing answer, not for making the window itself taller.
      if (!resized) return rest(to);
      follow.scrollTo(to);
      if (Math.abs(scroller.scrollTop - to) > 1) pickReading();
    }
  };
  const history: HistoryHost = {
    setDetached, seen: () => host.onReading(true), running: host.running, reserve,
    session: host.session, items: host.items, limit: host.limit, setLimit: host.setLimit, pickReading, reveal: host.reveal,
    get scroller() { return scroller; }, get content() { return content; }, get follow() { return follow; },
    readingAnchor: () => reading.find(r => r.el.isConnected)?.el,
    alive: () => alive && host.visible(),
  };
  const showEarlier = () => { void host.history("Could not load earlier messages").then((m) => m?.showEarlier(history)); };

  // ── the one state ──────────────────────────────────────────────────────
  /** The only place the view state changes. Keeps lib/follow.ts and the way back in step with it. */
  const dispatch = (e: ViewEvent) => {
    const was = view;
    const [next, effect] = viewStep(was, e);
    view = next;
    if (away(next) !== away(was)) {
      follow.set(!away(next), false);
      // Reading with the end in view (a line opened on a short page) there is nowhere to go back to.
      setDetached(away(next) && !atEnd());
    }
    if ((next.mode === "reading") !== (was.mode === "reading")) {
      host.onReading(next.mode === "reading");
      // Read by figures and pictures (lib/visualFrame.ts unread).
      scroller.toggleAttribute("data-reading", next.mode === "reading");
      if (next.mode === "reading") {
        pickReading();
        watchReading();
      } else {
        reading = [];
        scroller.removeAttribute("data-scrolls");
        history.stopWatching?.();
        history.releaseReading?.();
        full = ends();
      }
    }
    if (effect === "place") place();
    else if (e.type === "leave" || e.type === "return") room = null;
    else if (effect === "release" && room) {
      // What was held goes on up. The room it had stays: giving that back would move everything in view.
      room.row = undefined;
      if (e.type === "work" && next.mode !== "reading" && host.visible() && !follow.gesturing && follow.gap() > REPIN) follow.glideTo(endTop(), reducedMotion() ? 0 : 220);
    }
  };
  const attach = () => follow.attach();
  const watchReading = () => { void host.history().then(m => { if (alive) m?.watchReading(history, measureReading); }); };

  /**
   * Where the view was in its tile at the last layout, and `at` what height on the screen. What comes, grows or goes
   * over it (the helpers' bar) takes its room there, and what is read stays where it is: `edgeMoved` says by how much
   * its top went.
   */
  let edge: { at: number; top: number; bottom: number; width: number } | undefined;
  /** What stands under it, or its tile, made it another size since then. */
  let resized = false;
  const edgeMoved = () => {
    const was = edge, box = scroller.getBoundingClientRect(), tile = scroller.closest(".pane")?.getBoundingClientRect().top ?? 0;
    edge = { at: box.top, top: box.top - tile, bottom: box.bottom - tile, width: box.width };
    resized = !was || Math.abs(edge.bottom - was.bottom) > .5 || Math.abs(edge.width - was.width) > .5;
    const by = was ? edge.top - was.top : 0;
    if (Math.abs(by) < 1) return 0;
    for (const r of reading) r.at -= by;
    readingHeight -= by;
    given -= by;
    return by;
  };

  // ── a reply's room ─────────────────────────────────────────────────────
  // Give prose room to grow *before* its first glyph is painted. Only the
  // unused part of this reading space is blank. The answer and its controls
  // consume it, so the follower needn't chase each new line or the copy row.
  /**
   * While the end is followed: what keeps its place in the view (`el`, `at` px down the page), so that nothing that
   * changes above or below it moves it, and the opening of the reply that is held at the top once the rest runs over.
   * A plain reply loses its fold at idle, not its DOM.
   * `mine`: what the reader said last. Its place was decided as it was sent, with the room under it that an answer gets:
   * nothing moves when that begins. With pictures or files it is held itself, by its beginning.
   */
  let room: { el: HTMLElement; at?: number; row?: HTMLElement; mine?: boolean } | null = null;
  const ownRow = () => [...content.querySelectorAll<HTMLElement>(":scope > .item:has(> .msg-user)")].at(-1);
  /** What is held stands this much lower in the view than it was put there: over the view something went since. */
  let low = 0;
  /** A card waited for them since the page last stood whole. (That it is answered can be known one layout before it is gone.) */
  let carded = false;
  /** The reply as it was last told of: it can come and its turn be over within one frame, and nobody tells of it after that. */
  let last: Reply | undefined;
  /**
   * The reply's rows as drawn: its parts being written, else (it was committed in one piece, or
   * finished) the last rows of prose on the page.
   */
  const replyRows = (): HTMLElement[] => {
    const written = [...content.querySelectorAll<HTMLElement>(".work-stream")];
    if (written.length) return written;
    return last?.rows ? [...content.querySelectorAll<HTMLElement>(":scope > .item:has(> .msg-assistant)")].slice(-last.rows) : [];
  };
  // The bottom of the page, but never past this block's first line, which stays where it is when what
  // stands above it changes height (the plan folds away as its turn ends).
  const hold = (by = 0) => {
    if (follow.gesturing || view.mode === "reading") return;
    // A chat that has room for all it holds stands in the view whole, from its first line, and nothing that comes or goes in
    // it or over it moves that. One that ran over is back there as soon as what it ran over for is gone for good: its turn is
    // over, the card that waited is answered, the tile is larger. (Words of a turn give way to others: between two of them
    // nothing falls back.)
    const fresh = room?.at === undefined;
    const whole = ((!follow.top && !lead) || (!meant && (!host.live() || resized || (carded && !host.asks())))) && fullTop() <= lead;
    if (whole) {
      reserve(0, 0);
      if (follow.top) follow.scrollTo(0);
      if (room) room.at = undefined;
      carded = false;
      low = by = 0;
    }
    low -= by;
    // With nothing of its own to hold, the page's last line does for that.
    if (by && !room) {
      const el = [...content.querySelectorAll<HTMLElement>(LINE)].findLast(placeOf) ?? content.querySelector<HTMLElement>(".item");
      if (el) room = { el };
    }
    // The same reply in another row (the chat was loaded again, or the answer took a note's place: with room for both the
    // page keeps its size then, and no layout says so) keeps its place. Anything else that went took its room along.
    if (room && placeOf(room.el) === undefined) {
      const mine = room.mine && ownRow(), row = mine || (room.row && replyRows()[0]);
      room = row ? { ...room, el: row, row: room.row && row } : null;
    }
    // Without one of its own, the line of the turn at work keeps its place: shorter words under it pull nothing down.
    // Then the answer does: what stands between the two (a report, the plan) folds away as the turn ends. Words that may
    // yet become it do as soon as the line is out of view: the reader has only them.
    if (host.live() && (!room || (!room.row && room.el.matches(LINE)))) {
      const line = room?.el ?? [...content.querySelectorAll<HTMLElement>(`:scope > :is(${LINE})`)].at(-1);
      const above = !!line && placeOf(line)! + line.offsetHeight <= follow.top;
      const el = content.querySelector<HTMLElement>(above ? ".work-stream" : ".work-stream:not(.work-note)") ?? line;
      if (el && el !== room?.el && placeOf(el) !== undefined) room = { el };
    }
    const at = room && placeOf(room.el)!;
    // What comes in above it moves the page on only when that has more than the view holds: a question never leaves
    // the view for a plan that has room under it. A complete answer (short closing words get the note before them back
    // over them) moves for nothing, unless that question would leave the view for it: the note has its old place then.
    const more = room ? at! - (room.at ?? at!) : 0;
    const moved = more > 0 && !room!.mine && (host.working() || takesQuestion(room!.el, more)) ? Math.min(more, Math.max(lead, fullTop() - follow.top)) : more;
    // On a page that begins lower than the view that goes first. (What folds away above gives its height back below: the
    // page doesn't begin lower for it, only for what goes over the view, and for the answer: its words stay where they are
    // being read when the plan over them folds away as the turn ends.)
    const to = follow.top - lead + moved + by, was = lead;
    reserve(reserved, room?.row && !room.mine ? -to : Math.min(lead - Math.min(0, by), -to));
    let top = Math.max(0, to);
    // Room is for what is in view. Nothing left of the page in it (a long list was put away): back to its end.
    if (!room || placeOf(content.lastElementChild!)! < top + 40) {
      reserve(0);
      top = Math.min(top, endTop());
    }
    if (!room) {
      if (follow.gliding) follow.aim(endTop());
      else if (lead !== was) follow.scrollTo(top);
      return;
    }
    room.at = at! + lead - was;
    const start = room.row ? Math.max(0, Math.floor(placeOf(room.row) ?? at!) - low - (room.mine ? 16 : 0)) : Infinity;
    if (room.mine && (fresh || !whole)) {
      // (The turn's line comes between the two.)
      const { lineHeight } = getComputedStyle(room.el), gap = parseFloat(getComputedStyle(content).rowGap) || 0, asked = { at: room.at, end: room.at + room.el.offsetHeight };
      top = Math.min(start, placeFor(top + low, asked.end + gap + 60, asked, parseFloat(lineHeight) || 24, 4, true) - low);
    }
    reserve(Math.min(start, top));
    if (Math.abs(top - follow.top) > .5) follow.scrollTo(top);
    const end = endTop();
    if (!room.row) {
      if (follow.gliding) follow.aim(end);
      return;
    }
    const overflow = end > start + REPIN;
    if (overflow !== (view.mode === "holding")) {
      // Who stands at the end stays there when the view gets lower, and as long as a card waits for them there.
      if (overflow && (host.asks() || (resized && !(room.mine && host.live())))) return void (room.row = undefined);
      dispatch({ type: overflow ? "overflow" : "fit" });
    }
    if (overflow) setDetached(endBelow());
    if (follow.gliding) follow.aim(Math.min(start, end));
    else if (overflow && Math.abs(start - scroller.scrollTop) > .5) follow.scrollTo(start);
  };

  /** How far down the page what was asked over `row` begins and ends (-1: nothing was). */
  const askedOver = (row: Element | null) => {
    while (row && !row.querySelector(":scope > .msg-user")) {
      const over: Element | null = row.previousElementSibling;
      row = over?.matches(".item-page") ? over.lastElementChild : over;
    }
    const at = row ? placeOf(row)! : -1;
    return { at, end: at + ((row as HTMLElement | null)?.offsetHeight ?? 0) };
  };
  /** What was asked over `row` is in view, and would not be if the page moved on by this much. */
  const takesQuestion = (row: Element, by: number) => {
    const at = askedOver(row).at - follow.top;
    return at >= 0 && at < by;
  };

  /**
   * Where the view, at `was` now, stands for an answer that begins at `start` under what was asked: with what is over
   * it as that was when it was put there (`low`).
   * A page that still fits is not scrolled just to reserve space for unwritten lines, as long as there is room for `few`.
   * Until the answer comes (`waits`) there is nothing in view but what was asked: it stays there in any case.
   */
  function placeFor(was: number, start: number, asked: { at: number; end: number }, line: number, few = 0, waits = false) {
    const height = scroller.clientHeight - low;
    if (was + height - start >= (was > REPIN ? 12 : few) * line) return was;
    // Space for the copy row, the place of the line under it and an extra wrap on narrow screens.
    const top = start - height + Math.min(height, 12 * line + 68 + linePlace(content) + (scroller.clientWidth < 400 ? line : 0));
    // What was asked stays in view if it is, unless not even the first lines of the answer would fit under that. A question too
    // long for both does with its last lines, if the answer begins right under them.
    const all = Math.max(was, asked.at - 16), last = Math.max(all, asked.end - 4 * line), fits = (at: number) => at + height - start >= 4 * line;
    const under = start - asked.end < 4 * line && asked.end - 2 * line >= was;
    const keep = asked.at >= was && fits(all) ? all : waits || (under && fits(last)) ? last : top;
    return Math.min(top, keep);
  }
  // Make room once, before the first line can be read. Short replies grow into this space
  // without chasing every line. An answer arriving in one burst can already need more.
  const place = () => {
    const row = room?.row;
    low = 0;
    if (!row) return;
    const was = follow.top;
    const start = Math.floor(placeOf(row)!);
    reserve(placeFor(was, start, askedOver(row), parseFloat(getComputedStyle(row).lineHeight) || 24));
    // The footer and prose trade places before paint. Never hide text while moving. (Heights are whole pixels, the view
    // stands between two on most phones: where it is there already, nothing moves for that.)
    const to = Math.min(start, endTop());
    if (Math.abs(to - was) > .5) follow.scrollTo(to);
    room!.at = undefined;
    hold();
  };
  /** Whether the page has been seen with its reply known: what starts from then on starts on this screen. */
  let watching = false;
  /** Tell the state about the reply once its first part is drawn (an empty part draws nothing yet). */
  const noteReply = () => {
    const r = last;
    if (!watching || !r?.rows || r.id === view.reply || r.id === view.pending) return;
    const row = replyRows()[0];
    if (!row || !boxOf(row)) return;
    // Complete, it can have the note before it over it again: what is held is its own opening all the same.
    if (room?.row && (room.mine || !host.working()) && !view.pending && view.mode !== "reading") return dispatch({ type: "noted", id: r.id });
    if (view.mode !== "reading") room = { el: row, row };
    dispatch({ type: "reply", id: r.id, resting: follow.gesturing });
  };

  // ── a disclosure the reader opens or closes ────────────────────────────
  /** The first line of a turn, by its fold's key: its plan's, else its own (a hidden one is no line to show). */
  const headOf = (key: string) => content.querySelector<HTMLElement>(`[data-fold="${CSS.escape(key)}"] .turn-fold-head:not([hidden])`);
  /**
   * What was pressed, and where it stays: where it was before anything ran. A turn's line (`fold`) says itself when
   * it is drawn the other way than it was tapped (`was`). Anything else is given a moment (`until`).
   */
  let toggled: { el: HTMLElement; fold?: string; was: string | null; top: number; until: number; opens: boolean; rises?: Rising } | null = null;
  /**
   * The one reason for what was pressed to give way upward, and never past the top of the view: too little of what it
   * opened would be seen under it. A few lines of it are enough (`end`: where that ends in the window).
   * The line of a chat at work: what is going on now is at the list's end, so it goes on as the list grows, until
   * they scroll. Followed any further the line would leave, and with it the way to close it.
   */
  type Rising = { el: HTMLElement; end?: () => number };
  let rising: (Rising & { until: number }) | null = null;
  const rise = (ms = 0): boolean => {
    if (!rising?.el.isConnected || (rising.end ? performance.now() > rising.until : !host.live())) rising = null;
    if (!rising || follow.gesturing) return false;
    const { el, end } = rising;
    const box = scroller.getBoundingClientRect(), head = el.getBoundingClientRect();
    // The way back covers the view's end: some of what a tall step shows (its command and the first line of what it says
    // are whole above it), and never the step that runs, which ends the list.
    // (That is the last row, not the place kept under it.)
    const way = detached() ? covered(scroller) : 0;
    const hidden = (end ? Math.min(end() + way, head.bottom + 116 + covered(scroller)) : content.lastElementChild!.getBoundingClientRect().bottom + way) - box.bottom;
    const by = Math.min(head.top - box.top - 16, hidden + 8, follow.gap());
    // With enough of what it opened in view, what was pressed doesn't move by a pixel.
    if (by <= REPIN || (end && hidden <= 0)) return false;
    // To the end: no way back there for the moment it takes.
    if (follow.gap() - by <= REPIN) setDetached(false);
    follow.glideTo(scroller.scrollTop + by, reducedMotion() ? 0 : ms, () => {
      if (view.mode !== "reading") return;
      pickReading(el);
      // What came while it moved.
      rise();
    });
    return true;
  };
  // Before the control's own handler: that may already draw what it opens.
  const onToggle = (e: Event) => {
    const control = e.composedPath().find((n): n is HTMLElement => n instanceof HTMLElement && n.hasAttribute("aria-expanded") && content.contains(n));
    toggled = null;
    if (!control) return;
    rising = null;
    const was = control.ariaExpanded, closed = was != "true";
    // A tall visual opens downward from its own top, and closes at the control that closes it.
    const figure = closed && control.matches(".ivis-more") ? control.closest<HTMLElement>(".ivis") : null;
    // What is one tap further back goes in above the row under it, what is further on goes in below the row over it.
    const rest = control.closest(".work-earlier");
    // A long message of mine opens above its button, and its text stays. Closed again it stays too as long as its
    // beginning is in view: only from further down it is the button that stays, with all that is under it.
    const own = control.matches(".bubble-all") ? control.previousElementSibling! : null;
    const next = own ? (closed || own.getBoundingClientRect().top >= scroller.getBoundingClientRect().top) && own
      : rest?.classList.contains("work-more") ? rest.previousElementSibling : rest?.nextElementSibling;
    const el = figure || (next instanceof HTMLElement ? next : control);
    const fold = control.matches(".turn-fold-head") ? control.closest<HTMLElement>("[data-fold]")?.dataset.fold : undefined;
    const live = !!fold && !!control.closest(".turn-fold.live");
    // What is opened here is read from its top, whether or not it still fits.
    const opens = closed && !!(figure || next || live);
    const row = control.closest(".item, .need-card");
    const end = live || !row ? undefined : () => fold ? content.lastElementChild!.getBoundingClientRect().top : row.getBoundingClientRect().bottom;
    const rises = !closed || figure || next ? undefined : { el, end };
    // Pressed with the keyboard while it is out of view, it comes into view: folding up to it would leave an empty page.
    const box = scroller.getBoundingClientRect(), at = control.getBoundingClientRect();
    const into = at.bottom <= box.top ? box.top + 16 - at.top : at.top >= box.bottom ? box.bottom - 16 - at.bottom : 0;
    const now = toggled = { el, fold, was, top: el.getBoundingClientRect().top + into, until: Infinity, opens, rises };
    // What it changes is laid out with the next frame, however long that takes here. What comes a moment
    // later is still its own (a part that loads), anything after that is something else's.
    requestAnimationFrame(() => requestAnimationFrame(() => { now.until = performance.now() + 400; }));
    follow.pressed();
    // The heading supersedes the old reading point before the
    // mutation observer can chase a moving paragraph below it.
    history.releaseReading?.();
    if (away(view)) pickReading(el);
  };
  const atEnd = () => follow.gap() <= REPIN;
  /** Bring `el` (a place in it) to `above` px below the top of the view and read from there. */
  const showAt = (el: HTMLElement, above: number, place: HTMLElement | Range = el) => {
    history.releaseReading?.();
    toggled = rising = null;
    follow.scrollTo(scroller.scrollTop + place.getBoundingClientRect().top - scroller.getBoundingClientRect().top - above);
    if (atEnd()) dispatch({ type: "return" });
    else {
      dispatch({ type: "leave" });
      pickReading(el);
    }
  };
  /** After the layout that followed a toggle. Returns whether the heading was kept (nothing else may move then). */
  const settleToggle = (a: NonNullable<typeof toggled>) => {
    if (follow.gesturing || (!a.fold && performance.now() >= a.until) || !a.el.isConnected) return false;
    // It stays exactly where it was, and what it opened takes its space at once: sliding the rows
    // below from where they were would draw them over the opened text.
    const keep = () => rest(scroller.scrollTop + a.el.getBoundingClientRect().top - a.top);
    keep();
    // A turn at work opens with as many of its rows as there is room for: nothing has to move for them.
    // (The second time for the line that says how many were left out.)
    for (let i = 0; i < 2 && a.fold && a.opens; i++, keep()) {
      const over = fullTop() - scroller.scrollTop;
      const rows = [...content.querySelectorAll(".work-history")], first = rows[0]?.getBoundingClientRect().top;
      const at = over > 0 ? rows.findIndex(r => r.getBoundingClientRect().top - first >= over) : 0, n = at < 0 ? rows.length : at;
      if (!n || !host.shorter(a.fold, n)) break;
    }
    // An opened turn at work is read, whatever is opened and closed in it: following the end would take its line away.
    const line = host.live() ? content.querySelector<HTMLElement>(".turn-fold.live .work-head[aria-expanded=true]") : null;
    // With the end still in view the page follows it; anywhere else the reader reads from this heading.
    if (!a.opens && !line && atEnd()) {
      const row = host.live() ? room?.row : undefined;
      dispatch({ type: "return" });
      room = { el: a.el, row };
      meant = !!lead || !ends();
    } else {
      dispatch({ type: "leave" });
      pickReading(a.el);
      // (Closed again with its newest row in view, the work goes on up with what comes.)
      const newest = content.lastElementChild!.getBoundingClientRect().top <= scroller.getBoundingClientRect().bottom + REPIN;
      rising = a.rises ? { ...a.rises, until: performance.now() + 1500 } : line && a.was == "true" && newest ? { el: line, until: 0 } : null;
      rise(180);
    }
    return true;
  };

  /** The view as it was last laid out, and whether the page ended with it then: no room was kept under its last row.
   *  (Nobody asks that of a reader further up: what is written meanwhile is not measured for it.) */
  let full = true;
  const ends = () => !reserved || fullTop() >= follow.top - REPIN;
  const endBelow = () => placeOf(content.lastElementChild!)! > follow.top + scroller.clientHeight;
  const cut = (card: Element | null) => {
    const at = card?.getBoundingClientRect(), box = scroller.getBoundingClientRect();
    return !!at && (at.top < box.top - REPIN || at.bottom > box.bottom + REPIN);
  };
  /** Content or view changed size: before paint. */
  const settle = () => {
    // What is out of sight has no sizes to go by: it is put right as it comes back.
    if (!host.visible()) return;
    let by = edgeMoved();
    // Who stands at the end stays there, however the tile changes (a neighbour comes or goes, the message box grows, a
    // keyboard): no room is kept under it for that, and no opening is held.
    if (resized && full && view.mode === "following" && !follow.gesturing) {
      if (room) room = { el: room.el };
      reserve(0, 0);
      follow.scrollTo(endTop());
      by = 0;
    }
    if (toggled) {
      const a = toggled;
      // The part that draws opened turns loads with the first one opened, and draws its line anew.
      if (a.fold && !a.el.isConnected) a.el = content.querySelector<HTMLElement>(`[data-fold="${CSS.escape(a.fold)}"] .work-head`) ?? a.el;
      if (!a.fold || a.el.ariaExpanded != a.was) {
        toggled = null;
        if (settleToggle(a)) return;
      }
    }
    // The view went on in the page, and what is read is where it was in the view: that was the browser, not the reader.
    const a = follow.gesturing && scroller.scrollTop !== follow.top && held();
    if (a && Math.abs(a.el.getBoundingClientRect().top - edge!.at - a.at - by) < 1) follow.carried();
    noteReply();
    hold(by);
    // Observe the end even while detached: a reader can reach it just before a burst.
    const was = follow.top;
    follow.stick();
    // Where the end took the view it has its room at once: a card that goes with the next change lets nothing fall back.
    if (follow.top !== was) hold();
    keepReading(edge!.at);
    if (host.asks()) carded = true;
    if (view.mode === "reading") return;
    // A card that waits for them is never cut for the room under it, or for what is held over it: it stands at the end then.
    if (host.asks() && !follow.gesturing && !follow.gliding && cut(content.querySelector(".need-card"))) {
      room = null;
      reserve(0, 0);
      follow.scrollTo(endTop());
    }
    full = ends();
    // (Taken up by what came, it is no room any more.)
    if (full && !lead) meant = false;
  };

  // Changes above a reader can cancel out in height. Re-arm the same observer so
  // even those are measured together with any resize, after layout and before paint.
  const ro = new ResizeObserver(settle);
  const measure = () => {
    ro.unobserve(content);
    ro.observe(content);
  };
  // A final fold can happen between frames, after the last streamed layout.
  // Restore it in the same checkpoint, before the shorter page can be sampled.
  const measureReading = () => { if (host.visible()) host.running() ? measure() : keepReading(); };
  const watch = (el: HTMLDivElement) => {
    scroller = el;
    follow = new Follow(el, {
      repin: REPIN,
      // The reader's own scroll left the end, or came back to it (End, scrolling there).
      onChange: (following) => dispatch({ type: following ? "return" : "leave" }),
      // A coast decides the reading point. Never scroll back to a sample taken
      // while the browser was still moving the page.
      onSettle: () => {
        scroller.removeAttribute("data-scrolls");
        if (reserved > scroller.scrollTop) reserve(scroller.scrollTop);
        // The page's last line in view is its end for them, and no way back is offered there: while more is being written they
        // are taken through the empty space under it, and follow again. (Not from under a card they are about to press.)
        if (host.live() && !host.asks() && follow.short <= parseFloat(getComputedStyle(content).paddingBottom)) {
          dispatch({ type: "return" });
          return follow.glideTo(endTop(), reducedMotion() ? 0 : 180);
        }
        pickReading();
      },
      // Under a finger the page never gets too short for where it is: that would move it.
      onPress: () => { if (scroller.scrollTop > reserved) reserve(scroller.scrollTop); },
      // Read from where it went, or the next layout would take it back.
      onMoved: () => { if (view.mode === "reading" && !history.restoreReading) pickReading(); },
      // The finger lifts with the end still followed. A reply that began under it gets its room now,
      // written or already finished; one held meanwhile is measured in the view as it is now.
      onRest: () => {
        const was = view;
        dispatch({ type: "lift" });
        hold();
        // It moves the page under the finger, or brings the way back there: letting go presses nothing that came only now.
        if (was.pending || away(view) !== away(was)) ignoreRelease();
      },
      // A genuine wheel/key/touch scroll chooses a new reading anchor. Restoring
      // the old one here can interrupt native Home/PageUp and touch momentum.
      onReaderScroll: () => {
        if (view.mode === "holding") dispatch({ type: "leave" });
        toggled = rising = null;
        pickReading();
        scroller.toggleAttribute("data-scrolls", follow.gesturing);
        history.restoreReading = undefined;
        if (scroller.scrollTop < 200) showEarlier();
      },
    });
  };
  onCleanup(() => {
    alive = false;
    follow?.dispose();
    history.releaseReading?.();
    history.stopWatching?.();
  });
  // A tile that was out of sight (behind another one, on another page, in another mosaic) kept its page. Who read further up
  // goes on where they were. Who stood at the end finds it with all that came meanwhile, as in a chat just opened, and so
  // does who opened the chat by its name when there is something new.
  let left: { reads: boolean; called?: object } | undefined = host.visible() ? undefined : { reads: false };
  createEffect(on(createMemo(host.visible), (visible) => {
    const called = host.called(), was = left;
    if (!visible) {
      left = { reads: detached(), called };
      return void history.releaseReading?.();
    }
    // (As the pages begin to glide it is back in view before anybody was told that it went.)
    if (!was) return;
    left = undefined;
    if (was.reads && view.mode !== "following" && !(called && called !== was.called && host.news())) {
      if (view.mode === "reading") watchReading();
      return settle();
    }
    room = null;
    edge = undefined;
    reserve(0, 0);
    attach();
  }, { defer: true }));
  createEffect(on(host.story, () => {
    // The turn that my message began: it has its place in the chat now, and in the view it stays where it is.
    const row = room?.mine && ownRow();
    if (row && row !== room!.el) room = { ...room, el: row, row: room!.row && row };
    else dispatch({ type: "turn" });
  }));
  // The reply is known by its turn and the work before it: a different one means the turn worked
  // again after what it wrote (that was a report), and the next reply gets its own room.
  createEffect(on(host.reply, (r, prev) => {
    if (r === null) return;
    if (r) last = r;
    if (!watching) {
      // A reply already on the page when the chat is opened never started on this screen: the chat
      // opens at its end, and following goes on from there.
      watching = true;
      if (r?.rows) dispatch({ type: "noted", id: r.id });
      return;
    }
    // A streaming row can be temporarily absent during reconciliation. Only what it wrote
    // becoming a report, not its disappearance, ends the prose block.
    if (prev?.rows && r && !r.rows && prev.after !== r.after && !(room?.mine && room.row)) dispatch({ type: "work" });
    // Other words can stand where as many stood before, and then no layout says so.
    measure();
  }));

  onMount(() => {
    ro.observe(content);
    ro.observe(scroller);
    // While the page has room to spare its end takes that up: whatever changes above it changes its size.
    ro.observe(content.lastElementChild!);
    content.addEventListener("click", onToggle, true);
    // Pin once on mount. The observer owns later layout, including fonts loading.
    follow.stick();
    onCleanup(() => {
      content.removeEventListener("click", onToggle, true);
      ro.disconnect();
    });
  });

  return {
    watch,
    page: (el) => { content = el; },
    detached,
    fits: (key) => {
      // (Its own line, not its plan's above it.)
      const head = content.querySelector(`[data-fold="${CSS.escape(key)}"] .work-head`)?.getBoundingClientRect(), box = scroller.getBoundingClientRect();
      return Math.floor((head && head.top >= box.top ? box.bottom - head.bottom : box.height - 60) / ("touch" in document.documentElement.dataset ? 36 : 28));
    },
    attach,
    sent: () => {
      attach();
      const el = ownRow();
      // (What waits as a card is not in the chat yet.)
      if (!el?.matches(".unsent")) return;
      room = { el, mine: true, row: el.querySelector(".bubble-images, .msg-files") ? el : undefined };
      low = 0;
      if (room.row) dispatch({ type: "noted", id: "mine" });
      hold();
      meant = !ends();
      // (The box gets smaller as its files go: that is no other tile.)
      full = false;
    },
    asked: () => {
      if (view.mode === "reading") return;
      if (room) room.mine = undefined;
      dispatch({ type: "work" });
    },
    answered: () => { if (view.mode !== "following") attach(); },
    showEarlier,
    jumpTo: (target) => { dispatch({ type: "leave" }); void host.history("Could not find this message").then((m) => m?.jump(history, target)); },
    showLine: (key) => {
      const head = headOf(key);
      if (!head || !alive) return;
      head.focus({ preventScroll: true });
      showAt(head, 16);
    },
    showFigure: (el, place) => showAt(el, place ? scroller.clientHeight / 3 : Math.max(16, (scroller.clientHeight - el.offsetHeight) / 2), place),
    hand: () => follow.hand(),
    resized: (el) => {
      if (atEnd()) return void (view.mode === "reading" && dispatch({ type: "return" }));
      dispatch({ type: "leave" });
      pickReading(el);
    },
  };
}
