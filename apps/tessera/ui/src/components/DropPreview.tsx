// Where a drop will land, drawn once for the whole workspace: half a tile for
// an edge, the whole tile to swap or replace. It glides between zones (FLIP,
// transform only) instead of blinking.
import { Show, createEffect } from "solid-js";
import { MOVE_LABEL, SNAP_LABEL, ZONE_LABEL } from "../lib/dnd";
import { dropHint, liveDrag } from "../lib/dragState";
import { move } from "../lib/motion";
import { reducedMotion } from "../lib/util";
import type { Rect, SnapRegion } from "../lib/workspace";

const ZONE_GAP = 4;

export function DropPreview(props: { rectOf: (id: string) => Rect; regionOf: (r: SnapRegion) => Rect }) {
  let box: HTMLDivElement | undefined;
  let prev: Rect | null = null;
  const target = (): { r: Rect; label: string; snap?: boolean } | null => {
    const h = dropHint();
    const d = liveDrag();
    if (h && d && "snap" in h) return { r: props.regionOf(h.snap), label: SNAP_LABEL[h.snap], snap: true };
    if (!h || !d || !("paneId" in h)) return null;
    const t = props.rectOf(h.paneId);
    const half = (v: number) => v / 2 - ZONE_GAP / 2;
    const r: Rect =
      h.zone === "left"
        ? { x: t.x, y: t.y, w: half(t.w), h: t.h }
        : h.zone === "right"
          ? { x: t.x + t.w / 2 + ZONE_GAP / 2, y: t.y, w: half(t.w), h: t.h }
          : h.zone === "top"
            ? { x: t.x, y: t.y, w: t.w, h: half(t.h) }
            : h.zone === "bottom"
              ? { x: t.x, y: t.y + t.h / 2 + ZONE_GAP / 2, w: t.w, h: half(t.h) }
              : t;
    return { r, label: d.kind === "tile" ? MOVE_LABEL[h.zone] : ZONE_LABEL[h.zone] };
  };
  createEffect(() => {
    const t = target();
    if (!t) {
      prev = null;
      return;
    }
    const r = t.r;
    const o = prev;
    prev = r;
    queueMicrotask(() => {
      if (!box || !o || reducedMotion()) return;
      const dx = o.x + o.w / 2 - (r.x + r.w / 2);
      const dy = o.y + o.h / 2 - (r.y + r.h / 2);
      move(box,
        [{ transform: `translate(${dx}px, ${dy}px) scale(${o.w / Math.max(1, r.w)}, ${o.h / Math.max(1, r.h)})` }, { transform: "none" }],
        "--t",
      );
    });
  });
  return (
    <Show when={target()}>
      {(t) => (
        <>
          <div
            ref={box}
            class="drop-preview"
            classList={{ "snap-zone": !!t().snap }}
            aria-hidden="true"
            style={{ left: `${t().r.x}px`, top: `${t().r.y}px`, width: `${t().r.w}px`, height: `${t().r.h}px` }}
          />
          <div class="drop-chip" aria-hidden="true" style={{ transform: `translate(${t().r.x + t().r.w / 2}px, ${t().r.y + Math.min(t().r.h / 2, 34)}px) translate(-50%, -50%)` }}>
            {t().label}
          </div>
        </>
      )}
    </Show>
  );
}
