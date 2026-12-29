// Small UI primitives: Popover, Menu, Modal, Toggle, Segmented, Toasts, Dialogs.
import { afterMotion } from "../lib/motion";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { Icon, type IconName } from "./icons";
import { dialog, dismissToast, drawerOpen, holdToasts, setDialog, toastSlot, toasts, type Toast } from "../lib/ui";
import { viewer } from "../lib/viewer";
import { isDesktopApp } from "../lib/native";
import { copyText, touchUi } from "../lib/util";

export type Anchor = HTMLElement | { x: number; y: number };
export type Placement = "bottom-start" | "bottom-end" | "top-start" | "top-end" | "right-start";

function anchorRect(a: Anchor): DOMRect {
  if (a instanceof HTMLElement) return a.getBoundingClientRect();
  return new DOMRect(a.x, a.y, 0, 0);
}

/** Phones get bottom sheets instead of anchored popovers. */
export const sheetMode = () => typeof window !== "undefined" && window.innerWidth < 640;

/**
 * Taps and clicks inside a board's frame never reach the app (it's another
 * document), so they could never close a menu. While any popover or menu is
 * open, frames let pointer events through to the app (`layer-open` on the
 * body): a tap on a board lands here and closes it like a tap anywhere else.
 * Counted, so nested layers release frames only when the last one closes.
 */
let layers = 0;
function holdLayer(): () => void {
  layers++;
  document.body.classList.add("layer-open");
  let done = false;
  return () => {
    if (done) return;
    done = true;
    layers = Math.max(0, layers - 1);
    if (!layers) document.body.classList.remove("layer-open");
  };
}

/** A floating layer anchored to an element or a point; closes on outside click / Escape. On phones it is a bottom sheet. */
export function Popover(props: {
  anchor: Anchor;
  onClose: () => void;
  placement?: Placement;
  class?: string;
  children: JSX.Element;
  /** Match the anchor's width. */
  matchWidth?: boolean;
  label?: string;
  /** Allow the phone bottom-sheet presentation (default true). */
  sheet?: boolean;
  /** Keep an anchored menu inside this element's horizontal edges. */
  within?: Element | null;
}) {
  let el!: HTMLDivElement;
  const [asSheet, setAsSheet] = createSignal(props.sheet !== false && sheetMode());
  // A dialog opened over it (Settings by its shortcut, a link in the menu) closes it: the
  // dialog covers what it belongs to, and a menu left floating above a dialog would sit on top.
  const depthAtOpen = modalDepth;
  createEffect(on(modals, (n) => n > depthAtOpen && props.onClose(), { defer: true }));
  // The system back gesture closes it, not what is under it or the whole app.
  onCleanup(useBackToClose(() => props.onClose()));
  const [pos, setPos] = createSignal<{ left: number; top: number; minWidth?: number; maxHeight: number }>({
    left: -9999,
    top: -9999,
    maxHeight: 400,
  });

  let side = { at: "", top: false };
  const place = () => {
    if (asSheet()) {
      if (props.within) el.style.maxWidth = "";
      setPos({ left: 0, top: 0, maxHeight: window.innerHeight });
      return;
    }
    const r = anchorRect(props.anchor);
    const vw = window.innerWidth;
    const screen = window.visualViewport?.height ?? window.innerHeight;
    const m = 8;
    const bounds = props.within?.getBoundingClientRect();
    const start = Math.max(0, bounds?.left ?? 0) + m;
    const end = Math.min(vw, bounds?.right ?? vw) - m;
    // Constrain before measuring so wrapped captions count when choosing a side.
    if (bounds) el.style.maxWidth = `${Math.max(0, end - start)}px`;
    const pw = el.offsetWidth;
    // The content's own height: a child that fits itself into the layer's limit would otherwise report that limit.
    const held = el.style.maxHeight;
    el.style.maxHeight = "none";
    const ph = el.scrollHeight;
    el.style.maxHeight = held;
    // Where all of it fits between its tile's header and message box it ends above the box, rather than half over it.
    const floor = props.within?.querySelector("[data-pop-floor]")?.getBoundingClientRect();
    const vh = floor && floor.top - r.bottom - m >= ph ? Math.min(screen, floor.top + m - 4) : screen;
    const pl = props.placement ?? "bottom-start";
    let left: number;
    let top: number;
    if (pl === "right-start") {
      left = r.right + 6;
      top = r.top;
    } else {
      left = pl.endsWith("end") ? r.right - pw : r.left;
      const below = vh - r.bottom - m;
      const above = r.top - m;
      const wantTop = pl.startsWith("top");
      // Prefer the requested side; flip when the other side fits the content better. Open, it keeps its side while
      // what it hangs from stands still: a row that opens more under it stays under the finger.
      const at = [r.top, r.bottom, screen].join();
      if (at !== side.at) side = { at, top: wantTop ? above >= ph || above > below : below < ph && above > below };
      top = side.top ? r.top - 6 - Math.min(ph, above) : r.bottom + 6;
    }
    left = Math.max(start, Math.min(left, end - pw));
    const maxHeight = Math.max(160, vh - Math.max(m, top) - m);
    top = Math.max(m, Math.min(top, vh - Math.min(ph, maxHeight) - m));
    setPos({ left, top, minWidth: props.matchWidth ? r.width : undefined, maxHeight });
  };

  /**
   * The on-screen keyboard opening or closing moves what the layer hangs from (the composer
   * drops to the bottom) without resizing the window, and over several frames: follow the
   * anchor until it has stood still for a moment.
   */
  let follow = 0;
  const followAnchor = () => {
    cancelAnimationFrame(follow);
    const a = props.anchor;
    if (asSheet() || !(a instanceof HTMLElement)) return;
    let last = "";
    let still = 0;
    let frames = 0;
    const step = () => {
      if (!a.isConnected) return;
      const r = a.getBoundingClientRect();
      const at = `${r.left},${r.top},${r.width},${r.height}`;
      if (at !== last) {
        last = at;
        still = 0;
        place();
      } else still++;
      if (still < 12 && ++frames < 90) follow = requestAnimationFrame(step);
    };
    follow = requestAnimationFrame(step);
  };

  onMount(() => {
    onCleanup(holdLayer());
    place();
    requestAnimationFrame(place);
    followAnchor();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", followAnchor);
    onCleanup(() => {
      cancelAnimationFrame(follow);
      vv?.removeEventListener("resize", followAnchor);
    });
    // Focus going into a frame or another window closes it, like a native menu.
    const onBlur = () => props.onClose();
    window.addEventListener("blur", onBlur);
    onCleanup(() => window.removeEventListener("blur", onBlur));
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (el.contains(t)) return;
      if (props.anchor instanceof HTMLElement && props.anchor.contains(t)) return;
      props.onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        props.onClose();
        if (props.anchor instanceof HTMLElement) props.anchor.focus?.();
      }
    };
    const onResize = () => {
      setAsSheet(props.sheet !== false && sheetMode());
      place();
      followAnchor();
    };
    // Defer so the click that opened us doesn't immediately close us.
    const t = setTimeout(() => document.addEventListener("pointerdown", onDown, true));
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    const ro = new ResizeObserver(() => {
      place();
      // A resized tile can still be sliding to its final position.
      if (props.within) followAnchor();
    });
    ro.observe(el);
    if (props.within) ro.observe(props.within);
    onCleanup(() => {
      clearTimeout(t);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      ro.disconnect();
    });
  });

  return (
    <Portal>
      <Show when={asSheet()}>
        <div class="sheet-backdrop" onPointerDown={() => props.onClose()} />
      </Show>
      <div
        ref={el}
        class={"popover" + (props.class ? " " + props.class : "") + (asSheet() ? " as-sheet" : "")}
        role="dialog"
        aria-label={props.label}
        style={{
          left: `${pos().left}px`,
          top: `${pos().top}px`,
          "min-width": pos().minWidth ? `${pos().minWidth}px` : undefined,
          "max-height": `${pos().maxHeight}px`,
        }}
      >
        {props.children}
      </div>
    </Portal>
  );
}

