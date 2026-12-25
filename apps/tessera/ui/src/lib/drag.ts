// Pointer-event drags: tiles lifted by their header, and chats/bots dragged
// from the sidebar. One engine so both look and feel the same.
//
// · A drag starts after a few pixels (so a click on the title still renames),
//   or after a long-press on touch (so a swipe still swipes).
// · The dragged thing follows the pointer through a rAF-batched transform:
//   the tile itself lifts like a card picked up by the grab point (about
//   half size, flat — 2D only, at most a 1.5° lean into the motion — with a
//   soft shadow); sidebar items get a small card. Nothing else re-renders per
//   move.
// · Hit testing runs once per frame; the drop hint only updates on change.
// · Esc cancels and the tile glides back; a successful drop hands over to the
//   workspace's FLIP (see `landing`), so the tile settles from where it was.
import { dropPayload, hitTestAt } from "./dnd";
import { dropHint, setDropHint, setLiveDrag, swallowNextClick, type DragPayload, type DragSpec, type DropHint, type Landing, type Press } from "./dragState";
import { letGo, move, motionMs } from "./motion";
import { dropPin, pinAt } from "./pins";
import { reducedMotion } from "./util";

function finishDrag(a: Animation | undefined, speed: "--t" | "--t-slow", done: () => void) {
  if (!a) return done();
  const finish = () => { clearTimeout(timer); a.onfinish = a.oncancel = null; done(); letGo(a); };
  const timer = setTimeout(finish, motionMs(speed) + 64);
  a.onfinish = a.oncancel = finish;
}

const sameHint = (a: DropHint | null, b: DropHint | null) => {
  if (!a || !b) return a === b;
  if ("ws" in a) return "ws" in b && a.ws === b.ws;
  if ("snap" in a) return "snap" in b && a.snap === b.snap;
  if ("pin" in a) return "pin" in b && a.pin === b.pin && a.after === b.after;
  return "paneId" in b && "paneId" in a && a.paneId === b.paneId && a.zone === b.zone;
};

/** The press being tracked; a new press replaces one that never became a drag. */
let current: { live: () => boolean; stop: () => void; poke: () => void } | null = null;

/** Run a frame of the live drag now (what's under the pointer changed without it moving). */
export const pokeDrag = () => current?.poke();

