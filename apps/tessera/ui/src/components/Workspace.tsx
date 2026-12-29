import { afterMotion, motionMs, move } from "../lib/motion";
import { For, Match, Show, Switch, batch, createComputed, createEffect, createMemo, createSignal, lazy, on, onCleanup, onMount, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { liveDrag, press, tileParts, type Landing } from "../lib/dragState";
import { requestClosePane } from "../lib/actions";
import { keyboard } from "../lib/frameMemory";
import { prefs } from "../lib/prefs";
import { stateWords } from "../lib/chatState";
import { gapBefore, partAt, rowOf, shiftTo } from "../lib/row";
import { botById, chatInfo, isBusy, state } from "../lib/store";
import { isDesktopApp } from "../lib/native";
import { overviewOpen, setDrawerOpen, setOverviewOpen } from "../lib/ui";
import { clamp, reducedMotion, touchUi } from "../lib/util";
import {
  READ,
  equalizeDivider,
  focusBeside,
  focusPane,
  ghosts,
  forgetGhost,
  isPrivatePane,
  moveToWorkspace,
  movePane,
  newChat,
  quietly,
  regionRect,
  setDividerRatio,
  setDualRatio,
  setSeenPanes,
  setShownPanes,
  snapToRegion,
  toggleMaximize,
  workspace,
  type DividerGeom,
  type Rect,
} from "../lib/workspace";
import { BotAvatar } from "./bots";
import { ChatPane } from "./chat/ChatPane";
import { BoardSlot } from "./board/BoardSlot";
import { WebViewSlot } from "./board/WebViewSlot";
import { paneCard } from "./paneCard";
import { Icon } from "./icons";
import { StateSign } from "./StateLine";
import { ALT, TopBar } from "./TopBar";
import { PaneContext } from "./PaneContext";
import { onDemand, type OnDemand } from "../lib/onDemand";

/** A note tile (and its styles): loaded with the first note shown, or soon after start when there are notes. */
export const noteTile = onDemand(() => import("./notes/NoteTile"));
/** What could fill the space a snapped tile left over: with the first such space, or soon after start. */
export const assistTile = onDemand(() => import("./board/AssistTile"));
/** A chat file being read: loaded the first time one opens. */
const FileTile = lazy(() => import("./files/FileTile").then((m) => ({ default: m.FileTile })));
const TerminalTile = lazy(() => import("./terminal/TerminalTile").then((m) => ({ default: m.TerminalTile })));

const MIN_PANE_PX = 240;
const TABS_H = 34;

const EPS = 1e-4;

/** Something one writes in, maybe in a page an agent shows: on a touch screen its keyboard comes up for it. */
const takesText = (el: Element | null) => !!el?.matches('textarea, input, [contenteditable="true"], iframe');

export function Workspace(props: { drawer: boolean }) {
  let area!: HTMLDivElement;
  const size = workspace.areaSize;
  const paneIds = createMemo(() => Object.keys(workspace.panes), undefined, {
    equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
  });
  const dividerIds = createMemo(() => workspace.geometry().dividers.map((d) => d.id), undefined, {
    equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
  });
  const dividerMap = createMemo(() => new Map(workspace.geometry().dividers.map((d) => [d.id, d])));
  const mode = workspace.mode;
  const order = workspace.order;
  const count = () => order().length;
  const multi = () => count() > 1;
  const tiled = () => mode() === "tile";
  const monocle = () => tiled() && workspace.layoutKind() === "monocle" && multi() && !workspace.maximized();
  /** A foldable's whole screen for one tile at a time (the button in its header); the same again: two side by side. */
  const solo = createMemo(() => mode() === "dual" && multi() && !!workspace.maximized());
  /** Elsewhere: one tile in front of the others, over the whole mosaic. */
  const front = createMemo(() => tiled() && multi() && !!workspace.maximized());
  const visibleCount = () => (mode() === "mobile" || solo() ? 1 : mode() === "dual" ? clamp(count(), 1, 2) : count());
  const gap = () => (mode() === "mobile" ? 0 : prefs.gaps);

  // ── the row (phones, foldables): pages of one or two tiles ─────────────
  const [page, setPage] = createSignal(0);
  const [dragX, setDragX] = createSignal(0);
  const [swiping, setSwiping] = createSignal(false);
  const [resizing, setResizing] = createSignal(false);
  /** Where the pair stood when one of the two got the screen to itself: it comes back there. */
  let pair = -1;
  /** The first tile on screen: the page last turned to, with the focused tile on it (not while one is carried across pages). */
  const start = createMemo(() => {
    const vis = visibleCount();
    let s = page();
    if (!tiled() && !liveDrag()) {
      const i = Math.max(0, order().indexOf(workspace.focused() ?? ""));
      if (vis === 2 && pair >= 0 && (i === pair || i === pair + 1)) s = pair;
      s = clamp(s, i - vis + 1, i);
    }
    return clamp(s, 0, Math.max(0, count() - vis));
  });
  let was = { vis: 0, at: 0 };
  createEffect(() => {
    if (tiled() || liveDrag()) return;
    const at = start(), vis = visibleCount();
    if (vis > 1) pair = -1;
    else if (was.vis > 1) pair = was.at;
    was = { vis, at };
    setPage(at);
  });
  // A keyboard on the screen takes the lower part of it while somebody writes. The mosaic stays laid out for the whole (a chat
  // pressed now has its place there too), and a tile that is too low to be read then has all the height that is left for as
  // long as it is written in: what is above or below it waits behind it.
  /** The height that is left over the keyboard. 0: none is up. */
  const [left, setLeft] = createSignal(0);
  const [writing, setWriting] = createSignal<string>();
  const tall = createMemo(() => {
    const id = writing(), all = workspace.geometry().panes, r = id && id === workspace.focused() && !workspace.maximized() && all.get(id);
    if (!left() || !r || r.h > 1 - EPS || r.h * left() >= READ.h) return;
    let { x, w } = r;
    // (What it would cover in part waits behind it as well.)
    for (let had = 0; had !== w; ) {
      had = w;
      for (const o of all.values()) if (o.x < x + w - EPS && o.x + o.w > x + EPS) [x, w] = [Math.min(x, o.x), Math.max(x + w, o.x + o.w) - Math.min(x, o.x)];
    }
    return { id, x, y: 0, w, h: 1 };
  });
  const behind = (r: Rect) => { const t = tall(); return !!t && r.x > t.x - EPS && r.x + r.w < t.x + t.w + EPS; };
  // One tile takes the whole screen at once. The others get their new width when it has covered them, not in full view.
  const [covered, setCovered] = createSignal(true);
  let covering: ReturnType<typeof setTimeout> | undefined;
  createComputed(on(solo, (s) => {
    clearTimeout(covering);
    setCovered(!s || reducedMotion());
    if (!covered()) covering = setTimeout(() => setCovered(true), motionMs("--t-slow") + 32);
  }, { defer: true }));
  onCleanup(() => clearTimeout(covering));
  const row = createMemo(() => rowOf({
    tiles: count(), width: size().w, gap: gap(), share: workspace.dualRatio(),
    side: visibleCount() > 1 ? 2 : 1,
    full: covered() ? undefined : (i) => order()[i] === workspace.maximized(),
  }));

  onMount(() => {
    // Not while a finger is on the screen: what it presses must not move away before it is lifted and the press is told of.
    let held = false;
    const field = () => { const el = document.activeElement; if (!held && takesText(el)) setWriting(el!.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId); };
    /** What the system keeps of the screen for itself (`bars`). Its keyboard is what takes a good deal more while somebody writes
     *  (`keys`), and it can come back seconds after the screen was turned: no clock says which it is. (A window made lower with
     *  the focus in a field is taken for it as well. That does no harm, and it ends with the focus.) */
    let bars = 0, keys = 0;
    const measure = () => {
      const off = Math.max(0, screen.height - window.innerHeight), w = area.clientWidth, h = area.clientHeight, all = size(), el = document.activeElement;
      if (off < bars + 100 || !(touchUi() && !isDesktopApp && takesText(el))) bars = off;
      keyboard.takes = keys = off - bars;
      if (keys && el?.tagName === "IFRAME") field();
      const high = h + (tiled() ? keys : 0);
      batch(() => { setLeft(tiled() && keys ? h : 0); workspace.setAreaSize({ w, h: keys && Math.abs(high - all.h) < 3 ? all.h : high }); });
    };
    const ro = new ResizeObserver(measure);
    ro.observe(area);
    const lifted = () => setTimeout(() => { held = false; field(); }, 60);
    const ear = new AbortController(), on = { capture: true, signal: ear.signal };
    document.addEventListener("focusin", field, on);
    document.addEventListener("pointerdown", () => { held = true; }, on);
    document.addEventListener("pointerup", lifted, on);
    document.addEventListener("pointercancel", lifted, on);
    // (The window itself can have got lower meanwhile. And the new size of a turned screen can be known a moment later than the page's.)
    document.addEventListener("focusout", () => { if (keys) setTimeout(measure, 600); }, on);
    screen.orientation?.addEventListener("change", () => setTimeout(measure, 300), on);
    onCleanup(() => { ro.disconnect(); ear.abort(); });
  });

  // ── tile geometry ──────────────────────────────────────────────────────
  const tileRect = (id: string): Rect => {
    const max = workspace.maximized(), t = tall();
    if (max === id) return { x: 0, y: 0, w: 1, h: 1 };
    return (t?.id === id ? t : workspace.geometry().panes.get(id)) ?? { x: 0, y: 0, w: 1, h: 1 };
  };

  /** Inset a fractional rect by the gap: full gap on outer edges, half between tiles. */
  const insetStyle = (r: Rect) => {
    const g = gap();
    const h = g / 2;
    const l = r.x <= EPS ? g : h;
    const t = r.y <= EPS ? g : h;
    const rr = r.x + r.w >= 1 - EPS ? g : h;
    const b = r.y + r.h >= 1 - EPS ? g : h;
    return {
      left: `calc(${r.x * 100}% + ${l}px)`,
      top: `calc(${r.y * 100}% + ${t}px)`,
      width: `calc(${r.w * 100}% - ${l + rr}px)`,
      height: `calc(${r.h * 100}% - ${t + b}px)`,
    };
  };

  const onActive = (id: string) => workspace.paneWorkspace(id) === workspace.active();

  // ── motion: tiles glide to their new places (FLIP), mosaics slide ─────
  /** Pixel rect of a tile as laid out (same maths as insetStyle). */
  const pxRect = (id: string): Rect => fracPx(tileRect(id));
  /** A part of the mosaic (fractions) in pixels, with the gaps tiles there would have. */
  const fracPx = (r: Rect): Rect => {
    const a = { w: size().w, h: left() || size().h };
    const g = gap();
    const h = g / 2;
    const l = r.x <= EPS ? g : h;
    const t = r.y <= EPS ? g : h;
    const rr = r.x + r.w >= 1 - EPS ? g : h;
    const b = r.y + r.h >= 1 - EPS ? g : h;
    return { x: r.x * a.w + l, y: r.y * a.h + t, w: r.w * a.w - l - rr, h: r.h * a.h - t - b };
  };
  /** A dropped tile settles from where its lifted self was, not from its old slot. */
  let landing: { id: string; at: Landing } | null = null;
  /** How much of the pair on screen its left tile takes. */
  const leftPart = () => (start() % 2 ? 1 - workspace.dualRatio() : workspace.dualRatio());
  /** The tile of the pair (0 left, 1 right) that goes when the grip is let go where it is now. */
  const [leaving, setLeaving] = createSignal(-1);
  /** Pixel rect of a tile in the row (phones, foldables). */
  const rowRect = (id: string): Rect => {
    const i = order().indexOf(id), g = gap();
    return { x: row().x[i] ?? 0, y: g, w: row().w[i] ?? 0, h: size().h - 2 * g };
  };
  let last = { rects: new Map<string, Rect>(), key: "", active: workspace.active(), full: null as string | null, shift: 0, first: 0 };
  createEffect(() => {
    // Everything that moves tiles: the tree/layout, maximize, the mosaic, the area.
    const ids = order();
    const act = workspace.active();
    const m = mode();
    const a = size();
    const full = m === "mobile" ? null : workspace.maximized();
    void workspace.geometry();
    const rects = new Map<string, Rect>();
    if (m === "tile") for (const id of ids) rects.set(id, pxRect(id));
    else if (m === "dual") for (const id of ids) rects.set(id, rowRect(id));
    const was = last;
    const now = (last = { rects, key: `${act}|${m}|${Math.round(a.w)}x${Math.round(a.h)}|${left()}`, active: act, full, shift: tiled() ? 0 : shift(), first: start() });
    const { rects: prev } = was, next = rects;
    const sameFrame = now.key === was.key;
    const dir = Math.sign(act - was.active);
    const land = landing;
    landing = null;
    if (reducedMotion() || resizing() || swiping()) return;
    // Let the DOM take the new geometry first, then animate from the old one.
    queueMicrotask(() => {
      if (act !== was.active) {
        const at = tiled() ? "" : `translate3d(${-now.shift}px,0,0) `;
        move(track, [{ transform: `${at}translateX(${dir * 24}px)`, opacity: 0.8 }, { transform: at || "none", opacity: 1 }], "--t-slow");
        return;
      }
      if (!sameFrame || m === "mobile") return;
      if (full !== was.full && next.size === prev.size && (!full || !was.full)) return void fill(was, now);
      if (m === "dual" && full) return; // one tile on screen: the others move out of sight
      const countChanged = next.size !== prev.size;
      for (const [id, r] of next) {
        const el = area.querySelector<HTMLElement>(`[data-pane-id="${id}"]`);
        if (!el) continue;
        if (land?.id === id) {
          // From the lifted tile under the pointer into its new bed.
          const tr = el.getBoundingClientRect();
          const cx = tr.left + tr.width / 2;
          const cy = tr.top + tr.height / 2;
          const sc = Math.min(1.2, Math.max(0.3, land.at.w / Math.max(1, r.w)));
          move(el,
            [
              { transform: `translate(${land.at.cx - cx}px, ${land.at.cy - cy}px) scale(${sc}) rotate(${land.at.rot}deg)` },
              { transform: "none" },
            ],
            "--t-slow", "--spring",
          );
          continue;
        }
        const o = prev.get(id);
        if (!o) {
          move(el, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], "--t-slow");
          continue;
        }
        // On an open or close, the arriving tile or departing ghost is the only motion.
        if (countChanged) continue;
        const dx = o.x + o.w / 2 - (r.x + r.w / 2);
        const dy = o.y + o.h / 2 - (r.y + r.h / 2);
        const resized = Math.abs(o.w - r.w) > 2 || Math.abs(o.h - r.h) > 2;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && !resized) continue;
        move(el, [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], "--t-slow");
      }
    });
  });

  /**
   * One tile takes the whole screen, or gives it back: its surface grows from where it stood, or shrinks to where it
   * goes. On a foldable its neighbour and the grip between them move along with its edge. In a tiling the others stay
   * underneath until they are covered.
   */
  const fill = (was: typeof last, now: typeof last) => {
    const el = (id?: string) => area.querySelector<HTMLElement>(`[data-pane-id="${id}"]`);
    const seen = (s: typeof last, id: string) => { const r = s.rects.get(id)!; return { ...r, x: r.x - s.shift }; };
    const id = (now.full ?? was.full)!, o = seen(was, id), n = seen(now, id), tile = el(id);
    if (!tile) return;
    // The text has its new width from the first frame on. Where the surface is still wider than that, its shadow is the surface.
    // (`add` to no transform at all is the same. But WebKit then moves it with its edge, in one picture, not ahead of it.)
    const on = { composite: "add" as const, zIndex: 8, boxShadow: `0 0 0 4000px ${getComputedStyle(tile).backgroundColor}` };
    move(tile, [
      { ...on, transform: `translate(${o.x - n.x}px, ${o.y - n.y}px)`, clipPath: `inset(0 ${n.w - o.w}px ${n.h - o.h}px 0)` },
      { ...on, transform: "none", clipPath: "inset(0)" },
    ], "--t-slow");
    if (tiled()) {
      if (now.full) for (const other of now.rects.keys()) if (other !== id) move(el(other), [{ visibility: "visible" }, { visibility: "visible" }], "--t-slow");
      return;
    }
    const i = order().indexOf(id), left = i === (now.full ? was : now).first;
    const along = [{ transform: `translateX(${left ? o.w - n.w : o.x - n.x}px)` }, { transform: "none" }];
    move(el(order()[i + (left ? 1 : -1)]), along, "--t-slow");
    move(track.querySelectorAll(".gap-grip")[left ? i : i - 1], along, "--t-slow");
  };

  const paneStyle = (id: string) => {
    if (!onActive(id)) return { display: "none" };
    if (tiled()) {
      const max = workspace.maximized(), r = tileRect(id);
      const hidden = !within(id, 0) || (tall()?.id !== id && behind(r));
      return {
        ...insetStyle(r),
        "content-visibility": drawn(id) ? undefined : ("hidden" as const),
        visibility: hidden ? ("hidden" as const) : undefined,
        "pointer-events": hidden ? ("none" as const) : undefined,
        "z-index": max === id ? 4 : undefined,
      };
    }
    const r = rowRect(id), g = gap();
    return {
      left: `${r.x}px`,
      top: `${g}px`,
      width: `${r.w}px`,
      height: `calc(100% - ${g * 2}px)`,
      "content-visibility": drawn(id) ? undefined : ("hidden" as const),
      // It grows over its neighbour.
      "z-index": solo() && workspace.maximized() === id ? 4 : undefined,
    };
  };

  const trackStyle = () => {
    const top = monocle() ? TABS_H : 0;
    if (tiled()) return { top: `${top}px` };
    return {
      transform: `translate3d(${dragX() - shift()}px,0,0)`,
      transition: gliding() ? "transform var(--t-slow) var(--ease-out)" : "none",
      // A compositor layer only while the row moves.
      "will-change": sliding() ? "transform" : undefined,
    };
  };
  /** How far the row is moved for the page on screen. */
  const shift = createMemo(() => shiftTo(row(), start()));
  // The row glides when its pages turn: a stroke let go, a tile further on chosen by a tap or a key, a tile carried
  // to the side. Whatever else moves it (one tile taking the screen, a resize, a tile gone further left) is just there.
  const [gliding, setGliding] = createSignal(false);
  const sliding = () => swiping() || gliding();
  let stopGlide: (() => void) | undefined;
  /** The first and the last page it was at since it stood still: these and all between them pass by. */
  let passes: [number, number] | undefined;
  const turn = (from = start()) => {
    stopGlide?.();
    if (tiled() || reducedMotion()) return void (passes = undefined);
    passes = [Math.min(from, passes?.[0] ?? from), Math.max(from, passes?.[1] ?? from)];
    setGliding(true);
    stopGlide = afterMotion(track, "transition", "transform", "--t-slow", () => {
      passes = undefined;
      setGliding(false);
    });
  };
  onCleanup(() => stopGlide?.());
  let shown = "", at = 0;
  createComputed(() => {
    const frame = `${workspace.active()}|${mode()}|${visibleCount()}|${Math.round(size().w)}|`;
    const now = frame + (order()[start()] ?? "");
    if (now !== shown && shown.startsWith(frame)) turn(at);
    shown = now;
    at = start();
  });
  /** Nothing moves, and hasn't for a moment (one too long isn't seen, one too short is). */
  const [still, setStill] = createSignal(true);
  let calming: ReturnType<typeof setTimeout> | undefined;
  createComputed(on(() => [sliding() || !covered(), front()], ([moves]) => {
    clearTimeout(calming);
    setStill(false);
    if (!moves) calming = setTimeout(() => setStill(true), motionMs("--t-slow") + 400);
  }, { defer: true }));
  onCleanup(() => clearTimeout(calming));
  /** Its chat is at work, so its page changes all the time. */
  const busy = (id: string) => {
    const c = workspace.panes[id]?.content;
    return c?.type === "chat" && isBusy(chatInfo(c.sessionId));
  };
  /**
   * What cannot be seen is not laid out and drawn: it costs nothing then, however many tiles are open and at work. In a tiling
   * that is what the one in front covers. In a row it is all but the pages that pass by and those beside them, for a finger can
   * bring them at any moment (as wide as the screen it can drag a pair). One at work beside a page that stands still is drawn
   * as soon as that moves: drawn all the time it takes the frames from who reads and scrolls here (on a slow phone, with three
   * at work, 138 in seven seconds instead of 317).
   */
  const drawn = (id: string) => {
    if (tiled()) return !still() || within(id, 0);
    const i = order().indexOf(id), s = start(), vis = visibleCount(), [a, b] = (gliding() && passes) || [s, s], pad = !still() ? vis : busy(id) ? 0 : 1;
    return (i >= Math.min(a, s) - pad && i < Math.max(b, s) + vis + pad) || liveDrag()?.tileId === id;
  };
  // Pointer events can arrive faster than frames: apply the latest position once per frame.
  let dragRaf = 0;
  let dragPending = 0;
  const queueDrag = (x: number) => {
    dragPending = x;
    if (!dragRaf)
      dragRaf = requestAnimationFrame(() => {
        dragRaf = 0;
        setDragX(dragPending);
      });
  };
  /** The pages stop following the finger and glide to where they belong (a frame still queued would leave them askew). */
  const dropDrag = () => {
    cancelAnimationFrame(dragRaf);
    dragRaf = 0;
    if (dragX()) turn();
    setSwiping(false);
    setDragX(0);
  };

  // ── swipe (touch) ──────────────────────────────────────────────────────
  /**
   * A horizontal gesture inside a tile either scrolls something wide (a code
   * block, a table, a diff) that can still move that way, or swipes to the
   * next tile. Those wide things leave horizontal panning to us (see
   * `.workspace[data-mode] … touch-action` in chat.css), so the browser never
   * grabs the gesture and swallows the swipe: we scroll them ourselves.
   */
  let sw: {
    id: number;
    x: number;
    y: number;
    lock: "x" | "y" | "inner" | null;
    samples: { x: number; t: number }[];
    scroller?: HTMLElement;
    lastX?: number;
  } | null = null;

  /** What scrolls sideways under the finger: the innermost that can go this way, else one at its end. It takes the stroke
      either way, so reaching the end of a wide table never turns the page. */
  const scrollerX = (el: HTMLElement | null, dx: number): HTMLElement | null => {
    let ended: HTMLElement | null = null;
    while (el && el !== area) {
      if (el.scrollWidth > el.clientWidth + 1) {
        const ox = getComputedStyle(el).overflowX;
        if (ox === "auto" || ox === "scroll") {
          if (dx > 0 ? el.scrollLeft > 0 : el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return el;
          ended ??= el;
        }
      }
      el = el.parentElement;
    }
    return ended;
  };
  /** A flick on something wide keeps it gliding for a moment. */
  let glide = 0;
  const glideScroll = (el: HTMLElement, v: number) => {
    cancelAnimationFrame(glide);
    let speed = v * 16; // px per frame
    const step = () => {
      if (Math.abs(speed) < 0.5) return;
      el.scrollLeft -= speed;
      speed *= 0.92;
      glide = requestAnimationFrame(step);
    };
    if (!reducedMotion()) glide = requestAnimationFrame(step);
  };

  // Two fingers pinching in (phones, foldables) open the Mosaic overview. Spread on one of two tiles, they give it
  // the whole screen, and pinching gives it back.
  const touches = new Map<number, { x: number; y: number }>();
  let pinch0 = 0;
  const pinchDist = () => {
    const [a, b] = [...touches.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };

  /**
   * Forget the gesture in progress. A finger whose release never reached the page (the app
   * went to the background, a system gesture took the touch, the screen folded) would
   * otherwise stay "down" here, and every later touch would count as a second finger: no
   * swipe would start again until the app restarted.
   */
  const resetSwipe = () => {
    if (sw) {
      try {
        if (area.hasPointerCapture(sw.id)) area.releasePointerCapture(sw.id);
      } catch {
        /* the pointer is gone */
      }
    }
    sw = null;
    touches.clear();
    pinch0 = 0;
    cancelAnimationFrame(glide);
    dropDrag();
    setResizing(false);
  };
  // The app going to the background, folding or unfolding, turning the phone: no release comes.
  const onHidden = () => {
    if (document.visibilityState === "hidden") resetSwipe();
  };
  document.addEventListener("visibilitychange", onHidden);
  onCleanup(() => document.removeEventListener("visibilitychange", onHidden));
  createEffect(on([mode, () => Math.round(size().w)], () => resetSwipe(), { defer: true }));

  const onPointerDown = (e: PointerEvent) => {
    // The first finger down: no other finger is on the screen, so whatever an earlier
    // gesture left behind goes now.
    if (e.pointerType === "touch" && e.isPrimary) resetSwipe();
    if (e.pointerType === "touch" && !tiled()) {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) {
        pinch0 = pinchDist();
        // A second finger is never a swipe.
        sw = null;
        dropDrag();
      }
    }
    if (e.pointerType !== "touch" || tiled() || touches.size > 1) return;
    sw = { id: e.pointerId, x: e.clientX, y: e.clientY, lock: null, samples: [{ x: e.clientX, t: e.timeStamp }] };
  };
  const onPointerMove = (e: PointerEvent) => {
    if (touches.has(e.pointerId)) {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2 && pinch0 > 0) {
        const by = pinchDist() / pinch0;
        const on = solo() ? workspace.maximized() : (e.target as HTMLElement).closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
        if (by < 0.62) {
          pinch0 = 0;
          if (solo()) toggleMaximize(on);
          else setOverviewOpen(true);
        } else if (by > 1.5 && visibleCount() === 2 && on) {
          pinch0 = 0;
          toggleMaximize(on);
        }
      }
    }
    if (!sw || e.pointerId !== sw.id) return;
    // A tile picked up (long-press) moves; the carousel stays put.
    if (liveDrag()) {
      if (sw.lock === "x") dropDrag();
      sw = null;
      return;
    }
    const dx = e.clientX - sw.x;
    const dy = e.clientY - sw.y;
    if (sw.lock === "inner" && sw.scroller) {
      sw.scroller.scrollLeft -= e.clientX - (sw.lastX ?? e.clientX);
      sw.lastX = e.clientX;
      sw.samples.push({ x: e.clientX, t: e.timeStamp });
      if (sw.samples.length > 6) sw.samples.shift();
      return;
    }
    if (!sw.lock) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      const t = e.target as HTMLElement;
      // (A web view's address swipes like the rest of its bar until it's being edited. A note's
      // text swipes too, but only a quick stroke: a finger that rests first is selecting text.)
      const field = t.closest('textarea, input, [contenteditable="true"], [data-noswipe]');
      const swipes =
        !field ||
        (field.classList.contains("wv-input") && document.activeElement !== field) ||
        (field.hasAttribute("data-swipe") && e.timeStamp - sw.samples[0].t < 350);
      if (Math.abs(dx) > Math.abs(dy) * 1.15 && swipes) {
        const inner = scrollerX(t, dx);
        if (inner) {
          sw.lock = "inner";
          sw.scroller = inner;
          sw.lastX = e.clientX;
          cancelAnimationFrame(glide);
          return;
        }
        sw.lock = "x";
        setCovered(true);
        setSwiping(true);
        try {
          area.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      } else {
        sw.lock = "y";
        return;
      }
    }
    if (sw.lock !== "x") return;
    const maxStart = Math.max(0, count() - visibleCount());
    let off = dx;
    // Rubber-band at the ends (a right-pull on the first tile reveals the drawer).
    if ((start() === 0 && dx > 0) || (start() >= maxStart && dx < 0)) off = dx * 0.3;
    queueDrag(off);
    sw.samples.push({ x: e.clientX, t: e.timeStamp });
    if (sw.samples.length > 6) sw.samples.shift();
  };
  const onPointerUp = (e: PointerEvent) => {
    touches.delete(e.pointerId);
    if (touches.size < 2) pinch0 = 0;
    if (!sw || e.pointerId !== sw.id) return;
    const s = sw;
    sw = null;
    if (s.lock === "inner" && s.scroller) {
      const f = s.samples[0];
      glideScroll(s.scroller, (e.clientX - f.x) / Math.max(1, e.timeStamp - f.t));
      return;
    }
    if (s.lock !== "x") return;
    const dx = e.clientX - s.x;
    const first = s.samples[0];
    const v = (e.clientX - first.x) / Math.max(1, e.timeStamp - first.t); // px/ms
    const paneW = size().w / visibleCount();
    const maxStart = Math.max(0, count() - visibleCount());
    let next = start();
    // A fifth of a tile, or a flick, is enough.
    if (dx < -paneW * 0.2 || v < -0.32) next = start() + 1;
    else if (dx > paneW * 0.2 || v > 0.32) next = start() - 1;
    if (next < 0 && dx > 60) setDrawerOpen(true);
    next = clamp(next, 0, maxStart);
    dropDrag();
    // Focus follows the swipe: a focused tile the pages leave behind hands it to the nearest one
    // still on screen. Both in one batch: the effect that keeps the focused tile on screen would
    // otherwise see the new page with the old focus and turn straight back (on an unfolded phone,
    // every swipe onward that started with the left tile focused sprang back).
    const idx = order().indexOf(workspace.focused() ?? "");
    const vis = visibleCount();
    quietly(() => batch(() => {
      setPage(next);
      if (idx < next || idx >= next + vis) focusPane(order()[clamp(idx, next, next + vis - 1)]);
    }));
  };
  // The pager lost the finger it held (its release went elsewhere): spring back, as for a cancel.
  // (Only its own capture: the one it takes over from the touched element bubbles up here too.)
  const onLostCapture = (e: PointerEvent) => {
    if (e.target === area && sw && e.pointerId === sw.id && sw.lock === "x") {
      sw = null;
      dropDrag();
    }
  };
  const onPointerCancel = (e: PointerEvent) => {
    touches.delete(e.pointerId);
    if (touches.size < 2) pinch0 = 0;
    if (sw && e.pointerId === sw.id) {
      sw = null;
      dropDrag();
    }
  };

  // ── tile header drag → move / swap / other mosaic ─────────────────────
  // Desktop: drag the header (a click still renames). Two-up on foldables:
  // press and hold the header, then drag. See lib/dragState.ts.
  // Phones and foldables: hold the header, then drag; held at the screen's
  // left or right side, the pages turn under the tile (see `edgeFrame`).
  const beginHeaderDrag = (id: string) => (e: PointerEvent) => {
    const m = mode();
    // A lone tile has nowhere to go: its header just works as a header.
    if (!multi()) return;
    const tile = area.querySelector<HTMLElement>(`[data-pane-id="${id}"]`);
    if (!tile) return;
    let x0: number | null = null;
    // The sides and corners snap only once the pointer has been away from them
    // (a header grabbed near the mosaic's edge doesn't snap at once).
    let armed = false;
    press(e, ({ hitTestAt, snapRegionAt }) => ({
      kind: "tile",
      tileId: id,
      tile,
      label: "Move tile",
      longPress: m !== "tile" || e.pointerType === "touch" ? 350 : undefined,
      onFrame: (x) => {
        if (!tiled()) edgeFrame(x);
      },
      // The pages turned under the lifted tile: it stays under the finger.
      offset: () => {
        if (tiled()) return { x: 0, y: 0 };
        const x = trackX();
        if (x0 === null) x0 = x;
        return { x: x0 - x, y: 0 };
      },
      hitTest: (x, y) => {
        const h = hitTestAt(x, y, id);
        if (h && "ws" in h) return h;
        if (mode() === "tile") {
          const region = snapRegionAt(area.getBoundingClientRect(), x, y);
          if (!region) armed = true;
          else if (armed) return { snap: region };
        }
        if (h && "paneId" in h && !multi()) return null;
        return h;
      },
      drop: (hint, at) => {
        if ("ws" in hint) {
          if (hint.ws === workspace.active()) return false;
          moveToWorkspace(id, hint.ws, false);
          return true;
        }
        if ("snap" in hint) {
          landing = { id, at };
          snapToRegion(id, hint.snap);
          return true;
        }
        if (!("paneId" in hint)) return false;
        landing = { id, at };
        movePane(id, hint.paneId, hint.zone);
        return true;
      },
    }));
  };

  // ── carrying a tile across pages (phones, foldables) ───────────────────
  const EDGE_PX = 44;
  const TURN_MS = 420;
  const AGAIN_MS = 800;
  let track!: HTMLDivElement;
  const [edgeSide, setEdgeSide] = createSignal(0);
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  /** Where the track is right now, mid-glide included. */
  const trackX = () => {
    const t = getComputedStyle(track).transform;
    return t && t !== "none" ? new DOMMatrixReadOnly(t).m41 : 0;
  };
  const canTurn = (dir: number) => {
    const next = start() + dir;
    return next >= 0 && next <= Math.max(0, count() - visibleCount());
  };
  /** Turn one page under the carried tile; the drag follows the glide frame by frame. */
  const turnPage = (dir: number) => {
    if (!canTurn(dir)) return false;
    setPage(start() + dir);
    navigator.vibrate?.(6);
    const tick = () => {
      tileParts.get()?.pokeDrag();
      if (liveDrag() && gliding()) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return true;
  };
  /** Each frame of a tile drag: resting at a side turns the page (again and again while held). */
  const edgeFrame = (x: number) => {
    const r = area.getBoundingClientRect();
    const raw = x < r.left + EDGE_PX ? -1 : x > r.right - EDGE_PX ? 1 : 0;
    const side = raw && canTurn(raw) ? raw : 0;
    if (side === edgeSide()) return;
    setEdgeSide(side);
    clearTimeout(turnTimer);
    if (!side) return;
    const turn = () => {
      if (edgeSide() !== side || !liveDrag()) return;
      if (turnPage(side) && canTurn(side)) turnTimer = setTimeout(turn, AGAIN_MS);
      else setEdgeSide(0);
    };
    turnTimer = setTimeout(turn, TURN_MS);
  };
  createEffect(() => {
    if (!liveDrag()) {
      clearTimeout(turnTimer);
      setEdgeSide(0);
    }
  });
  onCleanup(() => clearTimeout(turnTimer));

  /** The empty bed a lifted tile leaves behind. */
  const socketStyle = () => {
    const id = liveDrag()?.tileId;
    if (!id) return {};
    const st = paneStyle(id) as Record<string, string | undefined>;
    return { left: st.left, top: st.top, width: st.width, height: st.height };
  };


  /** Whether a tile is one of the pages on screen (phones, foldables). */
  const inWindow = (id: string) => inPage(order().indexOf(id));

  /**
   * Only a page on screen takes a press: one sliding out would come back with it (and get the words meant for the
   * next), the edge of the next one while a stroke springs back would turn two pages. A shield lies over the others.
   * (Their text would inherit `pointer-events`: every element of both tiles styled anew with each page turned.)
   */
  const beside = (id: string) => !tiled() && onActive(id) && !inWindow(id);

  /** Whether a tile is on the screen, or no more than `pad` pages beside it. */
  const within = (id: string, pad: number) => {
    if (!onActive(id)) return false;
    if (tiled()) {
      const max = workspace.maximized();
      if (max && max !== id) return false;
      return !(monocle() && workspace.focused() !== id);
    }
    const i = order().indexOf(id);
    const s = start();
    return i >= s - pad && i < s + visibleCount() + pad;
  };
  /** Whether a tile can be seen now (hidden ones pause what they render, e.g. whiteboards). While the row moves, or a
      tile grows over its neighbour, the ones beside the page are in view too. */
  const onScreen = (id: string) => !overviewOpen() && within(id, sliding() || !covered() ? 1 : 0);
  // (One behind the tile that is written in is on the screen as far as its place goes, but nobody sees it.)
  const covers = (id: string) => { const r = tall()?.id !== id && workspace.geometry().panes.get(id); return !!r && behind(r); };
  createEffect(() => setSeenPanes(order().filter((id) => onScreen(id) && !(tiled() && covers(id))).join(" ")));
  createComputed(() => setShownPanes(order().filter((id) => within(id, 0)).join(" ")));

  // Only phones need the drawer button in a tile header (elsewhere the top bar has one).
  const menuPane = () => (mode() === "mobile" ? order()[start()] ?? null : null);

  // Both layouts read the same carousel window. On an unfolded phone its position belongs in the bar,
  // not in another row above the tiles. A phone has no bar.
  const inPage = (i: number) => (front() ? order()[i] === workspace.maximized() : i >= start() && i < start() + visibleCount());
  // With a mouse each mark leads to its tile; a finger swipes, and the marks are one picture. (Behind a tile that stands in
  // front of the others there is nothing to swipe to: a finger presses the marks there.)
  const picture = () => touchUi() && !front();
  const pages = () => (front() || count() > visibleCount()) && (
    <div class="ws-dots" role={picture() ? "img" : "group"} aria-label={visibleCount() === 2 && !front() ? `Tiles ${start() + 1} and ${start() + 2} of ${count()}` : `Tile ${order().findIndex((_, i) => inPage(i)) + 1} of ${count()}`}>
      <For each={order()}>
        {(id, i) => <button type="button" disabled={picture()} classList={{ on: inPage(i()) }} data-state={paneCard(id).now?.kind} aria-label={paneCard(id).title} data-tip={paneCard(id).title} onClick={() => focusBeside(id)} />}
      </For>
    </div>
  );
  const tiles = (
    <div
      ref={area}
      class="workspace"
      data-mode={mode()}
      data-layout={workspace.layoutKind()}
      classList={{
        multi: multi(),
        framed: mode() !== "mobile",
        resizing: resizing(),
        dragging: !!liveDrag(),
        swiping: swiping(),
        sliding: sliding(),
        maximized: !!workspace.maximized(),
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostCapture}
      // The track moves the tiles; the area itself never scrolls (focusing something in a
      // tile that is still sliding in would otherwise scroll it and leave the pages askew).
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollLeft || el.scrollTop) el.scrollTo(0, 0);
      }}
    >
      <Show when={monocle()}>
        <MonocleTabs />
      </Show>

      <div class="ws-track" ref={track} style={trackStyle()}>
        <For each={paneIds()}>
          {(id) => {
            const ctx = {
              paneId: id,
              startDrag: beginHeaderDrag(id),
              showMenuButton: () => menuPane() === id,
              index: () => order().indexOf(id),
              count,
              visible: () => onScreen(id),
              // (A finger's buttons take half as much again.)
              narrow: createMemo(() => tiled() && tileRect(id).w * size().w < (touchUi() ? 500 : 420)),
            };
            // Restoring a phone's saved mosaics must not mount every transcript, composer and
            // observer at launch. Once visited, keep the body so drafts and scroll state survive.
            const [visited, setVisited] = createSignal(false);
            createEffect(() => {
              if (ctx.visible()) setVisited(true);
            });
            return (
              <PaneContext.Provider value={ctx}>
                <section
                  class="pane"
                  data-pane-id={id}
                  classList={{
                    focused: workspace.focused() === id,
                    "drag-source": liveDrag()?.tileId === id,
                    "is-max": workspace.maximized() === id,
                    leaving: leaving() >= 0 && order()[start() + leaving()] === id,
                    private: isPrivatePane(id),
                    beside: beside(id),
                  }}
                  style={paneStyle(id)}
                  aria-label="Tile"
                  onPointerDown={(e) => {
                    if ((e.target as HTMLElement).closest("[data-keep-focus]") || beside(id)) return;
                    if (workspace.focused() !== id) focusPane(id, true);
                  }}
                  onFocusIn={(e) => {
                    if ((e.target as HTMLElement).closest("[data-keep-focus]")) return;
                    if (workspace.focused() !== id && onActive(id)) focusPane(id, true);
                  }}
                  onDblClick={(e) => {
                    // Like a window's title bar: double-clicking a tile's header maximizes or restores it.
                    const t = e.target as HTMLElement;
                    if (mode() === "mobile" || !t.closest(".pane-head") || t.closest("button:not(.head-state, .title-btn), input, textarea, a, [role=button], [data-nodrag]")) return;
                    if (count() > 1 || workspace.maximized() === id) toggleMaximize(id);
                  }}
                >
                  <Show when={visited() || workspace.panes[id]?.content.type !== "chat"}><PaneBody id={id} /></Show>
                </section>
              </PaneContext.Provider>
            );
          }}
        </For>
        <Show when={tiled()}>
          <For each={ghosts()}>{(g) => {
            let ghost!: HTMLDivElement;
            onMount(() => onCleanup(afterMotion(ghost, "animation", "tile-close", "--t", () => forgetGhost(g))));
            return <div ref={ghost} class="tile-ghost" style={insetStyle(g.rect)} aria-hidden="true" />;
          }}</For>
        </Show>
        <Show when={liveDrag()?.tileId && onActive(liveDrag()!.tileId!)}>
          <div class="drag-socket" style={socketStyle()} aria-hidden="true" />
        </Show>
        <Dynamic component={tileParts.get()?.DropPreview} rectOf={(id) => (tiled() ? pxRect(id) : rowRect(id))} regionOf={(r) => fracPx(regionRect(r))} />
        {/* One grip in every gap, so they slide with the tiles; the one between the two on screen can be used. */}
        <Show when={mode() === "dual"}>
          <For each={order().slice(1)}>
            {(id) => {
              const i = () => order().indexOf(id);
              return <GapGrip at={gapBefore(row(), i())} on={!solo() && !liveDrag() && i() === start() + 1} left={leftPart()} gap={gap()} area={() => area}
                onLeft={(v) => setDualRatio(start() % 2 ? 1 - v : v)} onResizing={setResizing} onLeaving={setLeaving}
                onFill={(k) => toggleMaximize(order()[start() + k])} />;
            }}
          </For>
        </Show>
      </div>

      <Show when={tiled() && multi() && !workspace.maximized() && !monocle() && !tall()}>
        <For each={dividerIds()}>
          {(id) => <Divider geom={() => dividerMap().get(id)} gap={gap()} area={() => area} onResizing={setResizing} />}
        </For>
      </Show>

      {mode() === "mobile" && pages()}

      {/* A carried tile resting at a side: the next page is that way. */}
      <Show when={liveDrag() && edgeSide()}>
        <div class="page-edge" data-side={edgeSide() < 0 ? "left" : "right"} aria-hidden="true">
          <Icon name={edgeSide() < 0 ? "chevronLeft" : "chevronRight"} size={18} />
        </div>
      </Show>

    </div>
  );
  return <><Show when={mode() !== "mobile"}><TopBar drawer={props.drawer}>{pages()}</TopBar></Show>{tiles}</>;
}

