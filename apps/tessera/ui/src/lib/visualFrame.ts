// A visual's frame in the chat (components/board/InlineVisual.tsx). HTML is
// untrusted: it runs only in a sandboxed frame on the board origin (see
// lib/boards.ts), with a policy that allows no network. A frame may report
// its measured layout or dismiss its own focused full view. The app posts
// nothing into a frame (but in a web browser its own HTML: lib/webVisual.ts).
import { onCleanup, onMount } from "solid-js";
import { lsGet, lsSet, touchUi } from "./util";
import { readDrawing, type Drawing } from "./visualFit";
export { MAX_HEIGHT, MIN_HEIGHT, SCREEN_SHARE, capFor, closedHeight, knownHeight, rememberHeight } from "./frameMemory";
import { MAX_HEIGHT, MIN_HEIGHT, capFor, keyboard } from "./frameMemory";
import { dropFocus } from "./workspace";

/** Before a visual says how tall it is (and for pages that never do). */
export const DEFAULT_HEIGHT = 280;

// A board can hang even after drawing. Remember it until it closes or the app
// goes into the background. Snapshot once so simultaneous loads aren't crashes.
const LOADING = "tessera.visualLoading";
function pending(): string[] {
  const ids = lsGet<string[]>(LOADING, []);
  return Array.isArray(ids) ? ids : [];
}
const interrupted = new Set(pending());
export const needsTap = (key: string) => interrupted.has(key);

/** Mark before attachment. Inline and full view share one mark per version. */
const live = new Map<string, number>();
let shown = !document.hidden;
function saveMarks(closed?: string) {
  const ids = pending().filter(id => id !== closed && !live.has(id)).slice(-64);
  if (shown) ids.push(...live.keys());
  lsSet(LOADING, ids.length ? ids : undefined);
}
export function markLoading(key: string) {
  interrupted.delete(key);
  live.set(key, (live.get(key) ?? 0) + 1);
  saveMarks();
  return () => {
    const count = live.get(key)! - 1;
    if (count) live.set(key, count);
    else {
      live.delete(key);
      saveMarks(key);
    }
  };
}
function visibility(event: Event) {
  shown = event.type !== "pagehide" && !document.hidden;
  if (live.size) saveMarks();
}
window.addEventListener("pagehide", visibility);
window.addEventListener("pageshow", visibility);
document.addEventListener("visibilitychange", visibility);

// ── never the whole screen ───────────────────────────────────────────────────────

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

// ── whether anybody is reading ───────────────────────────────────────────────────

/** Chats a person has pointed at, scrolled or typed in since they were opened. */
const used = new WeakSet<Element>();
export const handled = (el: EventTarget | null) => {
  const chat = (el as Element | null)?.closest?.(".pane")?.querySelector(".transcript");
  if (chat) used.add(chat);
};
for (const kind of ["wheel", "touchstart", "pointerdown", "keydown"]) {
  document.addEventListener(kind, (e) => handled(e.target), { capture: true, passive: true });
}

/**
 * Whether something in the chat may still take its own size, though text follows it: the chat is
 * followed at its end, or was just opened and left alone. Somebody who moved it keeps their place.
 */
export function unread(el: Element): boolean {
  const chat = el.closest(".transcript");
  if (!chat) return true;
  if (chat.hasAttribute("data-reading")) return false;
  return !used.has(chat) || chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 4;
}

// ── size messages ────────────────────────────────────────────────────────

/**
 * `hand`: the reader's wheel or finger is on the page; `tap`: they pressed or changed something in it.
 * `key`: they pressed one of the app's shortcuts there.
 * `keyboard`: the page's answer when the keyboard went to it (`takeBack`): the reader pressed there, and to type.
 * `escape`: they pressed Escape there.
 * `error`: something went wrong while the page drew, the browser's name for it and the line.
 * Only our own script in the page's head can say so (assets/board-lib/keys.js): it alone was given `word`.
 * `view`: how the page says it is looked at.
 */
type Sink = { word: string; size?: (drawing: Drawing) => void; escape?: () => void; error?: (text: string) => void; hand?: (tap: boolean) => void; key?: (key: KeyboardEventInit) => void; keyboard?: (pressed: boolean, typing: boolean) => void; view?: (view: string) => void };
const frames = new Map<Window, Sink>();
let listening = false;
/** A view is a short text a page hands to its enlarged copy (a 3D model's angle): nothing else passes. */
const VIEW = /^[0-9a-z.,_-]{1,600}$/;

