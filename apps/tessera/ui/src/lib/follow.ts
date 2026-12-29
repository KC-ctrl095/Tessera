// Follow the end until a reader's gesture leaves it. Scroll events alone are not intent:
// engines send them after layout clamping, anchoring and programmatic moves, sometimes delayed
// or coalesced. Only wheel, touch, scrollbar/selection drag or paging keys arm a reader scroll.
// During a gesture (including its momentum), never move the scroller: only the browser may (`carried`).
// A gesture that comes to within `repin` of the end resumes following: the end as it was painted, or as
// it was when the reader last pushed, because output can go on arriving faster than the scroll gets
// there. So does one that pushes further than the page goes.

export interface FollowOptions {
  /** Within this distance of the end, a finished scroll gesture re-attaches (px). */
  repin?: number;
  /** Following started, stopped or was requested explicitly (End). */
  onChange?: (following: boolean) => void;
  /** Capture the view just reached by the reader. */
  onReaderScroll?: () => void;
  onSettle?: () => void;
  /** A finger or the pointer's button went down on it. */
  onPress?: () => void;
  /** While not following, something else than a gesture moved the view (Tab to a control further down). */
  onMoved?: () => void;
  /** A touch or a scroll of the reader's ended with the end still followed (before the view goes back to it). */
  onRest?: () => void;
}

/** How long after the last scroll event a gesture counts as over (ms). */
const SETTLE_MS = 140;
/** A finger rolls back a little as it lifts, and the page with it, which had run ahead of it: less than a line is no turn (px). */
const TURN = 16;

export class Follow {
  following = true;
  /** A finger is on the scroller. */
  touching = false;
  private repin: number;
  /** The wheel's reading point. Other gestures read from the top edge. */
  wheel?: WheelEvent;
  /** Our last write remains recognizable through duplicate/delayed scroll events. */
  private own = Number.NaN;
  private lastTop = 0;
  private reader = false;
  /** The reader's last way down: where it began, how far it has come, and how far before the end it stopped. */
  private from = 0;
  private low = 0;
  private stopped = Number.POSITIVE_INFINITY;
  /** In this gesture they only pushed down, also where the push isn't the chat's (`consumed`) or a page tells of it. */
  private downward = false;
  private gestureEnd = 0;
  /** Where the end was at the reader's last push, if that was towards it, and when that was. */
  private pushed = { end: 0, at: -Infinity };
  /** Where all of the reader's push would have taken the view. */
  private aimed = 0;
  private pressY: number | null = null;
  /** Gap at a genuine reader scroll, not at a later layout clamp. */
  private gapAtScroll = Number.POSITIVE_INFINITY;
  private end = 0;
  private beforeResize: { top: number; gap: number } | null = null;
  /** Cumulative touch travel, so a slow drag in either direction counts. */
  private startY = 0;
  private lastY = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private off: (() => void)[] = [];
  /** Where the touches now on the scroller started (their events go there). */
  private watched = new Map<EventTarget, () => void>();
  private glide?: { frame: number; top: number; done?: () => void };
  /** When a page in the chat last said that the reader's hand is on it. */
  private page = -Infinity;
  /** Where a scroll had led that was nobody's, so far, and was put back, and when that was. */
  private undone = { top: 0, at: -Infinity };