function PaneBody(props: { id: string }) {
  const content = () => workspace.panes[props.id]?.content;
  return (
    <Switch>
      <Match when={content()?.type === "chat"}>
        <ChatPane paneId={props.id} />
      </Match>
      <Match when={content()?.type === "whiteboard"}>
        <BoardSlot paneId={props.id} />
      </Match>
      <Match when={content()?.type === "note"}>
        <TileSlot part={noteTile} tile={(m) => <m.NoteTile paneId={props.id} />} />
      </Match>
      <Match when={content()?.type === "file"}>
        <FileTile paneId={props.id} />
      </Match>
      <Match when={content()?.type === "terminal"}>
        <TerminalTile paneId={props.id} />
      </Match>
      <Match when={content()?.type === "draft" && (content() as { kind: string }).kind === "assist"}>
        <TileSlot part={assistTile} class="assist-tile" tile={(m) => <m.AssistTile paneId={props.id} />} />
      </Match>
      <Match when={content()?.type === "draft"}>
        <WebViewSlot paneId={props.id} />
      </Match>
      <Match when={content()?.type === "other"}>
        <OtherPane id={props.id} />
      </Match>
    </Switch>
  );
}

/** A tile another client made that this version can't show: kept as it is. */
function OtherPane(props: { id: string }) {
  return (
    <div class="placeholder-pane">
      <Icon name="mosaic" size={26} />
      <p>This tile was made by a newer Tessera and can't be shown here.</p>
      <button type="button" class="btn btn-sm" onClick={() => void requestClosePane(props.id)}>
        Close tile
      </button>
    </div>
  );
}