function onMessage(e: MessageEvent) {
  const source = e.source as Window | null;
  const sink = source ? frames.get(source) : undefined;
  if (!sink) return;
  // Board frames are sandboxed without their origin: anything else isn't one.
  if (e.origin !== "null") return;
  if (e.data?.tessera === "escape") return e.data.word === sink.word ? sink.escape?.() : undefined;
  if (e.data?.tessera === "hand") return e.data.word === sink.word ? sink.hand?.(e.data.tap === true) : undefined;
  if (e.data?.tessera === "key") return e.data.word === sink.word ? sink.key?.(e.data) : undefined;
  if (e.data?.tessera === "keyboard") return e.data.word === sink.word ? sink.keyboard?.(e.data.pressed === true, e.data.typing === true) : undefined;
  if (e.data?.tessera === "error") return e.data.word === sink.word && typeof e.data.text === "string" ? sink.error?.(e.data.text.slice(0, 80)) : undefined;
  if (e.data?.tessera === "view") return typeof e.data.view === "string" && VIEW.test(e.data.view) ? sink.view?.(e.data.view) : undefined;
  if (e.data?.tessera !== "size") return;
  const drawing = readDrawing(e.data);
  if (drawing) sink.size?.(drawing);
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
/** The visual that may have the keyboard: since the user last went to something in the app, they pressed in one of its
 *  fields, or went onto it where the browser tells the app so. */
let pointed: HTMLIFrameElement | null = null;
/** What last had the keyboard in the app, and when the user last went to something there or typed. */
let lastFocus: HTMLElement | null = null, here = 0;
let guarding = false;
/** The last the user did in the app was a press, not a key: then the keyboard doesn't go into a page by itself (Tab, a screen reader). */
let clicked = false;
/** The last key came from real keys: with those no keyboard comes up on the screen. (One on the screen names none: `code`.) */
let realKeys = false;

const editable = (el: HTMLElement | null) => !!el && (el.isContentEditable || el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !/^(button|checkbox|radio|range|color|file|submit|reset|image)$/.test(el.type)));

/** Visuals asked why the keyboard went to them, until they answer. */
const asked = new Map<HTMLIFrameElement, (pressed: boolean) => void>();
/** When each was last asked. */
const askedAt = new WeakMap<HTMLIFrameElement, number>();
/** When a visual last took the keyboard by itself. */
const pushed = new WeakMap<HTMLIFrameElement, number>();
/** The page in `el` has answered. */
export function answered(el: HTMLIFrameElement, pressed: boolean, typing: boolean) {
  // Not for a press from before the user went back to the app: the answer can be that late.
  if (typing && (askedAt.get(el) ?? 0) > here) pointed = el;
  if (pressed) pushed.delete(el);
  else pushed.set(el, performance.now());
  const back = asked.get(el);
  asked.delete(el);
  back?.(pressed);
}

/**
 * A visual's page may take the keyboard when the user presses in something of it that is typed in, not by
 * itself: a page that focuses itself while the user types somewhere in the app (to read what they
 * type) gets the keyboard taken back at once. The frame is guarded until the returned function is called.
 */
export function guardKeyboard(el: HTMLIFrameElement): () => void {
  if (!guarding) {
    guarding = true;
    lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const isGuarded = (t: EventTarget | null): t is HTMLIFrameElement => t instanceof HTMLIFrameElement && guarded.has(t);
    const takeBack = (frame: Element | null) => {
      const box = editable(lastFocus);
      if (!isGuarded(frame) || frame === pointed || asked.has(frame) || !(box || clicked)) return;
      const back = (pressed: boolean) => {
        // Nobody writes in the app: a press in the page is enough.
        if (pressed && !box) return;
        if (frame === pointed || (document.activeElement !== frame && document.hasFocus())) return;
        if (!lastFocus?.isConnected) return;
        const was = here;
        window.focus();
        // (On a touch screen the box calls the keyboard up. Put away, it stays away: nobody writes there now.)
        if (box && touchUi() && !keyboard.takes && !realKeys) dropFocus();
        else lastFocus.focus({ preventScroll: true });
        here = was;
      };
      // Only the page knows whether the user pressed in it to type there, and it runs beside the app: the keyboard is
      // often here before its word. It answers in a few milliseconds. One that keeps taking it isn't waited for.
      asked.set(frame, back);
      askedAt.set(frame, performance.now());
      if (box) setTimeout(() => {
        if (asked.get(frame) !== back) return;
        asked.delete(frame);
        pushed.set(frame, performance.now());
        back(false);
      }, performance.now() - (pushed.get(frame) ?? -1e4) < 300 ? 0 : 100);
      frame.contentWindow?.postMessage({ tessera: "keyboard", ago: performance.now() - here }, "*");
    };
    // Layout can move a frame under a stationary pointer.
    document.addEventListener("pointermove", (e) => {
      if (e.movementX || e.movementY) pointed = isGuarded(e.target) ? e.target : null;
    }, true);
    // Back in the app: a visual takes the keyboard again only when pointed at again.
    const back = () => {
      pointed = null;
      asked.clear();
      here = performance.now();
    };
    document.addEventListener("pointerdown", () => { clicked = true; }, true);
    document.addEventListener("keydown", (e) => { clicked = false; realKeys = !!e.code; back(); }, true);
    document.addEventListener("focusin", (e) => {
      if (isGuarded(e.target)) return takeBack(e.target);
      lastFocus = e.target instanceof HTMLElement ? e.target : null;
      back();
    }, true);
    // Focus going into a frame takes it from this window.
    window.addEventListener("blur", () => takeBack(document.activeElement));
  }
  guarded.add(el);
  return () => {
    guarded.delete(el);
    asked.delete(el);
    if (pointed === el) pointed = null;
  };
}

