// The position of the page we want to show, in page CSS pixels. A new picture
// changes the offset we draw it at, not the position of the page on screen.
type Axis = "x" | "y";
type Point = { x: number; y: number };
type Page = { x: number | null; y: number | null; width: number; height: number; pageW?: number; pageH?: number };
type Sample = { sentAt?: number; seq?: number; pos: number };
type Gesture = {
  kind: "touch" | "wheel";
  axis: Axis;
  spot: Point;
  start: number;
  from: number;
  lastInput: number;
  lastMotion: number;
  initialTruth: number;
  lastEcho: number;
  echoedSeq?: number;
  negatives: number;
  confirmed: boolean;
  correction: number;
  pos: number;
  shown: number;
  direction: number;
  owned: boolean;
  stepAt: number;
  sent: number | undefined;
  history: Sample[];
  followed: boolean;
  released: boolean;
  settling: boolean;
  done: boolean;
  gaveUp?: boolean;
  cancelled?: boolean;
  velocity: number;
};

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const WHEEL_PAUSE = 140;
const FLICK_SLOWDOWN = 185;
const STEP_GAP = 24;
const DRAW_STEP = 24;

export class BrowserScroll {
  private page: Page | null = null;
  private gesture: Gesture | null = null;
  private misses: Point[] = [];
  private trusted = { x: false, y: false };
  private step?: { axis: Axis; position: number };
  private delay = 1000;
  private tickAt = 0;

  reset(newPage = false) {
    this.gesture = null;
    this.step = undefined;
    if (newPage) {
      this.page = null;
      this.misses = [];
      this.trusted = { x: false, y: false };
    }
  }

  private extent(axis: Axis) {
    return (axis === "x" ? this.page?.width : this.page?.height) ?? 0;
  }

  private end(axis: Axis) {
    const size = axis === "x" ? this.page?.pageW : this.page?.pageH;
    // A page can grow since the last layout check; don't clamp behind a real picture.
    return size == null ? Infinity : Math.max(0, this.page?.[axis] ?? 0, size - this.extent(axis));
  }

  private bound(axis: Axis, pos: number) {
    return clamp(pos, 0, this.end(axis));
  }

  frame(page: Page, now: number, inputSeq?: number) {
    const previous = this.page;
    this.page = page;
    if (previous && (page.pageW !== previous.pageW || page.pageH !== previous.pageH)) this.misses = [];
    const g = this.gesture;
    if (!g || g.cancelled) return;
    const truth = page[g.axis];
    if (truth == null || truth < 0 || page.width !== previous?.width || page.height !== previous.height) return this.reset();
    if (!g.owned && (g.shown - truth) * g.direction < 0) g.shown = truth;
    g.pos = this.bound(g.axis, g.pos);
    const moved = (truth - g.initialTruth) * g.direction >= 2;
    const sample = inputSeq === undefined ? undefined : g.history.find(s => s.seq === inputSeq);
    // Only a new echo of this drag can distinguish a nested scroll from the
    // document. A queued frame or a repeat of the same echo is not evidence.
    if (sample?.sentAt !== undefined && inputSeq !== undefined &&
        (g.echoedSeq === undefined || (inputSeq !== g.echoedSeq && ((inputSeq - g.echoedSeq) >>> 0) < 0x80000000))) {
      g.echoedSeq = inputSeq;
      g.lastEcho = now;
      this.delay = clamp(now - sample.sentAt, 16, 3000);
      const travel = (sample.pos - g.from) * g.direction;
      if (moved && travel >= 2) g.confirmed = true;
      if (!g.owned && g.followed && (truth - g.pos) * g.direction <= 0) {
        // The echoed move is already included in this picture. Keep only the
        // predicted travel from later moves; correct small slop gradually.
        g.correction = clamp(truth - sample.pos, -32, 32);
      }
      if (!(g.owned ? g.confirmed : g.followed) && !moved && travel >= 12 && Math.abs(truth - g.initialTruth) < 2) {
        if (++g.negatives === 2) {
          this.misses.push(g.spot);
          if (this.misses.length > 12) this.misses.shift();
          this.step = undefined;
          g.velocity = 0;
          g.gaveUp = g.settling = true;
          return true;
        }
      } else g.negatives = 0;
    }
    const change = truth - (previous[g.axis] ?? truth);
    if (Math.abs(change) >= 1) g.lastMotion = now;
    if (!g.followed && g.history.length && moved && (sample || change * g.direction > 0)) {
      g.followed = this.trusted[g.axis] = true;
      g.lastMotion = now;
      this.misses = this.misses.filter(p => Math.hypot(p.x - g.spot.x, p.y - g.spot.y) > 48);
      if (!g.released) {
        g.gaveUp = g.settling = g.done = false;
        return true;
      }
    }
  }