// ── Tooltips ─────────────────────────────────────────────────────────────
//
// Any element with `data-tip="Label"` (and optionally `data-kbd="Ctrl N"`)
// gets a quiet tooltip after a short hover. One global listener; nothing on
// touch devices.

export function TooltipHost() {
  const [tip, setTip] = createSignal<{ text: string; kbd?: string; x: number; y: number; below: boolean } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: HTMLElement | null = null;
  let warm = 0;
  /** Where a button was pressed. What takes its place under the resting pointer was not asked about. */
  let pressed: PointerEvent | undefined;
  onMount(() => {
    if (matchMedia("(hover: none)").matches) return;
    const show = (el: HTMLElement) => {
      const text = el.dataset.tip;
      if (!text || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      const below = r.top < 56;
      setTip({ text, kbd: touchUi() ? undefined : el.dataset.kbd, x: r.left + r.width / 2, y: below ? r.bottom + 8 : r.top - 8, below });
      warm = Date.now();
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch" || (pressed && Math.hypot(e.x - pressed.x, e.y - pressed.y) < 4)) return;
      pressed = undefined;
      const el = (e.target as HTMLElement | null)?.closest?.<HTMLElement>("[data-tip]") ?? null;
      if (el === current) return;
      current = el;
      clearTimeout(timer);
      setTip(null);
      if (!el) return;
      timer = setTimeout(() => show(el), Date.now() - warm < 600 ? 60 : 480);
    };
    const hide = () => {
      clearTimeout(timer);
      current = null;
      if (tip()) warm = Date.now();
      setTip(null);
    };
    document.addEventListener("pointerover", over, true);
    const down = (e: PointerEvent) => { pressed = e; hide(); };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", hide, true);
    window.addEventListener("blur", hide);
    document.addEventListener("scroll", hide, true);
    onCleanup(() => {
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", hide, true);
      window.removeEventListener("blur", hide);
      document.removeEventListener("scroll", hide, true);
    });
  });
  return <Show when={tip()}>{(t) => <Portal><Tip {...t()} /></Portal>}</Show>;
}

function Tip(props: { text: string; kbd?: string; x: number; y: number; below: boolean }) {
  let el!: HTMLDivElement;
  const [x, setX] = createSignal(props.x);
  // Before it is drawn for the first time: at the window's edge it moves in, whole.
  onMount(() => {
    const half = el.offsetWidth / 2;
    setX(Math.max(8 + half, Math.min(props.x, window.innerWidth - 8 - half)));
  });
  return (
    <div ref={el} class="tooltip" role="tooltip" style={{ left: `${x()}px`, top: `${props.y}px`, transform: `translate(-50%, ${props.below ? "0" : "-100%"})` }}>
      <span>{props.text}</span>
      <Show when={props.kbd}>
        <For each={props.kbd!.split(" ")}>{(k) => <kbd>{k}</kbd>}</For>
      </Show>
    </div>
  );
}

export type MenuItem =
  | {
      label: string;
      icon?: IconName;
      onSelect: () => void;
      danger?: boolean;
      /** Amber "careful" styling (YOLO). */
      warn?: boolean;
      disabled?: boolean;
      hint?: string;
      checked?: boolean;
      description?: string;
    }
  | { separator: true }
  | { heading: string }
  /** A row that opens more rows in its place, in the same menu (no second menu or sheet). */
  | { label: string; icon?: IconName; description?: string; more: MenuItem[] }
  /** A row with buttons of its own, that stays while they are pressed. */
  | { row: () => JSX.Element };

/** Keyboard-navigable menu list (use inside a Popover). */
export function Menu(props: { items: MenuItem[]; onClose: () => void; autofocus?: boolean }) {
  let el!: HTMLDivElement;
  /** "More" rows opened so far: each is replaced by its own rows. */
  const [opened, setOpened] = createSignal<MenuItem[]>([]);
  const rows = createMemo(() => props.items.flatMap((it) => ("more" in it && opened().includes(it) ? [{ separator: true } as MenuItem, ...it.more] : [it])));
  const openMore = (it: MenuItem, row: HTMLButtonElement) => {
    const at = buttons().indexOf(row);
    setOpened((o) => [...o, it]);
    // The first of the new rows takes the focus (the keyboard goes on from there).
    requestAnimationFrame(() => buttons()[at]?.focus());
  };
  const buttons = () => Array.from(el.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
  onMount(() => {
    if (props.autofocus !== false) requestAnimationFrame(() => (el.querySelector<HTMLButtonElement>("button.menu-item[aria-checked=true]") ?? buttons()[0])?.focus());
  });
  const onKey = (e: KeyboardEvent) => {
    const list = buttons();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      list[(i + 1) % list.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      list[(i - 1 + list.length) % list.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      list[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      list[list.length - 1]?.focus();
    } else if (e.key === "Tab") {
      props.onClose();
    }
  };
  return (
    <div class="menu" role="menu" ref={el} onKeyDown={onKey}>
      <For each={rows()}>
        {(it) =>
          "separator" in it ? (
            <div class="menu-sep" role="separator" />
          ) : "heading" in it ? (
            <div class="menu-heading">{it.heading}</div>
          ) : "row" in it ? (
            it.row()
          ) : "more" in it ? (
            <button type="button" class="menu-item menu-more" role="menuitem" aria-expanded="false" onClick={(e) => openMore(it, e.currentTarget)}>
              <span class="menu-icon">
                <Icon name="more" size={16} />
              </span>
              <span class="menu-text">
                <span class="menu-label">{it.label}</span>
                <Show when={it.description}>
                  <span class="menu-desc">{it.description}</span>
                </Show>
              </span>
              <Icon name="chevronDown" size={14} class="menu-go" />
            </button>
          ) : (
            <button
              type="button"
              class="menu-item"
              classList={{ danger: !!it.danger, warn: !!it.warn }}
              role={it.checked !== undefined ? "menuitemradio" : "menuitem"}
              aria-checked={it.checked !== undefined ? it.checked : undefined}
              disabled={it.disabled}
              onClick={() => {
                props.onClose();
                it.onSelect();
              }}
            >
              <span class="menu-icon">{it.icon ? <Icon name={it.icon} size={16} /> : null}</span>
              <span class="menu-text">
                <span class="menu-label">{it.label}</span>
                <Show when={it.description}>
                  <span class="menu-desc">{it.description}</span>
                </Show>
              </span>
              <Show when={it.hint}>
                <kbd class="menu-hint">{it.hint}</kbd>
              </Show>
              <Show when={it.checked}>
                <Icon name="check" size={16} class="menu-check" />
              </Show>
            </button>
          )
        }
      </For>
    </div>
  );
}

// ── global context-menu host ─────────────────────────────────────────────

interface MenuOpts {
  /** `false`: a small popover next to the anchor even on a phone, for a short menu of two or three rows. */
  sheet?: boolean;
  /** Extra class on the popover. */
  class?: string;
  /** Horizontal boundary for the popover (never for a sheet). */
  within?: Element | null;
  /** Shown instead of rows. */
  content?: () => JSX.Element;
}

const [menuState, setMenuState] = createSignal<{ anchor: Anchor; items: MenuItem[]; placement?: Placement; opts?: MenuOpts } | null>(null);

export function openMenu(anchor: Anchor, items: MenuItem[], placement?: Placement, opts?: MenuOpts) {
  setMenuState({ anchor, items, placement, opts });
}

export const closeMenu = () => setMenuState(null);

export function MenuHost() {
  return (
    <Show when={menuState()} keyed>
      {(m) => {
        // Its button says that it is open, and the row it speaks of lights up (layout.css).
        const from = m.anchor instanceof Element && m.anchor.matches("[aria-haspopup]:not([aria-expanded])") && m.anchor;
        if (from) {
          from.setAttribute("aria-expanded", "true");
          onCleanup(() => from.removeAttribute("aria-expanded"));
        }
        // Opened with the keyboard, it gives the place back that it was opened from.
        const at = document.activeElement as HTMLElement | null;
        onCleanup(() => { if (!document.documentElement.hasAttribute("data-pointer") && document.activeElement?.closest(".menu-pop")) at?.focus({ preventScroll: true }); });
        return (
          <Popover anchor={m.anchor} placement={m.placement} onClose={() => setMenuState(null)} class={m.opts?.class ? "menu-pop " + m.opts.class : "menu-pop"} sheet={m.opts?.sheet} within={m.opts?.within}>
            {m.opts?.content?.() ?? <Menu items={m.items} onClose={() => setMenuState(null)} />}
          </Popover>
        );
      }}
    </Show>
  );
}

/** Long-press (touch) → context menu. Returns handlers to spread on an element. */
export function longPress(cb: (x: number, y: number) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sx = 0;
  let sy = 0;
  let fired = false;
  return {
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      sx = e.clientX;
      sy = e.clientY;
      fired = false;
      timer = setTimeout(() => {
        fired = true;
        navigator.vibrate?.(8);
        cb(sx, sy);
      }, 480);
    },
    onPointerMove: (e: PointerEvent) => {
      if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) clearTimeout(timer);
    },
    onPointerUp: () => {
      clearTimeout(timer);
      if (fired) ignoreRelease();
    },
    onPointerCancel: () => clearTimeout(timer),
  };
}
/** What is under the finger came there after it went down: letting go must not press it. */
export function ignoreRelease() {
  const swallow = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation(); };
  const done = () => { removeEventListener("click", swallow, true); removeEventListener("pointerdown", done, true); };
  addEventListener("click", swallow, true);
  addEventListener("pointerdown", done, true);
  setTimeout(done, 300);
}

/** When a sheet, a dialog or a menu last went away (lib/twice.ts). */
export let wentAt = 0;
/** What was pressed is gone (a list's row, too): its place takes no press for a moment. */
export const wentAway = () => { wentAt = performance.now(); };

// ── Modal ────────────────────────────────────────────────────────────────

let modalDepth = 0;
/** How many modals are open (reactive: the toasts move out of their way). */
const [modals, setModals] = createSignal(0);
/**
 * WebKitGTK (the Linux desktop app) paints native scrollbars over whatever
 * is stacked above them, so a chat's scrollbar showed through Settings:
 * while a modal is open, the app under it hides its scrollbars (`modal-open`).
 */
const coverScrollbars = isDesktopApp && /Linux/.test(navigator.userAgent);
/** Open modals, innermost last: Escape closes the top one even when focus has wandered off it. */
// ── Back (Android's, the browser's) closes what is open, then undoes the last step (lib/trail.ts) ──
interface Layer {
  close: () => unknown;
  idle?: () => boolean;
  under?: boolean;
}
let pile: Layer[] = [];
/** What presses of Back find to close, the next one last. */
export const openLayers = () => pile.filter((l) => !l.idle?.());
/**
 * A press takes one page off the browser's list, so the app has pages of its own there, numbered from 1. None belongs to
 * a certain layer, there only have to be enough. Android and Chromium pass over what a page added without a tap, and so
 * would leave the app: one is only added with a tap, and none is taken away and added again when one thing closes and the
 * next one opens (more of them do no harm). With nothing open they all go, a moment later: what was tapped may still be
 * loading. This is the one I am on.
 */
let pages = 0;
/** (An older version numbered them differently, in the same browser tab: off those it is one by one.) */
const page = (): number => history.state?.pages ?? +!!history.state;
/** Where the browser was sent, until it is there. */
let aim: number | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const later = (ms: number) => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    aim = undefined;
    if (pages && !openLayers().length) go(0);
  }, ms);
};
const go = (to: number) => {
  history.go((aim = to) - pages);
  // (Should it never get there: a press came in between.)
  later(1000);
};
const settle = () => {
  const open = openLayers().length;
  if (aim !== undefined) return;
  // Without a tap a page has to wait for the next one.
  if (open > pages) navigator.userActivation?.isActive !== false && history.pushState({ tesseraOverlay: ++pages, pages }, "");
  else if (pages && !open) later(300);
};
/** A layer came, went, or found something to close again. */
export const layersChanged = () => queueMicrotask(settle);
const drop = (gone: Layer) => {
  wentAway();
  pile = pile.filter((l) => l !== gone);
  layersChanged();
};
window.addEventListener("click", () => openLayers().length > pages && settle(), true);
window.addEventListener("popstate", () => {
  const was = pages, own = aim;
  pages = page();
  aim = undefined;
  // Usually one press; the browser's list of pages can jump over several. (Forward leads nowhere.)
  for (let n = pages === own ? 0 : was - pages; n > 0; n--) {
    const l = openLayers().at(-1);
    if (!l) {
      // (Sent by the app and not there yet: a frame that loaded again has a page of its own in between. That is no press.)
      if (own === undefined) history.back();
      break;
    }
    if (l.close() !== true) drop(l);
  }
  const open = openLayers().length;
  // Something is open that has no page: forward to the one there was.
  if (open > pages && was > pages) go(Math.min(open, was));
  else if (pages && !open) go(0);
});
// Pages from before a reload lead nowhere.
if ((pages = page())) go(0);
/**
 * While an overlay (sheet, dialog, drawer, overview) is open, Back closes it
 * instead of leaving the app. `close` returns `true` when it only went a step
 * back and stays open. While the layer is `idle` Back goes on to what lies
 * under it. `under`: no overlay, but a step in the chats: whatever lies over
 * them closes first, also when it was open before. Returns a function to call
 * when the overlay closes by other means.
 */
