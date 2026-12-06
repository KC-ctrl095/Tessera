// A visual's frame in the chat (components/board/InlineVisual.tsx). HTML is
// untrusted: it runs only in a sandboxed frame on the board origin (see
// lib/boards.ts), with a policy that allows no network. The one thing the
// app takes from such a frame is its height: a `{ tessera: "size", height }`
// message, accepted only from that frame's own window, as a finite number,
// capped, and ignored once it starts chasing its own size. Nothing is ever
// posted into a frame.
import { lsGet, lsSet } from "./util";

/** Heights an inline visual can take, in CSS pixels. */
export const MIN_HEIGHT = 32;
export const MAX_HEIGHT = 1600;
/** Before a visual says how tall it is (and for pages that never do). */
export const DEFAULT_HEIGHT = 280;

// ── never the whole screen ───────────────────────────────────────────────────────

/**
 * The share of the chat's visible height a visual may take. It never fills the screen: the app's own
 * header and message box, and the visual's title bar with its actions, stay in sight, so a page can't
 * pass for one of the app's screens. Taller content scrolls inside its frame.
 */
export const SCREEN_SHARE = 0.8;
export const capFor = (visible: number) => Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.floor(visible * SCREEN_SHARE)));

/** Call `cb` with the cap for the chat `el` is in, now and whenever that chat's height changes; returns the unwatch. */
export function watchCap(el: HTMLElement, cb: (cap: number) => void): () => void {
  const chat = el.closest<HTMLElement>(".transcript");
  const measure = () => cb(capFor(chat?.clientHeight || innerHeight));
  measure();
  if (chat && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(measure);
    ro.observe(chat);
    return () => ro.disconnect();
  }
  addEventListener("resize", measure);
  return () => removeEventListener("resize", measure);
}

// ── size messages ────────────────────────────────────────────────────────

type Sink = (height: number) => void;
const frames = new Map<Window, Sink>();
let listening = false;

function onMessage(e: MessageEvent) {
  const source = e.source as Window | null;
  const sink = source ? frames.get(source) : undefined;
  if (!sink) return;
  // Board frames are sandboxed without their origin: anything else isn't one.
  if (e.origin !== "null") return;
  const d = e.data as { tessera?: unknown; height?: unknown } | null;
  if (!d || typeof d !== "object" || d.tessera !== "size") return;
  const h = d.height;
  if (typeof h !== "number" || !Number.isFinite(h)) return;
  sink(h);
}

/** Take size messages from this frame's window (and only it) until the returned function is called. */
export function watchFrame(win: Window, sink: Sink): () => void {
  if (!listening) {
    window.addEventListener("message", onMessage);
    listening = true;
  }
  frames.set(win, sink);
  return () => {
    if (frames.get(win) === sink) frames.delete(win);
  };
}

// ── the keyboard stays where the user put it ────────────────────────────────────

const guarded = new Set<HTMLIFrameElement>();
/** The visual under the pointer since the user last went to something in the app (a click into it may focus it). */
let pointed: HTMLIFrameElement | null = null;
/** What last had the keyboard in the app. */
let lastFocus: HTMLElement | null = null;
let guarding = false;

const editable = (el: HTMLElement | null) => !!el && (el.isContentEditable || el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !/^(button|checkbox|radio|range|color|file|submit|reset|image)$/.test(el.type)));

/**
 * A visual's page may take the keyboard when the user points at it (clicks or taps into it), not by
 * itself: a page that focuses itself while the user types somewhere in the app (to read what they
 * type) gets the keyboard taken back at once. The frame is guarded until the returned function is called.
 */
export function guardKeyboard(el: HTMLIFrameElement): () => void {
  if (!guarding) {
    guarding = true;
    const isGuarded = (t: EventTarget | null): t is HTMLIFrameElement => t instanceof HTMLIFrameElement && guarded.has(t);
    const takeBack = (frame: Element | null) => {
      if (!isGuarded(frame) || frame === pointed || !editable(lastFocus)) return;
      // After the frame's own focus change has gone through (taking it back inside it doesn't stick).
      setTimeout(() => {
        if (document.activeElement !== frame && document.hasFocus()) return;
        if (!lastFocus?.isConnected) return;
        window.focus();
        lastFocus.focus({ preventScroll: true });
      });
    };
    document.addEventListener("pointerover", (e) => (pointed = isGuarded(e.target) ? e.target : null), true);
    document.addEventListener("keydown", () => (pointed = null), true);
    document.addEventListener("focusin", (e) => {
      if (isGuarded(e.target)) return takeBack(e.target);
      lastFocus = e.target instanceof HTMLElement ? e.target : null;
      // Back in the app: a visual takes the keyboard again only when pointed at again.
      pointed = null;
    }, true);
    // Focus going into a frame takes it from this window.
    window.addEventListener("blur", () => takeBack(document.activeElement));
  }
  guarded.add(el);
  return () => {
    guarded.delete(el);
    if (pointed === el) pointed = null;
  };
}

/**
 * Heights from one frame, made safe to apply: capped to MIN..MAX, and
 * frozen when the page keeps growing by the same step every time the frame
 * grows (a page sized to its own frame, e.g. `min-height: 100vh` plus padding).
 */