  move(kind: Gesture["kind"], dx: number, dy: number, point: Point, now: number) {
    if (!(dx || dy)) return;
    let g = this.gesture;
    if (kind === "wheel" && g?.owned) this.interrupt();
    if (!g || g.kind !== kind || g.released || (kind === "wheel" && now - g.lastInput > WHEEL_PAUSE)) {
      const axis = Math.abs(dx) > 1.35 * Math.abs(dy) ? "x" : "y";
      const truth = this.page?.[axis];
      if (truth == null || truth < 0 || this.end(axis) === 0) return;
      const pending = g?.owned && g.axis === axis && g.sent !== undefined && (g.sent - truth) * g.direction > 0 ? g.sent : undefined;
      const initialTruth = pending ?? truth;
      const from = pending === undefined && (truth === 0 || truth === this.end(axis)) ? truth : truth - this.shift()[axis];
      this.step = undefined;
      const spot = { x: point.x + (this.page?.x ?? 0), y: point.y + (this.page?.y ?? 0) };
      const blocked = this.misses.some(p => Math.hypot(p.x - spot.x, p.y - spot.y) <= 48);
      this.gesture = g = {
        // Earlier steps are already ordered before this input, even if the
        // picture hasn't reached us. Don't count their travel as this drag's.
        kind, axis, spot, from, start: now, lastInput: now, lastMotion: now,
        initialTruth,
        lastEcho: -Infinity, negatives: 0, confirmed: false, correction: 0,
        pos: from, shown: from, history: [], direction: 0,
        followed: false, released: false, settling: blocked, gaveUp: blocked, done: false, velocity: 0,
        owned: false, stepAt: -Infinity, sent: undefined,
      };
      this.tickAt = now;
    }
    const dt = now - g.lastInput;
    g.lastInput = now;
    if ((g.settling || g.done) && !g.gaveUp) return;
    const delta = g.axis === "x" ? dx : dy;
    const pos = this.bound(g.axis, g.pos + delta);
    if (pos === g.pos) {
      g.velocity = 0;
      if (!g.history.length) return;
      return this.record(g);
    }
    g.direction = Math.sign(delta);
    if (kind === "touch" && dt > 0) {
      const speed = clamp((pos - g.pos) / Math.max(8, dt), -1.55, 1.55);
      g.velocity = dt > 85 || Math.sign(speed) !== Math.sign(g.velocity) ? speed : g.velocity * 0.55 + speed * 0.45;
    }
    if (!g.history.length) g.start = now;
    g.pos = pos;
    return this.record(g);
  }

  private record(g: Gesture) {
    const sample: Sample = { pos: g.pos };
    g.history.push(sample);
    if (g.history.length > 256) g.history.shift();
    // A folded repeat doesn't get a sequence. The last move in its group does.
    return (seq: number, sentAt: number) => { sample.seq = seq; sample.sentAt = sentAt; };
  }

  /** A moving finger keeps the same coordinate offset. A new touch stops the old glide. */
  interrupt() {
    this.step = undefined;
    const g = this.gesture;
    if (g) {
      g.released = true;
      g.cancelled = true;
      g.gaveUp = false;
      g.settling = true;
    }
  }

  /** A trusted axis can start the glide before the drag's pictures arrive. */
  release(now: number, cancel: boolean, canOwn = false): boolean {
    const g = this.gesture;
    if (!g || g.kind !== "touch" || g.released) return false;
    g.released = true;
    if (cancel) {
      g.cancelled = true;
      g.gaveUp = false;
      g.settling = true;
    }
    if (cancel || now - g.lastInput > 75 || Math.abs(g.pos - g.from) < 18 || Math.abs(g.velocity) < 0.32) g.velocity = 0;
    const end = this.end(g.axis);
    const room = g.velocity > 0 ? end - g.pos : g.pos;
    const truth = this.page?.[g.axis] ?? g.shown;
    const displayed = truth - this.shift()[g.axis];
    g.owned = canOwn && !g.settling && !g.done && this.trusted[g.axis] && g.velocity !== 0 && end < Infinity && room >= 1;
    if (!g.owned && !g.followed) g.velocity = 0;
    if (g.owned) {
      // Keep the last finger move in the target, but start the curve at the
      // displayed position: the last move may not have painted yet.
      g.shown = this.bound(g.axis, displayed);
      if ((g.pos - g.shown) * g.direction < 0) g.pos = g.shown;
    }
    this.tickAt = now;
    return g.owned;
  }

  takeStep() {
    const step = this.step;
    this.step = undefined;
    return step;
  }