export function useBackToClose(close: () => unknown, idle?: () => boolean, under = false): () => void {
  const layer = { close, idle, under };
  pile.splice(under ? pile.findLastIndex((l) => l.under) + 1 : pile.length, 0, layer);
  layersChanged();
  return () => drop(layer);
}

const modalStack: (() => void)[] = [];
if (typeof window !== "undefined") {
  // On `window`, so it always runs after the page's own (document-delegated) key
  // handlers: a chart or field that used Escape has marked it handled by then. On
  // `document` the order followed which module loaded first, and lazy loading
  // changed that (Escape on the Usage chart closed Settings).
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || !modalStack.length) return;
    e.preventDefault();
    modalStack[modalStack.length - 1]();
  });
}

export function Modal(props: {
  /** Says `true` when it stays open (it asks first). */
  onClose: () => unknown;
  title?: string;
  class?: string;
  children: JSX.Element;
  size?: "sm" | "md" | "lg" | "full";
  hideHeader?: boolean;
  initialFocus?: string;
  /** The content handles the back gesture itself (Settings on a phone: back goes up a level first). */
  ownBack?: boolean;
}) {
  let panel!: HTMLDivElement;
  const prevFocus = document.activeElement as HTMLElement | null;
  const close = () => props.onClose();
  onMount(() => {
    modalDepth++;
    setModals(modalDepth);
    if (coverScrollbars) document.documentElement.classList.add("modal-open");
    modalStack.push(close);
    if (!props.ownBack) onCleanup(useBackToClose(close));
    const target =
      (props.initialFocus && panel.querySelector<HTMLElement>(props.initialFocus)) ||
      panel.querySelector<HTMLElement>("[autofocus], input:not([type=hidden]), textarea, select") ||
      panel.querySelector<HTMLElement>("button:not(.modal-close)") ||
      panel;
    // A link to one place in here can have led there before this frame: that keeps the focus. (The browser itself
    // goes to an `autofocus` field, whatever was asked for.)
    const frame = requestAnimationFrame(() => {
      const at = document.activeElement;
      if (modalStack.at(-1) !== close || (at !== panel && panel.contains(at) && !at!.matches("[autofocus]"))) return;
      target.focus();
    });
    onCleanup(() => {
      cancelAnimationFrame(frame);
      modalDepth--;
      setModals(modalDepth);
      if (!modalDepth) document.documentElement.classList.remove("modal-open");
      const i = modalStack.lastIndexOf(close);
      if (i >= 0) modalStack.splice(i, 1);
      // The keyboard goes back to where it was. Not when something took it meanwhile, nor into a tile that was left since.
      const at = document.activeElement;
      if ((!at || at === document.body || panel.contains(at)) && !prevFocus?.closest?.(".pane:not(.focused)")) prevFocus?.focus?.();
    });
  });
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      // Already handled (the document-wide Escape closed a dialog above this one, or a field
      // inside used it): the delegated event still reaches this panel through that dialog's
      // portal, and must not close this one too.
      if (e.defaultPrevented) return;
      // Not the top dialog (the keyboard is still under the one just opened above): the
      // document-wide Escape closes that one instead.
      if (modalStack[modalStack.length - 1] !== close) return;
      // Handled: the document-wide Escape (modalStack) must not close the
      // modal under this one too.
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    } else if (e.key === "Tab") {
      const f = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((x) => x.offsetParent !== null);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  return (
    <Portal>
      <div
        class="modal-backdrop"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) props.onClose();
        }}
      >
        <div
          ref={panel}
          class={`modal modal-${props.size ?? "md"}` + (props.class ? " " + props.class : "")}
          role="dialog"
          aria-modal="true"
          aria-label={props.title}
          tabIndex={-1}
          onKeyDown={onKey}
        >
          <Show when={!props.hideHeader && props.title}>
            <header class="modal-head">
              <h2>{props.title}</h2>
              <button type="button" class="icon-btn modal-close" aria-label="Close" data-tip="Close" data-kbd="Esc" onClick={props.onClose}>
                <Icon name="x" />
              </button>
            </header>
          </Show>
          {props.children}
        </div>
      </div>
    </Portal>
  );
}

