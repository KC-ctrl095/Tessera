// How the tiles of a mosaic stand when nobody has arranged them: side by side for as long as a chat reads well, each as
// wide as the others, and one under the other where there is no more width. A split somebody made or moved (it has no
// `auto`) stays as it is, on every screen that has the room. Pure: the signals are in lib/workspace.ts.
import { insertAt, leaves, type DividerGeom, type Geometry, type LayoutNode, type Rect, type SplitDir } from "./workspace";

export type Area = { w: number; h: number };

/** No tile is narrower than its header needs, nor lower than its message box and two lines. */
const MIN = { h: 240, v: 150 };

const small = (w: number, h: number) => w < MIN.h - 1 || h < MIN.v - 1;

/** What is wrong with a tile's shape. A chat reads well from 600 to 1000 px wide and 800 high, and still from 420 on, half a phone high. */
const bad = (w: number, h: number) => short(w, 420, 600) + short(h, 440, 800) + Math.max(0, w / 1000 - 1) / 2 + (small(w, h) ? 99 : 0);
const short = (px: number, least: number, good: number) => (px < least ? 0.3 + 3 * (1 - px / least) : Math.max(0, (0.3 * (good - px)) / (good - least)));

/** How many tiles stand side by side in it (`h`), or one under the other (`v`). */
const along = (n: LayoutNode, dir: SplitDir): number =>
  n.t === "leaf" ? 1 : n.dir === dir ? along(n.a, dir) + along(n.b, dir) : Math.max(along(n.a, dir), along(n.b, dir));

const pixels = (r: Rect, area: Area) => [r.w * area.w, r.h * area.h] as const;

export function treeGeometry(root: LayoutNode | null, area: Area): Geometry {
  const panes = new Map<string, Rect>();
  const dividers: DividerGeom[] = [];
  const walk = (n: LayoutNode, r: Rect) => {
    if (n.t === "leaf") return void panes.set(n.pane, r);
    const { dir } = n, a = along(n.a, dir), b = along(n.b, dir), room = pixels(r, area)[dir === "h" ? 0 : 1] / MIN[dir];
    let ratio = n.auto ? a / (a + b) : n.ratio;
    if (a + b <= room) ratio = Math.min(Math.max(ratio, a / room), 1 - b / room);
    dividers.push({ id: n.id, dir, parent: r, ratio, target: { kind: "split", id: n.id } });
    const w = r.w * ratio, h = r.h * ratio;
    walk(n.a, dir === "h" ? { ...r, w } : { ...r, h });
    walk(n.b, dir === "h" ? { ...r, x: r.x + w, w: r.w - w } : { ...r, y: r.y + h, h: r.h - h });
  };
  if (root) walk(root, { x: 0, y: 0, w: 1, h: 1 });
  return { panes, dividers };
}

/** Every tile can be used at its size. */
export const fits = (g: Geometry, area: Area) => [...g.panes.values()].every((r) => !small(...pixels(r, area)));

export const faults = (root: LayoutNode, area: Area) => [...treeGeometry(root, area).panes.values()].reduce((sum, r) => sum + bad(...pixels(r, area)), 0);

const pile = (list: LayoutNode[], dir: SplitDir): LayoutNode => list.reduceRight((b, a) => ({ t: "split", id: `${leaves(b)[0]}:${dir}`, dir, ratio: 0.5, auto: true, a, b }));

/** As many columns as read well, with the tiles in their order in them. */
export function flow(ids: string[], area: Area): LayoutNode | null {
  let best: LayoutNode | null = null, least = Infinity;
  for (let n = 1; n <= ids.length; n++) {
    const cut = (i: number) => Math.floor((i * ids.length) / n);
    const tree = pile(Array.from({ length: n }, (_, i) => pile(ids.slice(cut(i), cut(i + 1)).map((pane) => ({ t: "leaf", pane })), "v")), "h");
    const sum = faults(tree, area);
    if (sum < least) [best, least] = [tree, sum];
  }
  return best;
}

/** Nobody arranged it: every split was made by itself. */
export const untouched = (n: LayoutNode | null): boolean => !n || n.t === "leaf" || (!!n.auto && untouched(n.a) && untouched(n.b));

/** The tree as this screen shows it: one nobody arranged, made on a screen of another shape, is laid out anew. */
export function forScreen(root: LayoutNode | null, area: Area): LayoutNode | null {
  if (!root || !untouched(root)) return root;
  const anew = flow(leaves(root), area)!;
  return faults(root, area) > faults(anew, area) + 1 ? anew : root;
}

/** No tile that is new, or not as big as it `was`, is smaller than this. */
export const roomy = (now: Geometry, was: Geometry, area: Area, least: Area) =>
  [...now.panes].every(([id, r]) => {
    const [w, h] = pixels(r, area), before = was.panes.get(id), [bw, bh] = before ? pixels(before, area) : [Infinity, Infinity];
    return (w > bw - 1 && h > bh - 1) || (w > least.w - 1 && h > least.h - 1);
  });

/** A new tile goes where it leaves all of them the best shape: beside `near` when that makes no difference. `room`: where it leaves them that much, if there is such a place. */
export function added(root: LayoutNode | null, id: string, near: string | null, area: Area, room?: Area): LayoutNode {
  let best: LayoutNode | undefined, least = Infinity;
  const was = room && treeGeometry(root, area);
  for (const to of leaves(root))
    for (const dir of ["h", "v"] as const) {
      const tree = insertAt(root, to, id, dir, true);
      const sum = faults(tree, area) + (to === near ? 0 : 0.1) + (was && !roomy(treeGeometry(tree, area), was, area, room) ? 99 : 0);
      if (sum < least) [best, least] = [tree, sum];
    }
  return best ?? insertAt(root, null, id, "h", true);
}