/** What a frame's page is given to prove that our own script speaks. */
export const newWord = () => Math.random().toString(36).slice(2);

/** For the `ref` of a frame in a tile or under a note: its page gets the keyboard, and keeps it, as a visual's does. */
export function guardPage(el: HTMLIFrameElement) {
  const word = (el.name = newWord());
  onMount(() => {
    onCleanup(watchFrame(el.contentWindow!, { word, keyboard: (pressed, typing) => answered(el, pressed, typing) }));
    onCleanup(guardKeyboard(el));
  });
}

/** What a page that got longer gets on top, every other time. */
const SLACK = 11;

/**
 * How tall a page's frame is, and how much of it is shown, from the heights the page reports (MIN..MAX).
 *
 * They are two numbers. A page sized to its window (`height: 80vh`) would shrink again with every frame cut to
 * its size, down to a strip. So a frame never gets shorter, and what the page leaves empty isn't shown.
 *
 * A page can also grow with its frame. It does when its heights keep following from the ones before, so much for
 * every pixel of frame (the slack keeps one that only gets a row at a time from looking like that). When it needs a part
 * of what it gets there is a height that suits both, and it goes there at once. When it never has enough
 * (`min-height: 100vh` plus padding, `200vh`) it is held at the first height it had.
 */
export function sizeGuard(start: number) {
  let frame = start, first = 0, share = 0, follows = 0, slack = false, held = false;
  let was: { frame: number; page: number } | undefined;
  /** What the page says in another frame, if it follows it. */
  let law: ((frame: number) => number) | undefined;
  return {
    next(raw: number): { frame: number; shown: number } | null {
      const page = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, raw)));
      first ||= page;
      const told = !!law && Math.abs(raw - law(frame)) <= 2;
      if (held) {
        // Its usual answer. Any other is something new in it.
        if (told) return null;
        frame = Math.max(frame, page);
        return { frame, shown: page };
      }
      follows = told ? follows + 1 : 0;
      const by = was ? frame - was.frame : 0, grew = was ? raw - was.page : 0, at = frame;
      was = { frame, page: raw };
      law = by > 0 && grew > 0 ? ((share = grew / by), (h) => raw + share * (h - at)) : undefined;
      if (law && follows && share > 0.95 && (follows > 2 || page === MAX_HEIGHT)) {
        held = true;
        frame = Math.max(start, first);
        return { frame, shown: first };
      }
      if (page > frame) {
        slack = !!law && !slack;
        const both = law && follows && share <= 0.95 ? Math.ceil((raw - share * frame) / (1 - share)) : page;
        frame = Math.min(MAX_HEIGHT, Math.max(page, both) + (slack ? SLACK : 0));
      }
      return { frame, shown: page };
    },
  };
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

/** One for all who watch from as far, by the scrolling chat. */
const observers = new WeakMap<Node, Record<string, IntersectionObserver>>();
const watchers = new WeakMap<Element, { near: (is: boolean) => void; out?: () => void }>();

/** How far outside the visible part of the chat a visual is already drawn. */
const NEAR = "900px 0px";

/**
 * Call `cb` with whether `el` is near the visible part of its scrolling chat; returns the unwatch. `out`: its whole tile went
 * out of sight, that is no scrolling past. (Without it: behind another tile or on a page further on, what is there stays, for
 * nothing may be missing when it comes back. In a mosaic that is put away nothing is near.)
 */
export function watchNear(el: HTMLElement, cb: (near: boolean) => void, margin = NEAR, out?: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    cb(true);
    return () => {};
  }
  const root = el.closest(".transcript"), of = observers.get(root ?? document) ?? {};
  observers.set(root ?? document, of);
  const io = of[margin] ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting, boundingClientRect: box } of entries) {
      const it = watchers.get(target), hidden = !box.width && target.checkVisibility?.() === false;
      if (hidden && it?.out) it.out();
      // (One that isn't drawn still has its place, one that is put away has none.)
      else if (!hidden || !target.getClientRects().length) it?.near(isIntersecting);
    }
  }, { root, rootMargin: margin });
  watchers.set(el, { near: cb, out });
  io.observe(el);
  return () => {
    io.unobserve(el);
    watchers.delete(el);
  };
}

/** How far the row `el` stands in is from the middle of the screen now (for nothing inside a row the browser doesn't draw has a place). */
export function fromMiddle(el: Element): number {
  const { top, bottom } = (el.closest(".item") ?? el).getBoundingClientRect(), middle = innerHeight / 2;
  return Math.max(0, top - middle, middle - bottom);
}

/** Call `cb` once `el` is below the visible part of its scrolling chat (above it, whatever it does moves what is in view); returns the unwatch. */
export function watchBelow(el: Element, cb: () => void): () => void {
  const io = new IntersectionObserver((entries) => entries.at(-1)!.isIntersecting || cb(), { root: el.closest(".transcript"), rootMargin: "999999px 0px 0px" });
  io.observe(el);
  return () => io.disconnect();
}