  constructor(
    readonly el: HTMLElement,
    private o: FollowOptions = {},
  ) {
    this.repin = o.repin ?? 24;
    this.lastTop = el.scrollTop;
    this.end = Math.max(0, el.scrollHeight - el.clientHeight);
    const on = <K extends keyof HTMLElementEventMap>(t: EventTarget, type: K | string, fn: (e: never) => void, opts?: AddEventListenerOptions) => {
      t.addEventListener(type, fn as EventListener, opts);
      this.off.push(() => t.removeEventListener(type, fn as EventListener, opts));
    };
    on(el, "wheel", (e: WheelEvent) => {
      if (e.deltaY < 0) this.downward = false;
      if (e.ctrlKey || !e.deltaY || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      if (this.consumed(e.target, e.deltaY)) return;
      this.wheel = e.isTrusted ? e : undefined;
      this.gesture(e.deltaY > 0, e.deltaY);
    }, { passive: true });
    // Pointer moves too: some engines send no touch moves once the browser scrolls by itself. (Told both ways it is one move.)
    const fingerAt = (y: number, target: EventTarget | null) => {
      const dy = this.lastY - y;
      this.lastY = y;
      if (dy < 0) this.downward = false;
      if (dy && Math.abs(y - this.startY) > 3 && !this.consumed(target, dy)) {
        this.wheel = undefined;
        this.gesture(dy > 0, dy);
      }
    };
    const touchMove = (e: TouchEvent) => {
      if (e.touches.length === 1) fingerAt(e.touches[0].clientY, e.target);
    };
    const released = () => {
      if (this.reader) this.settle();
      else {
        this.o.onRest?.();
        this.stick();
      }
    };
    const touchEnd = (e: TouchEvent) => {
      if (e.touches.length) return;
      this.touching = false;
      this.unwatchTouch();
      released();
    };
    on(el, "touchstart", (e: TouchEvent) => {
      if (!this.touching) this.startY = this.lastY = e.touches[0]?.clientY ?? 0;
      this.touching = true;
      this.o.onPress?.();
      // A touch's events keep going to where it started, even once that is gone from the page (the
      // block being written is redrawn under the finger) and they no longer reach the scroller:
      // listen there.
      const t = e.target;
      if (t && !this.watched.has(t)) {
        const opts = { passive: true };
        t.addEventListener("touchmove", touchMove as EventListener, opts);
        t.addEventListener("touchend", touchEnd as EventListener, opts);
        t.addEventListener("touchcancel", touchEnd as EventListener, opts);
        this.watched.set(t, () => {
          t.removeEventListener("touchmove", touchMove as EventListener);
          t.removeEventListener("touchend", touchEnd as EventListener);
          t.removeEventListener("touchcancel", touchEnd as EventListener);
        });
      }
    }, { passive: true });
    on(el, "pointermove", (e: PointerEvent) => {
      if (this.touching && e.pointerType !== "mouse" && e.isPrimary) fingerAt(e.clientY, e.target);
    }, { passive: true });
    on(el, "keydown", (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("textarea, input, [contenteditable], select")) return;
      this.wheel = undefined;
      // Like End, Home is a destination, not a smooth gesture. On a large
      // streaming chat native paging can outlive the scroll events that arm it,
      // so a later layout restores a point halfway through the journey.
      if (e.key === "Home" && t === el && !e.shiftKey && !e.defaultPrevented && !this.touching && this.pressY === null && el.scrollHeight > el.clientHeight) {
        e.preventDefault();
        clearTimeout(this.timer);
        this.reader = false;
        this.set(false);
        this.scrollTo(0);
        this.o.onReaderScroll?.();
      }
      else if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home" || (e.key === " " && e.shiftKey)) this.gesture();
      // End: "take me to the latest" (a smooth scroll there would land short of a growing end).
      else if (e.key === "End") {
        e.preventDefault();
        this.attach();
      }
      else if (e.key === "PageDown" || e.key === "ArrowDown" || e.key === " ") this.gesture(true);
    });
    on(el, "pointerdown", (e: PointerEvent) => {
      if (e.button !== 0 || e.pointerType === "touch") return;
      this.pressY = e.clientY;
      this.o.onPress?.();
      this.wheel = undefined;
      // A resting pointer already pauses placement. A scrollbar drag also arms scrolling.
      if (e.target === el && e.clientX >= el.getBoundingClientRect().right - 16) {
        this.gesture();
      }
    });
    on(window, "pointermove", (e: PointerEvent) => {
      // A selection drag, including outside the transcript's edge.
      if (this.pressY !== null && e.buttons === 1 && Math.abs(e.clientY - this.pressY) > 3) this.gesture();
    }, { passive: true });
    const up = () => {
      if (this.pressY === null) return;
      this.pressY = null;
      released();
    };
    on(window, "pointerup", up);
    on(window, "pointercancel", up);
    on(el, "scroll", () => this.onScroll(), { passive: true });
  }

  /** Wait for touch momentum and wheel/key paging to finish before installing older rows. */
  get gesturing() { return this.touching || this.pressY !== null || this.reader; }
  /** Distance from the end (px). */
  gap() {
    return this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight;
  }

  /** Moves the scroller ourselves (not the reader). */
  scrollTo(top: number) {
    this.stopGlide();
    this.write(top);
  }

  /** One eased move of ours is running (`glideTo`). */
  get gliding() { return !!this.glide; }
  /** How far it still goes (px). */
  get ahead() { return this.glide ? this.glide.top - this.el.scrollTop : 0; }

  /** A block can grow before its opening lands. Keep the same easing and deadline. */
  aim(top: number) {
    if (this.glide) this.glide.top = top;
  }

  /** Where our last move or the reader's last scroll left the view, before any layout clamp since. */
  get top() { return this.lastTop; }
  /** How far before the end, as it was painted then, the reader's way down stopped, if it led most of the way there. */
  get short() { return this.low - this.from > this.stopped ? this.stopped : Infinity; }