export function sizeGuard(start: number) {
  let current = start;
  let lastStep = 0;
  let streak = 0;
  let frozen = false;
  return {
    next(raw: number): number | null {
      if (frozen) return null;
      const h = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, raw)));
      if (h === current) return null;
      const step = h - current;
      streak = step > 0 && Math.abs(step - lastStep) <= 2 ? streak + 1 : 0;
      lastStep = step;
      if (streak >= 3) {
        frozen = true;
        current = Math.min(current, Math.max(start, DEFAULT_HEIGHT));
        return current;
      }
      current = h;
      return h;
    },
    get frozen() {
      return frozen;
    },
  };
}

// ── remembered heights (so a reload or a scroll back doesn't jump) ──────

const HEIGHTS_KEY = "tessera.visualHeights";
const MAX_REMEMBERED = 300;
let heights: Record<string, [number, number]> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const load = () => (heights ??= lsGet<Record<string, [number, number]>>(HEIGHTS_KEY, {}) ?? {});

/** The height a visual had at about this width, if it was seen before. */
export function knownHeight(key: string, width: number): number | undefined {
  const hit = load()[key];
  if (!hit || !width) return undefined;
  const [h, w] = hit;
  return Math.abs(w - width) <= width * 0.15 ? h : undefined;
}

export function rememberHeight(key: string, height: number, width: number) {
  const all = load();
  delete all[key];
  all[key] = [Math.round(height), Math.round(width)];
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED))) delete all[k];
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => lsSet(HEIGHTS_KEY, all), 800);
}

// ── the app's look, passed to a frame as plain colours ─────────────────

let canvas: CanvasRenderingContext2D | null | undefined;

/** Any CSS colour as hex digits (`1d1b19`, or `1d1b19cc` with alpha), or null. */
export function hexColour(css: string): string | null {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(css.trim());
  let rgba: number[] | null = null;
  if (m) {
    const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    rgba = [+m[1], +m[2], +m[3], Math.round(a * 255)];
  } else {
    canvas ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!canvas) return null;
    canvas.canvas.width = canvas.canvas.height = 1;
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = "#00000000";
    canvas.fillStyle = css;
    canvas.fillRect(0, 0, 1, 1);
    const d = canvas.getImageData(0, 0, 1, 1).data;
    rgba = [d[0], d[1], d[2], d[3]];
  }
  if (rgba.some((v) => !Number.isFinite(v))) return null;
  const hex = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return rgba.slice(0, 3).map(hex).join("") + (rgba[3] < 255 ? hex(rgba[3]) : "");
}

const TOKENS: Record<string, string> = {
  muted: "--muted",
  faint: "--faint",
  accent: "--accent",
  surface: "--sunken",
  border: "--hairline-strong",
  ok: "--ok",
  warn: "--warn",
  err: "--err",
  info: "--info",
};

/**
 * The query a visual's page is drawn with: inline, the theme, and the
 * colours of `box` (its background and text) and the app's tokens, as hex.
 */
export function visualQuery(box: HTMLElement, theme: "light" | "dark"): Record<string, string> {
  const q: Record<string, string> = { inline: "1", theme };
  const cs = getComputedStyle(box);
  // The card's own colour, even see-through: the page lets it show.
  const bg = hexColour(cs.backgroundColor);
  if (bg) q.bg = bg;
  const fg = hexColour(cs.color);
  if (fg) q.fg = fg;
  const probe = document.createElement("span");
  probe.style.display = "none";
  box.append(probe);
  for (const [name, token] of Object.entries(TOKENS)) {
    // A token a look doesn't define resolves to nothing here (not to the text colour), and is left out.
    probe.style.color = `var(${token}, rgba(0, 0, 0, 0))`;
    const v = hexColour(getComputedStyle(probe).color);
    if (v && !(v.length === 8 && v.endsWith("00"))) q[name] = v;
  }
  probe.remove();
  const fs = Math.round(parseFloat(cs.fontSize));
  if (fs >= 11 && fs <= 24) q.fs = String(fs);
  return q;
}

// ── coming near the viewport ────────────────────────────────────────────

const observers = new WeakMap<Element, IntersectionObserver>();
const watchers = new WeakMap<Element, (near: boolean) => void>();
let viewportObserver: IntersectionObserver | undefined;

/** How far outside the visible part of the chat a visual is already drawn. */
const NEAR = "900px 0px";

/** Call `cb` with whether `el` is near the visible part of its scrolling chat; returns the unwatch. */
export function watchNear(el: HTMLElement, cb: (near: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    cb(true);
    return () => {};
  }
  const root = el.closest(".transcript");
  let io: IntersectionObserver;
  const handler = (entries: IntersectionObserverEntry[]) => {
    for (const en of entries) watchers.get(en.target)?.(en.isIntersecting);
  };
  if (root) {
    io = observers.get(root) ?? new IntersectionObserver(handler, { root, rootMargin: NEAR });
    observers.set(root, io);
  } else {
    io = viewportObserver ??= new IntersectionObserver(handler, { rootMargin: NEAR });
  }
  watchers.set(el, cb);
  io.observe(el);
  return () => {
    io.unobserve(el);
    watchers.delete(el);
  };
}