/** Follow a press (`press` in lib/dragState.ts): it may become a drag, or be one already. */
export function follow(p: Press, spec: DragSpec) {
  if (current) {
    if (current.live()) return;
    current.stop();
  }
  const { on: handle, id: pid, x: sx, y: sy } = p;
  const touch = p.type === "touch";
  const hold = touch ? spec.longPress : undefined;
  const threshold = spec.threshold ?? 5;
  let { px, py } = p;
  let live = false;
  let held = false;
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let raf = 0;
  let el: HTMLElement | null = null;
  let r0: DOMRect | null = null;
  let scale = 1;
  const rot = 0;

  const transformNow = () => {
    const o = spec.offset?.() ?? { x: 0, y: 0 };
    return spec.kind === "tile"
      ? `translate(${px - sx + o.x}px, ${py - sy + o.y}px) scale(${scale}) rotate(${rot}deg)`
      : `translate(${px + 14}px, ${py + 12}px) scale(${scale}) rotate(${rot}deg)`;
  };

  const frame = () => {
    raf = 0;
    if (!live || !el) return;
    if (reducedMotion()) scale = 1;
    el.style.transform = transformNow();
    spec.onFrame?.(px, py);
    const h = spec.hitTest(px, py);
    if (!sameHint(h, dropHint())) setDropHint(h);
  };
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(frame);
  };

  const activate = () => {
    if (live || done) return;
    live = true;
    spec.closeMenu?.();
    if (touch) navigator.vibrate?.(12);
    try {
      handle.setPointerCapture(pid);
    } catch {
      /* the pointer is gone */
    }
    document.documentElement.classList.add("dragging-now");
    if (spec.kind === "tile" && spec.tile) {
      el = spec.tile;
      r0 = el.getBoundingClientRect();
      // A card about half the tile's size, so what's under it stays visible.
      scale = reducedMotion() ? 1 : Math.max(0.5, Math.min(0.6, 560 / Math.max(1, r0.width), 520 / Math.max(1, r0.height)));
      el.style.transformOrigin = `${sx - r0.left}px ${sy - r0.top}px`;
      el.classList.add("lifted");
    } else {
      el = document.createElement("div");
      el.className = "drag-card";
      const mark = document.createElement("span");
      mark.className = "drag-card-mark";
      const text = document.createElement("span");
      text.textContent = spec.label;
      el.append(mark, text);
      scale = reducedMotion() ? 1 : 0.96;
      el.style.transform = transformNow();
      document.body.append(el);
    }
    setLiveDrag({ kind: spec.kind, tileId: spec.tileId, payload: spec.payload, label: spec.label });
    schedule();
  };

  const landing = (): Landing => {
    if (spec.kind === "tile" && r0) {
      // The grab point stays under the pointer; the tile scales around it.
      const gx = sx - r0.left;
      const gy = sy - r0.top;
      return {
        cx: px - gx * scale + (r0.width * scale) / 2,
        cy: py - gy * scale + (r0.height * scale) / 2,
        w: r0.width * scale,
        h: r0.height * scale,
        rot,
      };
    }
    return { cx: px, cy: py, w: 0, h: 0, rot };
  };

  const teardown = () => {
    done = true;
    if (current === me) current = null;
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    raf = 0;
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onCancel, true);
    window.removeEventListener("pointerdown", onDownAgain, true);
    document.removeEventListener("visibilitychange", onHidden);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("touchmove", noScroll);
    window.removeEventListener("contextmenu", noMenu, true);
    document.documentElement.classList.remove("dragging-now");
    setDropHint(null);
    setLiveDrag(null);
  };

  /** The tile glides back to its place; a card fades where it started. */
  const flyBack = () => {
    const node = el;
    if (!node) return;
    const from = node.style.transform;
    if (spec.kind === "tile") {
      node.style.transform = "";
      const a = move(node, [{ transform: from }, { transform: "none" }], "--t-slow");
      finishDrag(a, "--t-slow", () => {
        node.classList.remove("lifted");
        node.style.transformOrigin = "";
      });
    } else {
      const a = move(node, [
        { transform: from, opacity: 1 },
        { transform: `translate(${sx + 14}px, ${sy + 12}px) scale(0.85)`, opacity: 0 },
      ], "--t-slow", "--ease-out", "forwards");
      finishDrag(a, "--t-slow", () => node.remove());
    }
  };

  /** The workspace takes over the tile. A card fades where it was dropped. */
  const settle = () => {
    const node = el;
    if (!node) return;
    if (spec.kind === "tile") {
      node.style.transform = "";
      node.style.transformOrigin = "";
      node.classList.remove("lifted");
    } else {
      const a = move(node, [{ opacity: 1 }, { opacity: 0 }], "--t", "--ease", "forwards");
      finishDrag(a, "--t", () => node.remove());
    }
  };

  const onMove = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    px = ev.clientX;
    py = ev.clientY;
    if (!live) {
      const dist = Math.hypot(px - sx, py - sy);
      if (hold !== undefined && !held) {
        // Moving before the long-press fires is a swipe or a scroll, not a drag.
        if (dist > 8) {
          teardown();
        }
        return;
      }
      if (dist < (held ? 1 : threshold)) return;
      activate();
    }
    ev.preventDefault();
    schedule();
  };
  const release = () => {
    const wasLive = live;
    // What counts is where it was let go, also when that move still waits for its frame.
    if (raf) {
      cancelAnimationFrame(raf);
      frame();
    }
    const hint = dropHint();
    const land = wasLive ? landing() : null;
    teardown();
    if (!wasLive) return;
    swallowNextClick();
    let ok = false;
    if (hint && land) {
      try {
        ok = spec.drop(hint, land);
      } catch (err) {
        console.error(err);
      }
    }
    if (ok) settle();
    else flyBack();
  };
  const onUp = (ev: PointerEvent) => {
    if (ev.pointerId === pid) release();
  };
  const onCancel = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    const wasLive = live;
    teardown();
    if (wasLive) flyBack();
  };
  /**
   * The press can't still be down: a new first press of the same kind came, or the app went
   * to the background. Its release never reached the page (a system gesture took the touch,
   * the screen folded): the tile goes back instead of staying lifted, and nothing else
   * waits on a drag that will never end.
   */
  const abandon = () => {
    const wasLive = live;
    teardown();
    if (wasLive) flyBack();
  };
  const onDownAgain = (ev: PointerEvent) => {
    if (ev.isPrimary && ev.pointerType === p.type) abandon();
  };
  const onHidden = () => {
    if (document.visibilityState === "hidden") abandon();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !live) return;
    ev.preventDefault();
    ev.stopPropagation();
    teardown();
    flyBack();
    // The button is still down: its click must not rename or open anything.
    window.addEventListener("pointerup", () => swallowNextClick(), { capture: true, once: true });
  };
  // Once picked up, the finger moves the tile, not the page.
  const noScroll = (ev: TouchEvent) => {
    if ((live || held) && ev.cancelable) ev.preventDefault();
  };
  const noMenu = (ev: Event) => {
    if (live || timer) ev.preventDefault();
  };

  const me = { live: () => live, stop: teardown, poke: () => live && schedule() };
  current = me;
  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", onCancel, true);
  window.addEventListener("pointerdown", onDownAgain, true);
  document.addEventListener("visibilitychange", onHidden);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("touchmove", noScroll, { passive: false });
  window.addEventListener("contextmenu", noMenu, true);
  if (hold !== undefined) timer = setTimeout(() => (spec.closeMenu ? (held = true) : activate()), hold - (performance.now() - p.at));
  else if (p.far) {
    activate();
    if (p.over) release();
  }
}

/** A chat or bot out of the sidebar (`dragItem` in lib/dragState.ts). */
export const itemDrag = (payload: DragPayload, label: string, pinned: boolean, touch: boolean, closeMenu?: () => void): DragSpec => ({
  kind: "payload",
  label,
  payload,
  hitTest: (x, y) => (pinned && pinAt(x, y)) || (touch ? null : hitTestAt(x, y)),
  drop: (hint) => "pin" in hint && payload.kind === "session" ? (void dropPin(payload.id, hint), true) : dropPayload(payload, hint),
  // As long as the menu's own hold (`longPress`).
  ...(touch ? { longPress: 480, closeMenu } : {}),
});