  /**
   * An eased move of ours to `top` over `ms`. The reader's touch, wheel or drag ends it where it
   * is, and so does any other move of ours. `done` runs once, however it ends.
   */
  glideTo(top: number, ms: number, done?: () => void) {
    this.stopGlide();
    const from = this.el.scrollTop;
    if (ms <= 0 || Math.abs(top - from) < 1) {
      this.write(top);
      done?.();
      return;
    }
    const at = performance.now();
    const step = (now: number) => {
      if (this.gesturing) return this.stopGlide();
      const t = Math.min(1, Math.max(0, now - at) / ms);
      // Sine in and out: no lurch on the first frame, no jolt on landing.
      this.write(from + (this.glide!.top - from) * (0.5 - Math.cos(Math.PI * t) / 2));
      if (t < 1) this.glide!.frame = requestAnimationFrame(step);
      else {
        this.stopGlide();
        this.stick();
      }
    };
    this.glide = { frame: requestAnimationFrame(step), top, done };
  }

  /**
   * To the end, when following. Never while a finger is on the scroller: the browser may be
   * scrolling for it before any touch event says so, and a move of ours would undo the reader's.
   */
  stick() {
    const painted = this.end;
    const top = this.observeEnd();
    if (!this.following || this.gesturing || this.glide || this.end - top <= 0.5) return;
    if (top < this.lastTop - 0.5 && this.byHand()) {
      // The reader's scroll, its event still to come.
      this.end = painted;
      this.onScroll();
    } else this.scrollTo(this.end);
  }

  /** Follow the end again (the reader asked: "jump to latest", sending a message). */
  attach() {
    clearTimeout(this.timer);
    this.reader = false;
    // The transcript may be holding a reply or waiting to place it. End wins either way.
    this.set(true);
    this.observeEnd();
    // Cancel an older smooth-scroll animation even if it has not moved off the end yet.
    if (!this.gesturing) this.scrollTo(this.end);
  }

  /**
   * The reader's hand is on a page in the chat (its own events stay in there), says the page: a scroll
   * that comes now is theirs, and so is one that came a moment ago: on a busy device it can be here before the
   * page's word. Its word alone holds nothing up, however often it is given.
   */
  hand() {
    this.page = performance.now();
    this.downward = false;
    const { top, at } = this.undone;
    this.undone.at = -Infinity;
    if (this.page - at > 100 || !this.following || this.gesturing) return;
    this.el.scrollTop = top;
    this.onScroll();
  }
  private byHand() { return performance.now() - this.page < SETTLE_MS; }

  /** The press that just ended was on a control: the few pixels it moved on the way were no scroll. */
  pressed() {
    if (this.touching || this.pressY !== null) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.reader = false;
  }

  /**
   * The browser moved the view along with what changed height over it (`overflow-anchor`), in the middle of the reader's
   * scroll. It was no scroll of theirs, and the end is as far away as it was.
   */
  carried() {
    const by = this.el.scrollTop - this.lastTop;
    this.own = this.lastTop += by;
    this.from += by;
    this.low += by;
    this.end += by;
    this.gestureEnd += by;
    this.aimed += by;
    if (this.pushed.end) this.pushed.end += by;
  }

  /** Sets the state without moving anything. */
  set(v: boolean, notify = true) {
    this.following = v;
    // A new state: only the reader's scrolls from now on count for coming back.
    this.gapAtScroll = Number.POSITIVE_INFINITY;
    this.end = Math.max(0, this.el.scrollHeight - this.el.clientHeight);
    this.beforeResize = null;
    if (notify) this.o.onChange?.(v);
  }

  dispose() {
    if (this.glide) cancelAnimationFrame(this.glide.frame);
    this.glide = undefined;
    clearTimeout(this.timer);
    for (const f of this.off) f();
    this.off = [];
    this.unwatchTouch();
  }

  private write(top: number) {
    this.el.scrollTop = top;
    this.own = this.el.scrollTop;
    this.lastTop = this.own;
  }

  private stopGlide() {
    const g = this.glide;
    if (!g) return;
    this.glide = undefined;
    cancelAnimationFrame(g.frame);
    g.done?.();
  }

  private unwatchTouch() {
    for (const off of this.watched.values()) off();
    this.watched.clear();
  }

  /** Ignore a gesture consumed inside a code block, tool output or another nested scroller. */
  private consumed(target: EventTarget | null, dy: number) {
    for (let n = target instanceof Element ? target : null; n && n !== this.el; n = n.parentElement) {
      if (n instanceof HTMLElement && n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) {
        if (dy < 0 ? n.scrollTop > 0 : n.scrollTop + n.clientHeight < n.scrollHeight - 1) return true;
      }
    }
    return false;
  }

