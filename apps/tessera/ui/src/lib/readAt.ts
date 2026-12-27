// Where one reads in a file's or a note's tile (ReadAt in lib/workspace.ts), kept as it is scrolled: a reload, or bringing
// the tile back, returns there, also in a tile of another width.
import { onCleanup, onMount } from "solid-js";
import { debounce } from "./util";
import { keepPlace, type ReadAt } from "./workspace";

/** Keep it for tile `paneId`: a moment after each scroll, and on the way out. */
export function keepReading(paneId: string, tile: () => HTMLElement, at: () => ReadAt | undefined) {
  const keep = debounce(() => {
    const now = tile().clientHeight ? at() : undefined;
    if (now) keepPlace(paneId, now);
  }, 150);
  onMount(() => {
    const leave = () => keep.flush();
    tile().addEventListener("scroll", keep, { capture: true, passive: true });
    window.addEventListener("pagehide", leave, true);
    onCleanup(() => (keep.cancel(), window.removeEventListener("pagehide", leave, true)));
  });
}