export const anyModalOpen = () => modalDepth > 0;

// ── form bits ────────────────────────────────────────────────────────────



export function Toggle(props: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; busy?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      class="toggle"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      aria-disabled={props.disabled || props.busy}
      aria-busy={props.busy}
      onClick={() => !props.busy && props.onChange(!props.checked)}
    >
      <span class="toggle-knob" />
    </button>
  );
}

export function CopyButton(props: { text: () => string | Promise<string>; copy?: (text: string) => Promise<boolean>; label?: string; class?: string; size?: number; disabled?: boolean }) {
  const [done, setDone] = createSignal(false);
  let t: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(t));
  return (
    <button
      type="button"
      class={"icon-btn" + (props.class ? " " + props.class : "")}
      aria-label={props.label ?? "Copy"}
      data-tip={props.disabled ? "Nothing to copy" : done() ? "Copied" : props.label ?? "Copy"}
      disabled={props.disabled}
      onClick={async (e) => {
        e.stopPropagation();
        if (await (props.copy ?? copyText)(await props.text())) {
          setDone(true);
          clearTimeout(t);
          t = setTimeout(() => setDone(false), 1400);
        }
      }}
    >
      <Icon name={done() ? "check" : "copy"} size={props.size ?? 15} />
    </button>
  );
}

