// The columns of a table that is being written (./mdstream.ts): each as wide as what is in it by now, and it only gets
// wider. The last one takes what is left. So what was read stays where it is until the table is complete: then it is drawn
// anew, with the widths it has from then on, and nothing stands under it yet that this could move.
import type { Tail } from "./mdstream";

export function columns(nodes: Node[], tail: Tail) {
  const wrap = nodes.find((n): n is HTMLElement => n instanceof HTMLElement && n.classList.contains("table-wrap"));
  const table = wrap?.querySelector("table"), heads = [...(table?.querySelectorAll<HTMLElement>("th") ?? [])], wide = wrap?.clientWidth;
  if (!table || !wide) return;
  table.style.width = "auto";
  heads.forEach((th, i) => { th.style.width = ""; th.style.minWidth = `${(tail.wide === wide && tail.cols?.[i]) || 0}px`; });
  tail.wide = wide;
  const cols = tail.cols = heads.map((th) => th.getBoundingClientRect().width);
  table.style.width = "";
  // What doesn't fit scrolls, as wide as it has to be.
  const fits = cols.reduce((sum, w) => sum + w, 0) <= wide + 1;
  heads.forEach((th, i) => {
    th.style.minWidth = fits ? "" : `${cols[i]}px`;
    th.style.width = fits && i < heads.length - 1 ? `${cols[i]}px` : "";
  });
}
