// The two places that depend on more than the shapes: beside the chat that opened it, and where a closed tile stood.
// (Every other new tile: `added` in lib/arrange.ts.) Pure, like there.
import { faults, fits, flow, forScreen, treeGeometry, untouched, type Area } from "./arrange";
import { uid } from "./util";
import { insertAt, leaves, type LayoutNode, type Rect } from "./workspace";

const share = (a: Rect, b: Rect) => {
  const ends = (p: number, pl: number, q: number, ql: number) => Math.abs(p + pl - q) < 0.01 || Math.abs(q + ql - p) < 0.01;
  const over = (p: number, pl: number, q: number, ql: number) => Math.min(p + pl, q + ql) - Math.max(p, q) > 0.01;
  return (ends(a.x, a.w, b.x, b.w) && over(a.y, a.h, b.y, b.h)) || (ends(a.y, a.h, b.y, b.h) && over(a.x, a.w, b.x, b.w));
};

/** It shares a side with `near` on the screen, and is the next one after it where one goes from tile to tile. Then the shapes count, and that the others move as little as they can. */
export function beside(root: LayoutNode | null, id: string, near: string | null, area: Area): LayoutNode | undefined {
  const all = leaves(root);
  if (!root || !near || !all.includes(near)) return;
  const was = treeGeometry(root, area).panes;
  const ways = (["h", "v"] as const).map((dir) => insertAt(root, near, id, dir, true));
  if (untouched(root)) for (let i = 0; i <= all.length; i++) ways.push(flow(all.toSpliced(i, 0, id), area)!);
  let best: LayoutNode | undefined, least = Infinity;
  for (const way of ways) {
    const tree = forScreen(way, area)!, now = treeGeometry(tree, area);
    if (!fits(now, area) || !share(now.panes.get(id)!, now.panes.get(near)!)) continue;
    const order = leaves(tree);
    let sum = faults(tree, area) + (order[order.indexOf(near) + 1] === id ? 0 : 1);
    for (const [other, r] of was) sum += Math.abs(now.panes.get(other)!.x - r.x) + Math.abs(now.panes.get(other)!.y - r.y);
    if (sum < least) [best, least] = [tree, sum];
  }
  return best;
}

/** Beside what it stood beside in `before`, on the same side. What of that is gone too doesn't count. */
export function putBack(root: LayoutNode | null, before: LayoutNode, id: string): LayoutNode {
  const leaf: LayoutNode = { t: "leaf", pane: id }, now = leaves(root);
  const around = (n: LayoutNode): LayoutNode | undefined => {
    if (!root || n.t === "leaf") return;
    const first = leaves(n.a).includes(id);
    const closer = around(first ? n.a : n.b);
    if (closer) return closer;
    const near = leaves(first ? n.b : n.a).filter((x) => now.includes(x));
    if (!near.length) return;
    const beside = (at: LayoutNode): LayoutNode => {
      if (at.t === "split" && near.every((x) => leaves(at.a).includes(x))) return { ...at, a: beside(at.a) };
      if (at.t === "split" && near.every((x) => leaves(at.b).includes(x))) return { ...at, b: beside(at.b) };
      return { ...n, id: uid("s_"), a: first ? leaf : at, b: first ? at : leaf };
    };
    return beside(root);
  };
  return around(before) ?? insertAt(root, null, id, "h", true);
}