// ── Toasts ───────────────────────────────────────────────────────────────

const toastIcon = (t: Toast): IconName =>
  t.level === "error" ? "alertCircle" : t.level === "warning" ? "alert" : t.level === "success" ? "circleCheck" : t.news ? "bell" : "info";

/**
 * A toast under a finger: swiped sideways (or up, where toasts come from the
 * top) it goes; while a finger, the pointer or the keyboard is on it, no toast times out.
 * Returns whether the last touch was a swipe (its click is no tap).
 */
function toastGestures(el: HTMLElement, opts: { up: () => boolean; dismiss: () => void }): () => boolean {
  let start: { x: number; y: number; id: number; axis: "x" | "y" | null } | null = null;
  let swiped = false;
  let over = false, within = false, held = false;
  const hold = () => { if (held !== (held = over || within)) holdToasts(held); };
  let stopMotion: (() => void) | undefined;
  const settle = (gone: string | null) => {
    el.style.transition = "transform var(--t) var(--ease-out), opacity var(--t) var(--ease-out)";
    el.style.transform = gone ?? "";
    el.style.opacity = gone ? "0" : "";
    if (gone) stopMotion = afterMotion(el, "transition", "transform", "--t", opts.dismiss);
  };
  el.addEventListener("pointerenter", () => { over = true; hold(); });
  el.addEventListener("pointerleave", () => { over = false; hold(); });
  el.addEventListener("focusin", () => { within = true; hold(); });
  el.addEventListener("focusout", () => { within = false; hold(); });
  onCleanup(() => { stopMotion?.(); if (held) holdToasts(false); });
  el.addEventListener("pointerdown", (e) => {
    swiped = false;
    // Swipes are for fingers; a mouse selects text and clicks the ✕.
    if (e.pointerType !== "touch" || (e.target as Element).closest("button")) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId, axis: null };
  });
  el.addEventListener("pointermove", (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (!start.axis) {
      if (Math.hypot(dx, dy) < 8) return;
      start.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      el.setPointerCapture(e.pointerId);
      el.style.transition = "none";
    }
    if (start.axis === "x") {
      el.style.transform = `translateX(${dx}px)`;
      el.style.opacity = String(Math.max(0.15, 1 - Math.abs(dx) / 260));
    } else if (opts.up()) {
      el.style.transform = `translateY(${Math.min(0, dy)}px)`;
      el.style.opacity = String(Math.max(0.15, 1 + Math.min(0, dy) / 90));
    }
  });
  const end = (e: PointerEvent, cancel: boolean) => {
    if (!start || e.pointerId !== start.id) return;
    const { axis, x, y } = start;
    start = null;
    if (!axis) return;
    swiped = true;
    const dx = e.clientX - x;
    const dy = e.clientY - y;
    if (!cancel && axis === "x" && Math.abs(dx) > 60) settle(`translateX(${dx > 0 ? 110 : -110}%)`);
    else if (!cancel && axis === "y" && opts.up() && dy < -24) settle("translateY(-120%)");
    else settle(null);
  };
  el.addEventListener("pointerup", (e) => end(e, false));
  el.addEventListener("pointercancel", (e) => end(e, true));
  return () => swiped;
}