  tick(now: number): boolean {
    const g = this.gesture;
    if (!g || g.done) return false;
    const truth = this.page?.[g.axis];
    if (truth == null) return false;
    const dt = clamp(now - this.tickAt, 0, 34);
    this.tickAt = now;
    const wait = Math.max(1000, this.delay + 180);
    if (!g.settling && g.history.length) {
      if (g.owned) {
        // Hold the displayed finish until the matching frame arrives. If no
        // drag evidence ever arrives (e.g. a static page), only undo locally.
        if (now - Math.max(g.stepAt, g.lastEcho, g.lastInput) > wait ||
            (!g.velocity && g.sent !== undefined && Math.abs(g.sent - g.pos) <= 1 && Math.abs(g.sent - truth) <= 1)) g.settling = true;
      } else if (now - Math.max(g.lastEcho, g.lastMotion, g.start) > wait) {
        // There may be no screencast picture at all on a static page. Fade
        // the old guess but never remember a miss without echoed evidence.
        g.gaveUp = g.settling = true;
      } else if (g.followed && (g.released || g.kind === "wheel") && now - g.lastInput > WHEEL_PAUSE && Math.abs(g.pos + g.correction - truth) <= 1) {
        g.settling = true;
      }
    }
    let glide = false;
    if (!g.settling && g.released && Math.abs(g.velocity) > 0.06) {
      const decay = Math.exp(-dt / FLICK_SLOWDOWN);
      const distance = clamp(g.velocity * FLICK_SLOWDOWN * (1 - decay), -DRAW_STEP, DRAW_STEP);
      const from = g.pos;
      const pos = this.bound(g.axis, from + distance);
      glide = pos !== from;
      g.pos = pos;
      g.velocity = glide && Math.abs(g.velocity * decay) > 0.06 ? g.velocity * decay : 0;
    }
    const old = g.shown;
    if (g.settling) {
      g.shown += clamp((truth - g.shown) * (1 - Math.exp(-dt / 28)), -18, 18);
      if (Math.abs(truth - g.shown) <= 1) g.done = true;
    } else if (g.owned) {
      // Keep one displayed position across picture swaps. A raw drag image
      // may land ahead of it, or free up room that the stale picture didn't
      // have. Neither can change the next displayed position by more than
      // one draw's travel.
      const goal = (g.pos - truth) * g.direction < 0 ? truth : g.pos;
      const room = Math.max((g.shown - truth) * g.direction, this.extent(g.axis) / 2);
      const target = (goal - truth) * g.direction > room ? truth + room * g.direction : goal;
      g.shown += clamp(target - g.shown, -DRAW_STEP, DRAW_STEP);
      // Cancelling the native fling is speculative, scrolling the document
      // is not. A miss therefore needs no compensating host input, and a step
      // can never get ahead of what the device has already shown.
      if (g.confirmed && (now - g.stepAt >= STEP_GAP || !g.velocity)) {
        const position = Math.round(g.shown);
        if ((position - (g.sent ?? truth)) * g.direction > 0) {
          this.step = { axis: g.axis, position };
          g.sent = position;
          g.stepAt = now;
        }
      }
    } else if (g.history.length) {
      const age = Math.max(0, (g.released ? g.lastInput : now) - g.start);
      const eased = 1 - Math.exp(-(age + 7) / 18);
      // Start cautiously, then keep moving while the first answer is in
      // flight. Don't make the finger hit a wall at the initial soft cap.
      const allowance = 56 + (g.negatives ? 0 : Math.max(0, age - 195) * 0.95);
      const guess = this.trusted[g.axis] ? g.pos + g.correction : g.from + clamp(g.pos - g.from, -allowance, allowance) * eased;
      const goal = this.bound(g.axis, guess);
      g.shown = g.released ? g.shown + clamp(goal - g.shown, -DRAW_STEP, DRAW_STEP) : goal;
      if ((g.shown - truth) * g.direction < 0) g.shown = truth;
      if (!glide && (g.released || g.kind === "wheel") && now - g.lastInput >= WHEEL_PAUSE && Math.abs(g.pos - truth) <= 1) {
        g.settling = true;
      }
    }
    // A held finger (or a move out of a known end) can wake the model later.
    if (g.done) return old !== truth;
    return g.settling || g.history.length > 0;
  }

  shift(): Point {
    const g = this.gesture;
    if (!g || g.done) return { x: 0, y: 0 };
    const truth = this.page?.[g.axis];
    // The first picture after navigation can precede the page-size reply.
    // Missing bounds aren't evidence of scroll room. Older hosts can still
    // teach us once this gesture visibly moves the document.
    const end = this.end(g.axis);
    if (truth == null || end === 0 || (end === Infinity && !g.followed)) return { x: 0, y: 0 };
    // Native motion stays authoritative when the device isn't driving it.
    const lead = clamp((g.shown - truth) * g.direction, 0, this.extent(g.axis) / 2);
    const delta = g.owned ? truth - g.shown : -g.direction * lead || 0;
    return g.axis === "x" ? { x: delta, y: 0 } : { x: 0, y: delta };
  }
}