/** Tabs across the top of the workspace in the monocle layout. */
function MonocleTabs() {
  return (
    <div class="ws-tabs" role="tablist" aria-label="Tiles" style={{ height: `${TABS_H}px` }}>
      <For each={workspace.order()}>
        {(id) => {
          const c = () => workspace.panes[id]?.content;
          const sid = () => (c()?.type === "chat" ? (c() as { sessionId: string | null }).sessionId : null);
          const info = () => (sid() ? state.sessions[sid()!]?.info : undefined);
          const draftBot = () => {
            const x = c();
            return x?.type === "chat" ? botById(x.draft?.botId) : undefined;
          };
          const bot = () => botById(info()?.kind === "chat" ? info()?.bot_id : undefined) ?? draftBot();
          const card = () => paneCard(id);
          const label = () => card().title;
          const active = () => workspace.focused() === id;
          return (
            <div class="ws-tab" classList={{ active: active(), news: card().now?.kind === "done" }} data-pane-tab={id}>
              <button
                type="button"
                role="tab"
                aria-selected={active()}
                class="ws-tab-main"
                title={[label(), stateWords(card().now)].filter(Boolean).join("\n")}
                onClick={() => focusBeside(id)}
                onAuxClick={(e) => e.button === 1 && void requestClosePane(id)}
              >
                <Show when={bot()} fallback={<Icon name={card().icon} size={13} />}>
                  <BotAvatar bot={bot()} size={16} />
                </Show>
                <span class="ws-tab-label">{label()}</span>
                <StateSign of={card().now?.kind} tab />
              </button>
              <button type="button" class="ws-tab-x" aria-label={`Close ${label()}`} onClick={() => void requestClosePane(id)}>
                <Icon name="x" size={12} />
              </button>
            </div>
          );
        }}
      </For>
      <button type="button" class="ws-tab-add icon-btn sm" aria-label="New tile" data-tip="New tile" data-kbd={`${ALT} Enter`} onClick={() => newChat({ beside: true })}>
        <Icon name="plus" size={14} />
      </button>
    </div>
  );
}