/** A tap on a toast (not on its buttons): an agent's message opens its chat. */
function tapToast(t: Toast, e: MouseEvent, swiped: () => boolean): boolean {
  if (swiped() || (e.target as Element).closest("button") || !t.open) return false;
  t.open();
  dismissToast(t.id);
  return true;
}

function ToastActions(props: { t: Toast; more?: JSX.Element }) {
  return (
    <>
      <Show when={props.t.action}>
        {(a) => (
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              a().run();
              dismissToast(props.t.id);
            }}
          >
            {a().label}
          </button>
        )}
      </Show>
      {props.more}
      <button type="button" class="icon-btn toast-x" aria-label="Dismiss" onClick={() => dismissToast(props.t.id)}>
        <Icon name="x" size={15} />
      </button>
    </>
  );
}

/**
 * A toast in full: its title and message, its action. One
 * that opens something (an agent's message) or an error takes a phone's
 * taps and swipes whole (`toast-grab`), and so does everywhere one with
 * something to do; a passing notice lets taps through to what's under it.
 */
function ToastCard(props: { t: Toast; up: () => boolean; more?: JSX.Element }) {
  const t = props.t;
  let swiped = () => false;
  return (
    <div
      ref={(el) => (swiped = toastGestures(el, { up: props.up, dismiss: () => dismissToast(t.id) }))}
      class={`toast toast-${t.level}`}
      classList={{ "toast-opens": !!t.open, "toast-grab": !!t.open || t.level === "error", "toast-news": t.news }}
      role={t.level === "error" ? "alert" : "status"}
      data-toast={t.id}
      onClick={(e) => tapToast(t, e, swiped)}
    >
      <Icon name={toastIcon(t)} size={17} class="toast-icon" />
      <div class="toast-body">
        <Show when={t.title}>
          <div class="toast-title">{t.title}</div>
        </Show>
        <div class="toast-msg">{t.message}</div>
      </div>
      <ToastActions t={t} more={props.more} />
    </div>
  );
}

