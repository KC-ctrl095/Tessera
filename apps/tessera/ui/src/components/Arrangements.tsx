// How the tiles of a mosaic stand, in its menu: every way drawn small, with as many tiles as it has, on this screen.
import "../styles/arrangements.css";
import { For } from "solid-js";
import { fits, flow, untouched } from "../lib/arrange";
import { LAYOUTS, laidOut, setLayoutKind, tiling, workspace, type LayoutKind } from "../lib/workspace";
import { closeMenu } from "./primitives";

export function Arrangements(props: { index: number }) {
  const w = tiling.list[props.index], ids = w.order(), area = workspace.areaSize();
  const laid = (kind: LayoutKind) => laidOut(kind, flow(ids, area), ids, w.mfact(), w.weights(), area);
  const tiles = (kind: LayoutKind) => (kind === "monocle"
    ? [...ids.map((_, i) => ({ x: i / ids.length, y: 0, w: 1 / ids.length, h: 0.2 })), { x: 0, y: 0.2, w: 1, h: 0.8 }]
    : [...laid(kind).panes.values()]);
  /** (Arranged by hand it is none of them.) */
  const on = (kind: LayoutKind) => w.layout() === kind && (kind !== "dwindle" || untouched(w.root()));
  return (
    <div class="arrangements" role="group" aria-label="Arrangement" style={{ "--shape": String(Math.min(2.4, Math.max(1.2, area.w / area.h))) }}>
      <For each={LAYOUTS}>
        {(l) => (
          <button type="button" class="arrangement" role="menuitemradio" aria-checked={on(l.id)} disabled={!fits(laid(l.id), area)} title={fits(laid(l.id), area) ? l.desc : "No room for that on this screen"} onClick={() => (closeMenu(), setLayoutKind(l.id, props.index))}>
            <span class="arrangement-map" aria-hidden="true">
              <For each={tiles(l.id)}>{(r) => <i style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `calc(${r.w * 100}% - 2px)`, height: `calc(${r.h * 100}% - 2px)` }} />}</For>
            </span>
            {l.label}
          </button>
        )}
      </For>
    </div>
  );
}