/**
 * The grip in the gap between two tiles on a foldable (like split view): drag it to share the width differently,
 * double-tap for half and half, or take it on to the side: the tile that grows gets the whole screen. Every gap of the
 * row has one, so a grip moves with its tiles; only the one between the two on screen can be used. It sits in the
 * middle of the screen, clear of the edges the system's back gesture uses.
 */
function GapGrip(props: {
  at: number;
  on: boolean;
  left: number;
  gap: number;
  area: () => HTMLDivElement;
  onLeft: (part: number) => void;
  onResizing: (v: boolean) => void;
  onLeaving: (tile: number) => void;
  onFill: (tile: number) => void;
}) {
  const [active, setActive] = createSignal(false);
  let lastTap = 0;
  let tapX = 0;
  const bounds = () => {
    const w = props.area().clientWidth || 1;
    const min = clamp(200 / w, 0.2, 0.4);
    return [min, 1 - min] as const;
  };
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    // Not a swipe, not a pinch: the workspace never sees this finger.
    e.stopPropagation();
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const rect = props.area().getBoundingClientRect();
    const own = el.getBoundingClientRect();
    const x0 = e.clientX;
    // The grip stays under the finger where it was touched.
    const off = x0 - (own.left + own.width / 2);
    const before = props.left;
    let moved = false;
    let goes = -1;
    setActive(true);
    props.onResizing(true);
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 4) return;
      moved = true;
      const [lo, hi] = bounds();
      const part = partAt(ev.clientX - off - rect.left, rect.width, props.gap);
      props.onLeft(clamp(part, lo, hi));
      // Well past where a tile would get too narrow: that one goes.
      goes = part < lo / 2 ? 0 : part > 1 - lo / 2 ? 1 : -1;
      props.onLeaving(goes);
    };
    const up = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      setActive(false);
      props.onLeaving(-1);
      if (goes >= 0) props.onLeft(before);
      props.onResizing(false);
      if (goes >= 0 && ev.type !== "pointercancel") return props.onFill(1 - goes);
      if (moved || ev.type === "pointercancel") return;
      // A double tap evens it out.
      if (ev.timeStamp - lastTap < 320 && Math.abs(ev.clientX - tapX) < 24) {
        lastTap = 0;
        props.onLeft(0.5);
      } else {
        lastTap = ev.timeStamp;
        tapX = ev.clientX;
      }
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const onKey = (e: KeyboardEvent) => {
    const [lo, hi] = bounds();
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      props.onLeft(clamp(props.left + (e.key === "ArrowRight" ? 0.04 : -0.04), lo, hi));
    } else if (e.key === "Enter" || e.key === "=") {
      e.preventDefault();
      props.onLeft(0.5);
    }
  };
  return (
    <div
      class="gap-grip"
      classList={{ "dual-handle": props.on, active: active() }}
      style={{ left: `${props.at}px` }}
      role={props.on ? "separator" : undefined}
      aria-hidden={props.on ? undefined : "true"}
      aria-orientation="vertical"
      aria-valuenow={Math.round(props.left * 100)}
      aria-valuemin={20}
      aria-valuemax={80}
      aria-label="Resize the two tiles"
      tabIndex={props.on ? 0 : undefined}
      data-noswipe
      onPointerDown={onDown}
      onKeyDown={onKey}
      title="Drag to resize, double-tap for half and half"
    >
      <span class="dual-grip" aria-hidden="true" />
    </div>
  );
}