/**
 * A toast as one line in the top bar; only the newest shows. A tap opens
 * what it is about, or shows it whole with the others under the bar.
 */
function ToastPill(props: { t: Toast; newest: boolean; count: number; open: boolean; onToggle: () => void }) {
  const t = props.t;
  let line!: HTMLSpanElement;
  let swiped = () => false;
  return (
    <div
      ref={(el) => (swiped = toastGestures(el, { up: () => true, dismiss: () => dismissToast(t.id) }))}
      class={`toast toast-pill toast-${t.level}`}
      classList={{ "toast-opens": !!t.open, newest: props.newest }}
      role={t.level === "error" ? "alert" : "status"}
      data-toast={t.id}
      onClick={(e) => {
        if (tapToast(t, e, swiped) || swiped() || (e.target as Element).closest("button")) return;
        // Cut short, or more behind it: show them all.
        if (props.open || props.count > 1 || line.scrollWidth > line.clientWidth + 1) props.onToggle();
      }}
    >
      <Icon name={toastIcon(t)} size={15} class="toast-icon" />
      <span class="toast-body toast-line" ref={line}>
        <Show when={t.title}>
          <span class="toast-title">{t.title}</span>
        </Show>
        <Show when={t.message}><span class="toast-msg">{t.message}</span></Show>
      </span>
      <ToastActions
        t={t}
        more={
          <Show when={props.newest && props.count > 1}>
            <button
              type="button"
              class="toast-more"
              aria-expanded={props.open}
              aria-label={props.open ? "Hide notifications" : `${props.count - 1} more notification${props.count > 2 ? "s" : ""}`}
              onClick={props.onToggle}
            >
              <Show when={!props.open} fallback={<Icon name="chevronUp" size={14} />}>
                +{props.count - 1}
              </Show>
            </button>
          </Show>
        }
      />
    </div>
  );
}

/**
 * Where toasts show. With the top bar (an unfolded phone, a computer) the
 * newest sits in the bar's free middle as one line, never over a tile, with
 * a count for the others that drops them down as a short list. Without it
 * (a folded phone, sign-in) and over a dialog or the viewer they float: at
 * the top on a phone, the newest only, with the same count; in the corner
 * on a computer; over the open list of chats right above its foot.
 */
