// The tour: what somebody new needs to find their way, one thing at a time, each pointed at
// where it is. Only a person starts it (the line under the first chat, Settings → Help & tour).
//
// It stays out of the way: the app under it works as always, pressing the very thing it points
// at goes on to the next step, and while something else covers that (a menu) it waits. The list,
// where it is a drawer, it closes itself for what is under it.
import { Show, createEffect, createSignal, on, onCleanup } from "solid-js";
import "../styles/tour.css";
import { drawerOpen, setDrawerOpen, setTourStarted, setupOpen } from "../lib/ui";
import { showSidebarTab } from "./Sidebar";
import { useBackToClose } from "./primitives";

interface Mark {
  /** Where it is, the likeliest place first: the first that can be seen and pressed wins. */
  at: string[];
  text: string;
  /** It is in the list, on its Chats. */
  list?: boolean;
  /** Said instead while it is behind the button that opens the list. */
  inside?: string;
}

/** The buttons that open the list with the chats and the settings. */
const DOORS = "[aria-label='Open sidebar'], .head-menu, .rail-logo";

const MARKS: Mark[] = [
  {
    at: [".drawer-layer.open .sb-tab", ".sidebar:not(.drawer) .sb-tab", ".topbar [aria-label='Open sidebar']", ".pane.focused .head-menu", ".head-menu", ".rail-logo"],
    list: true,
    text: "Your chats are in here, the same ones on every device.",
  },
  {
    at: [".topbar .tb-new", ".pane.focused .head-new", ".head-new"],
    text: "Start a new chat here. One chat for each thing keeps them easy to find.",
  },
  {
    at: [".pane.focused .composer", ".composer"],
    text: "Write what you want to know or have done. Pictures and files can go along.",
  },
  {
    at: [".pane.focused .composer", ".composer"],
    text: "When it needs your OK or has a question, it says so above this box, in orange. It waits until you answer.",
  },
  {
    at: [".drawer-layer.open .sb-settings", ".sidebar:not(.drawer) .sb-settings", ".topbar [aria-label='Open sidebar']", ".pane.focused .head-menu", ".head-menu", ".rail [aria-label='Settings']"],
    list: true,
    text: "Here are the settings, with help and this tour.",
    inside: "The settings are in here too, at the bottom, with help and this tour.",
  },
];

const [current, setCurrent] = createSignal<number | null>(null);

/** Start it from the beginning. This file loads with what starts it; the app shows <Tour /> from then on. */
export function startTour() {
  setCurrent(0);
  setTourStarted(true);
}

/** On the screen and not under something else (an open drawer, a menu). */
function reachable(el: Element): el is HTMLElement {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
  const top = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)), Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2)));
  return !!top && (el.contains(top) || top.contains(el));
}

function target(m: Mark): HTMLElement | null {
  for (const sel of m.at) for (const el of document.querySelectorAll(sel)) if (reachable(el)) return el as HTMLElement;
  return null;
}

interface Place {
  ring: { x: number; y: number; w: number; h: number; r: string };
  x: number;
  y: number;
  /** Where the card's little corner points, from its left edge. */
  arrow: number;
  above: boolean;
  door: boolean;
}

const EDGE = 12;
const PAD = 4;
/** Waiting for its thing this long, the tour is over: nobody is taking it any more. */
const PATIENCE = 60_000;

/** The frame hugs the thing, as far from it on both sides also at the screen's edge. The card sits under or over it, and both stay on the screen. */
function place(el: HTMLElement, card: HTMLElement | undefined): Place {
  const vw = document.documentElement.clientWidth;
  const vh = window.visualViewport?.height ?? innerHeight;
  const w = card?.offsetWidth || Math.min(300, vw - 2 * EDGE);
  const h = card?.offsetHeight || 110;
  const r = el.getBoundingClientRect();
  const pad = (before: number, after: number) => Math.max(-2, Math.min(PAD, before - 2, after - 2));
  const [px, py] = [pad(r.left, vw - r.right), pad(r.top, vh - r.bottom)];
  const left = Math.max(2, r.left - px);
  const top = Math.max(2, r.top - py);
  const right = Math.min(vw - 2, r.right + px);
  const bottom = Math.min(vh - 2, r.bottom + py);
  const above = bottom + 10 + h > vh - EDGE && top - 10 - h >= EDGE;
  const x = Math.max(EDGE, Math.min(vw - w - EDGE, (left + right) / 2 - w / 2));
  const y = above ? top - 10 - h : Math.min(vh - h - EDGE, bottom + 10);
  return {
    ring: { x: left, y: top, w: right - left, h: bottom - top, r: `calc(${getComputedStyle(el).borderTopLeftRadius || "0px"} + ${Math.min(px, py)}px)` },
    x,
    y,
    arrow: Math.max(14, Math.min(w - 14, (left + right) / 2 - x)),
    above,
    door: el.matches(DOORS),
  };
}