function Divider(props: { geom: () => DividerGeom | undefined; gap: number; area: () => HTMLDivElement; onResizing: (v: boolean) => void }) {
  const style = () => {
    const g = props.geom();
    if (!g) return { display: "none" };
    const p = g.parent;
    // 12px to grab: the grout between the tiles and a sliver of each edge. One that ends on another divider stops at its
    // handle: over the whole width of that one the pointer means that one. At the edge of the mosaic the tiles keep a whole
    // gap, between them half of one each: counted in, the grip is in the middle of the two it is between.
    const inset = (from: number, size: number) => {
      const before = 6 + (from > 0.001 ? 0 : props.gap / 2);
      const after = 6 + (from + size < 0.999 ? 0 : props.gap / 2);
      return [`calc(${from * 100}% + ${before}px)`, `calc(${size * 100}% - ${before + after}px)`];
    };
    if (g.dir === "h") {
      const x = p.x + p.w * g.ratio;
      const [top, height] = inset(p.y, p.h);
      return { left: `calc(${x * 100}% - 6px)`, top, height, width: "12px" };
    }
    const y = p.y + p.h * g.ratio;
    const [left, width] = inset(p.x, p.w);
    return { top: `calc(${y * 100}% - 6px)`, left, width, height: "12px" };
  };

  const onDown = (e: PointerEvent) => {
    const g = props.geom();
    if (!g || e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    props.onResizing(true);
    const rect = props.area().getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const gg = props.geom();
      if (!gg) return;
      const p = gg.parent;
      const total = gg.dir === "h" ? p.w * rect.width : p.h * rect.height;
      const origin = gg.dir === "h" ? rect.left + p.x * rect.width : rect.top + p.y * rect.height;
      const pos = (gg.dir === "h" ? ev.clientX : ev.clientY) - origin;
      const minFrac = Math.min(0.45, (gg.dir === "h" ? MIN_PANE_PX : 150) / Math.max(1, total));
      setDividerRatio(gg.target, clamp(pos / total, minFrac, 1 - minFrac));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      props.onResizing(false);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  const onKey = (e: KeyboardEvent) => {
    const g = props.geom();
    if (!g) return;
    const dec = g.dir === "h" ? "ArrowLeft" : "ArrowUp";
    const inc = g.dir === "h" ? "ArrowRight" : "ArrowDown";
    if (e.key === dec || e.key === inc) {
      e.preventDefault();
      setDividerRatio(g.target, clamp(g.ratio + (e.key === inc ? 0.03 : -0.03), 0.1, 0.9));
    } else if (e.key === "Enter" || e.key === "=") {
      e.preventDefault();
      equalizeDivider(g.target);
    }
  };

  return (
    <div
      class="divider"
      classList={{ h: props.geom()?.dir === "h", v: props.geom()?.dir === "v" }}
      style={style()}
      role="separator"
      aria-orientation={props.geom()?.dir === "h" ? "vertical" : "horizontal"}
      aria-valuenow={Math.round((props.geom()?.ratio ?? 0.5) * 100)}
      aria-valuemin={10}
      aria-valuemax={90}
      aria-label="Resize tiles"
      tabIndex={0}
      onPointerDown={onDown}
      onKeyDown={onKey}
      onDblClick={() => {
        const g = props.geom();
        if (g) equalizeDivider(g.target);
      }}
      title="Drag to resize · double-click for equal sizes"
    >
      <span class="divider-grip" />
    </div>
  );
}

/** Where a tile goes whose code may still be on its way: its frame and its head's line are there at once. */
function TileSlot<M>(props: { part: OnDemand<M>; class?: string; tile: (m: M) => JSX.Element }) {
  void props.part.load();
  return (
    <Show when={props.part.get()} fallback={<div class={`board ${props.class ?? ""}`}><header class="pane-head board-head" /></div>}>
      {(m) => props.tile(m())}
    </Show>
  );
}