export function Toasts() {
  let host!: HTMLDivElement;
  const [slot, setSlot] = createSignal<{ x: number; y: number; w: number; h: number } | null>(null);
  createEffect(() => {
    const el = toastSlot();
    if (!el) return setSlot(null);
    const measure = () => {
      const r = el.getBoundingClientRect();
      setSlot(r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener("resize", measure);
    onCleanup(() => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    });
  });
  /** The list of chats lies over the bar, or over all of a phone. */
  const overList = () => drawerOpen() && modals() === 0;
  const bar = () => (modals() === 0 && !viewer() && !overList() ? slot() : null);
  const [open, setOpen] = createSignal(false);
  createEffect(() => {
    if (!toasts().length) setOpen(false);
  });
  // Open: a tap elsewhere (or Escape, in the bar) puts the list away.
  createEffect(() => {
    if (!open()) return;
    const away = (e: PointerEvent) => {
      if (!host.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !bar() || e.defaultPrevented) return;
      // Only the list closes (not a chat's run, not the tile).
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", esc, true);
    });
  });
  const toggle = () => setOpen((o) => !o);
  // Its place in the bar says that a line is there (layout.css). (The app's root asked for it with :has(), and every
  // word of an answer styled the tables and buttons of all chats anew.)
  createEffect(() => toastSlot()?.classList.toggle("taken", !!bar() && toasts().length > 0));
  // The list under the bar: centred on it, inside the window.
  const list = () => {
    const b = bar()!;
    const w = Math.min(420, window.innerWidth - 16);
    const x = Math.min(Math.max(8, b.x + b.w / 2 - w / 2), window.innerWidth - 8 - w);
    return { "--list-x": `${x - b.x}px`, "--list-w": `${w}px` };
  };
  // Floating at the top (a phone, over a dialog): toasts come from there, and go back up.
  const fromTop = () => !overList() && (window.innerWidth <= 700 ? !document.documentElement.classList.contains("has-viewer") : modals() > 0);
  return (
    <div
      ref={host}
      class="toasts"
      classList={{ "over-modal": modals() > 0, "in-bar": !!bar(), "over-list": overList(), open: open() }}
      style={
        bar()
          ? { "--bar-x": `${bar()!.x}px`, "--bar-y": `${bar()!.y}px`, "--bar-w": `${bar()!.w}px`, "--bar-h": `${bar()!.h}px` }
          : undefined
      }
      role="region"
      aria-live="polite"
      aria-label="Notifications"
    >
      <Show
        when={bar()}
        fallback={
          <For each={toasts()}>
            {(t, i) => (
              <ToastCard
                t={t}
                up={fromTop}
                more={
                  // A phone shows the newest only: the count shows (and opens) the others.
                  <Show when={i() === toasts().length - 1 && toasts().length > 1}>
                    <button
                      type="button"
                      class="toast-more"
                      aria-expanded={open()}
                      aria-label={open() ? "Show the newest only" : `${toasts().length - 1} more notification${toasts().length > 2 ? "s" : ""}`}
                      onClick={toggle}
                    >
                      <Show when={!open()} fallback={<Icon name="chevronUp" size={14} />}>
                        +{toasts().length - 1}
                      </Show>
                    </button>
                  </Show>
                }
              />
            )}
          </For>
        }
      >
        <For each={toasts()}>
          {(t, i) => <ToastPill t={t} newest={i() === toasts().length - 1} count={toasts().length} open={open()} onToggle={toggle} />}
        </For>
        <Show when={open()}>
          <div class="toast-list" style={list()}>
            <For each={[...toasts()].reverse()}>{(t) => <ToastCard t={t} up={() => false} />}</For>
          </div>
        </Show>
      </Show>
    </div>
  );
}

// ── confirm / prompt ─────────────────────────────────────────────────────

export function DialogHost() {
  return (
    <Show when={dialog()} keyed>
      {(d) => {
        const [value, setValue] = createSignal(d.kind === "prompt" ? d.value ?? "" : "");
        // Where something is lost, the filled button and Enter are the answer that loses nothing.
        const danger = d.kind === "confirm" && d.danger;
        const close = (ok: boolean) => {
          setDialog(null);
          if (d.kind === "confirm") d.resolve(ok);
          else d.resolve(ok ? value() : null);
        };
        let input: HTMLInputElement | undefined;
        createEffect(() => {
          if (input) requestAnimationFrame(() => input!.select());
        });
        return (
          <Modal onClose={() => close(false)} title={d.title} size="sm" initialFocus={d.kind === "confirm" ? ".btn-primary" : "input"}>
            <form
              class="modal-body dialog-body"
              onSubmit={(e) => {
                e.preventDefault();
                close(true);
              }}
            >
              <Show when={d.body}>
                <p class="dialog-text">{d.body}</p>
              </Show>
              <Show when={d.kind === "prompt"}>
                <label class="field">
                  <Show when={(d as { label?: string }).label}>
                    <span class="field-label">{(d as { label?: string }).label}</span>
                  </Show>
                  <input
                    ref={input}
                    class="input"
                    type={(d as { secret?: boolean }).secret ? "password" : "text"}
                    autocomplete={(d as { secret?: boolean }).secret ? "new-password" : undefined}
                    value={value()}
                    placeholder={(d as { placeholder?: string }).placeholder}
                    maxLength={(d as { maxLength?: number }).maxLength}
                    onInput={(e) => setValue(e.currentTarget.value)}
                  />
                </label>
              </Show>
              <div class="dialog-actions">
                <button type="button" class={danger ? "btn btn-primary" : "btn btn-ghost"} onClick={() => close(false)}>
                  {(d.kind === "confirm" && d.cancelLabel) || "Cancel"}
                </button>
                <button type="submit" class={danger ? "btn btn-danger" : "btn btn-primary"} disabled={d.kind === "prompt" && d.required && !value().trim()}>
                  {d.confirmLabel ?? (d.kind === "confirm" ? "Confirm" : "Save")}
                </button>
              </div>
            </form>
          </Modal>
        );
      }}
    </Show>
  );
}