export function Tour() {
  let card: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal<Place | null>(null);
  /** It glides from step to step, but is simply there when it comes. */
  const [glide, setGlide] = createSignal(false);
  const mark = () => (current() === null ? null : MARKS[current()!]);
  const last = () => current() === MARKS.length - 1;
  let at: HTMLElement | null = null;
  let seen = 0;
  const measure = () => {
    const m = mark();
    at = m && !setupOpen() ? target(m) : null;
    if (!at) {
      if (m && Date.now() - seen > PATIENCE) end();
      setGlide(false);
      return void setPos(null);
    }
    seen = Date.now();
    const came = !pos();
    setPos(place(at, card));
    // The card has its size once its words are in it.
    setPos(place(at, card));
    if (came) requestAnimationFrame(() => setGlide(!!pos()));
  };
  const end = () => setCurrent(null);
  const next = () => (last() ? end() : setCurrent(current()! + 1));

  // The phone's Back goes a step back, and from the first one out of the tour.
  let leave: (() => void) | undefined;
  const hold = () =>
    (leave = useBackToClose(() => {
      leave = undefined;
      if (!current()) return end();
      setCurrent(current()! - 1);
      hold();
    }));
  createEffect(
    on(
      () => current() === null,
      (over) => {
        if (!over) return void hold();
        leave?.();
        leave = undefined;
        setPos(null);
      },
    ),
  );
  onCleanup(() => leave?.());

  // What the step is about has to be in sight: the list goes for what is under it, and shows the chats for what is in it.
  createEffect(
    on(current, () => {
      const m = mark();
      if (m?.list) showSidebarTab("chats");
      else if (m && drawerOpen()) setDrawerOpen(false);
    }),
  );
  createEffect(
    on([current, setupOpen], ([i]) => {
      if (i === null) return;
      seen = Date.now();
      measure();
      // Drawers slide and tiles settle: it stays with the thing it means.
      const t = setInterval(measure, 250);
      const now = () => measure();
      addEventListener("resize", now);
      window.visualViewport?.addEventListener("resize", now);
      onCleanup(() => {
        clearInterval(t);
        removeEventListener("resize", now);
        window.visualViewport?.removeEventListener("resize", now);
      });
    }),
  );
  // Pressing the thing itself does what it does, and counts as "Next"; the button of the list only leads to it.
  const pressed = (e: MouseEvent) => {
    if (current() !== null && at && !at.matches(DOORS) && e.target instanceof Node && at.contains(e.target)) next();
  };
  const onKey = (e: KeyboardEvent) => {
    if (current() !== null && e.key === "Escape" && !e.defaultPrevented) end();
  };
  document.addEventListener("click", pressed);
  addEventListener("keydown", onKey);
  onCleanup(() => {
    document.removeEventListener("click", pressed);
    removeEventListener("keydown", onKey);
  });

  return (
    <Show when={mark() && pos()}>
      {(p) => (
        <div class="tour" classList={{ glide: glide() }}>
          <div class="tour-ring" style={{ transform: `translate(${p().ring.x}px, ${p().ring.y}px)`, width: `${p().ring.w}px`, height: `${p().ring.h}px`, "border-radius": p().ring.r }} />
          <div ref={card} class="tour-card" classList={{ above: p().above }} role="dialog" aria-label="Tour" style={{ transform: `translate(${p().x}px, ${p().y}px)`, "--arrow": `${p().arrow}px` }}>
            <span class="tour-arrow" />
            <p aria-live="polite">{(p().door && mark()!.inside) || mark()!.text}</p>
            <div class="tour-actions">
              <span class="tour-count">
                {current()! + 1} of {MARKS.length}
              </span>
              <span class="spacer" />
              <Show when={!last()}>
                <button type="button" class="btn btn-sm btn-ghost" onClick={end}>
                  Skip
                </button>
              </Show>
              <button type="button" class="btn btn-sm btn-primary" onClick={next}>
                {last() ? "Done" : "Next"}
              </button>
            </div>
          </div>
        </div>
      )}
    </Show>
  );
}
