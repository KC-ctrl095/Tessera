// A drag as the rest of the app sees it: what is carried, where it would land, and the press it begins with. What
// follows the pointer (lib/drag.ts) comes with the other parts that tiles need only once they are on the screen
// (lib/tileParts.ts). A press that is faster than they are waits for them here.
import { createSignal } from "solid-js";
import { onDemand } from "./onDemand";
import type { DropZone, SnapRegion } from "./workspace";

export type DragPayload = { kind: "session"; id: string } | { kind: "bot"; id: string } | { kind: "new" };

/** Where a drop would land: a tile edge/centre, a workspace pill, (tiles only) a side or corner of the mosaic, or beside a pinned chat. */
export type DropHint = { paneId: string; zone: DropZone } | { ws: number } | { snap: SnapRegion } | { pin: string; after: boolean };

export const [dropHint, setDropHint] = createSignal<DropHint | null>(null);

export interface LiveDrag {
  kind: "tile" | "payload";
  /** The lifted tile. */
  tileId?: string;
  payload?: DragPayload;
  label: string;
}

export const [liveDrag, setLiveDrag] = createSignal<LiveDrag | null>(null);

/** Where the dragged thing was on screen when it was dropped (client px). */
export interface Landing {
  /** Visual centre. */
  cx: number;
  cy: number;
  /** Visual size. */
  w: number;
  h: number;
  rot: number;
}

export interface DragSpec {
  kind: "tile" | "payload";
  label: string;
  /** kind "tile": the tile element that lifts. */
  tile?: HTMLElement;
  tileId?: string;
  payload?: DragPayload;
  /** Resolve what is under the pointer. */
  hitTest: (x: number, y: number) => DropHint | null;
  /** Commit the drop; false means nothing happened (the tile glides back). */
  drop: (hint: DropHint, landing: Landing) => boolean;
  /** Touch: hold this long to pick up (ms). Without it touch drags like a mouse. */
  longPress?: number;
  /** Touch: the hold itself opens a menu. Moving on with the finger closes it and picks up. */
  closeMenu?: () => void;
  /** Pixels to move before a mouse drag starts. */
  threshold?: number;
  /** Each frame of a live drag, with the pointer (e.g. turning pages at the screen's sides). */
  onFrame?: (x: number, y: number) => void;
  /** How far the lifted tile's own container moved since the drag began (its page turned): kept under the pointer. */
  offset?: () => { x: number; y: number };
}

type Parts = typeof import("./tileParts");
export const tileParts = onDemand<Parts>(() => import("./tileParts"));

/** A press on something that can be dragged: where and when it began, and where it is by now. */
export interface Press {
  on: HTMLElement;
  id: number;
  type: string;
  x: number;
  y: number;
  at: number;
  px: number;
  py: number;
  /** It became a drag before the parts were there… */
  far?: boolean;
  /** …and was let go as well. */
  over?: boolean;
}

/** Swallow the click that follows a drag (e.g. on the title button or a sidebar row). */
export function swallowNextClick() {
  const swallow = (ev: MouseEvent) => {
    ev.stopPropagation();
    ev.preventDefault();
  };
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
}

const WATCHED = ["pointermove", "pointerup", "pointercancel"] as const;

/** Start tracking a possible drag from a pointerdown. */
export function press(e: PointerEvent, what: (m: Parts) => DragSpec) {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  const { clientX: x, clientY: y } = e, touch = e.pointerType === "touch";
  const p: Press = { on: e.currentTarget as HTMLElement, id: e.pointerId, type: e.pointerType, x, y, at: performance.now(), px: x, py: y };
  const ready = tileParts.get();
  if (ready) return ready.follow(p, what(ready));
  const marks = document.documentElement.classList;
  let waits = true;
  const see = (ev: PointerEvent) => {
    if (ev.pointerId !== p.id) return;
    p.px = ev.clientX;
    p.py = ev.clientY;
    const far = p.far || Math.hypot(p.px - x, p.py - y) > (touch ? 8 : 5);
    p.over = ev.type !== "pointermove";
    // (A finger that goes on without holding still swipes or scrolls.)
    p.far = far && !touch && ev.type !== "pointercancel";
    waits = p.far || (!far && !p.over);
    marks.toggle("dragging-now", p.far && !p.over);
    if (p.far && p.over) swallowNextClick();
    if (p.over || !waits) stop();
  };
  const stop = () => WATCHED.forEach((type) => window.removeEventListener(type, see, true));
  WATCHED.forEach((type) => window.addEventListener(type, see, true));
  void tileParts.load().then((m) => {
    stop();
    if (m && waits) m.follow(p, what(m));
    else if (waits) marks.remove("dragging-now");
  });
}

/**
 * Drag a chat or bot out of the sidebar, a pinned chat also between the others. Mouse and pen:
 * touch rows scroll and long-press for a menu, from which a pinned one can be dragged on.
 */
export function dragItem(e: PointerEvent, payload: DragPayload, label: string, closeMenu?: () => void) {
  const touch = e.pointerType === "touch";
  const pinned = (e.currentTarget as HTMLElement).dataset.pin !== undefined;
  if (touch && !pinned) return;
  if ((e.target as HTMLElement).closest("input, textarea, [data-nodrag]")) return;
  press(e, (m) => m.itemDrag(payload, label, pinned, touch, closeMenu));
}