  /** The reader pushes, `down` the page or not, `by` so many pixels where that is known. */
  private gesture(down = false, by = 0) {
    const top = this.el.scrollTop, end = Math.max(0, this.el.scrollHeight - this.el.clientHeight);
    // (The browser can have moved the page for this push before it tells of it.)
    const from = Math.min(top, this.lastTop);
    this.aimed = (down && this.reader ? Math.max(this.aimed, from) : from) + by;
    // Past the end it is the end they ask for, wherever they come to rest: the browser holds the scroll to the end it
    // drew last, and on a busy device that is some frames old.
    this.pushed = { end: this.aimed >= end ? 0 : end, at: down ? performance.now() : -Infinity };
    if (!this.reader) {
      this.gapAtScroll = Number.POSITIVE_INFINITY;
      this.beforeResize = null;
      this.end = this.gestureEnd = end;
      this.from = this.low = from;
      this.stopped = Number.POSITIVE_INFINITY;
      this.downward = true;
    }
    this.downward &&= down;
    this.reader = true;
    // Down from the end nothing scrolls, and so no event says that they are there.
    if (down && !this.following && end - top <= this.repin) this.gapAtScroll = 0;
    this.stopGlide();
    this.settle();
  }

  /** One timer per gesture, not a polling loop; scroll events extend it through momentum. */
  private settle() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.touching || this.pressY !== null) return;
      // Some engines deliver the gesture's scroll event after this timer. Account for its
      // actual position first, while intent is still armed, rather than snapping it back.
      if (this.reader && Math.abs(this.el.scrollTop - this.lastTop) > 0.5) {
        this.onScroll();
        if (this.timer !== undefined) return;
      }
      this.reader = false;
      // Layout alone never reattaches a reader. Use where their last scroll landed.
      if (!this.following && this.gapAtScroll <= this.repin) this.attach();
      else if (this.following) {
        this.o.onRest?.();
        this.stick();
      }
      else this.o.onSettle?.();
    }, SETTLE_MS);
  }

  /** Remember a return to the painted end before a same-frame content burst hides it. */
  private observeEnd() {
    const top = this.el.scrollTop;
    const end = Math.max(0, this.el.scrollHeight - this.el.clientHeight);
    if (this.reader && end >= this.end && Math.abs(top - this.lastTop) > 0.5) {
      const gap = Math.max(0, this.end - top);
      this.beforeResize = { top, gap: Math.min(gap, this.beforeResize?.top === top ? this.beforeResize.gap : Infinity) };
    }
    this.end = end;
    return top;
  }

  private onScroll() {
    const top = this.el.scrollTop;
    const end = Math.max(0, this.el.scrollHeight - this.el.clientHeight);
    const mine = Math.abs(top - this.own) < 1 && Math.abs(top - this.lastTop) < 1;
    const up = top < this.lastTop - 0.5;
    const down = top > this.lastTop + 0.5;
    const gap = Math.max(0, end - top);
    if (!this.reader && (down || (up && gap >= 1)) && this.byHand()) {
      const painted = this.end;
      this.wheel = undefined;
      this.gesture();
      this.gestureEnd = this.end = painted;
    }
    // On a busy device the scroll of a wheel or a throw can arrive after its gesture counted as over.
    const coasts = down && performance.now() - this.pushed.at < 1000;
    if (coasts) this.pushed.at = performance.now();
    const pushed = coasts ? Math.max(0, this.pushed.end - top) : Infinity;
    const readerGap = this.following ? Math.max(0, this.gestureEnd - top)
      : (up || down) && end >= this.end
        ? Math.min(gap, Math.max(0, this.end - top), pushed, this.beforeResize?.top === top ? this.beforeResize.gap : Infinity)
        : gap;
    const clamped = up && gap < 1;
    const near = this.end - this.lastTop <= this.el.clientHeight;
    this.beforeResize = null;
    this.end = end;
    this.lastTop = top;
    if (mine || clamped) return;
    if (!this.reader) {
      // An unowned scroll is still not user intent. Correct it without changing follow state.
      if (up && this.following) this.undone = { top, at: performance.now() };
      this.stick();
      // Away from the end there is nothing to correct: the keyboard's focus, a find or a screen reader went there.
      if (!this.following) {
        if (pushed <= this.repin) this.attach();
        else this.o.onMoved?.();
      }
      return;
    }
    if (!up && !down) return;
    this.settle();
    // Up while they only push down is none of theirs near the end: with a line that comes, the browser can lose the end it had reached.
    if (up && this.downward && near) return;
    if (this.following && up && readerGap > this.repin) this.set(false);
    this.gapAtScroll = down ? readerGap : Infinity;
    if (down) this.low = Math.max(this.low, top);
    else if (this.low - top > TURN) this.from = this.low = top;
    this.stopped = readerGap;
    // Capture before layout corrections run, not in a later animation frame.
    if (!this.following) this.o.onReaderScroll?.();
  }
}
