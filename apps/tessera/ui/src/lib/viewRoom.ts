// A picture or a video that fills the screen, and the buttons that come with it (components/Lightbox.tsx,
// components/chat/VideoPlayer.tsx). They stand in the black outside of it, over it or at its sides, wherever it leaves
// more of itself to see. Where there is no black the picture gives a little of its size for them. Only where that would be
// too much do they lie on it, and then all of them.

/** What a row or a column of buttons takes at an edge (px). */
const EDGE = 56;
/** The smallest a picture gets for them. */
const LEAST = 0.86;

/** The pure fitting maths (unit-tested in e2e): an image of `nw`×`nh` in a `bw`×`bh` box, never enlarged past `max`. */
export function fitSize(nw: number, nh: number, bw: number, bh: number, max = 1): { w: number; h: number; k: number } {
  if (!(nw > 0 && nh > 0 && bw > 0 && bh > 0)) return { w: 0, h: 0, k: 1 };
  const k = Math.min(bw / nw, bh / nh, max);
  return { w: nw * k, h: nh * k, k };
}

export type Room = ReturnType<typeof fitSize> & { at: "above" | "beside" | "on" };

/**
 * Where the buttons of a picture go that fills `el`, and how large it is then. It stays in the middle. `row`: it has
 * controls under it as well, which only have a place of their own with the buttons over it.
 */
export function roomFor(nw: number, nh: number, el: { w: number; h: number; safeX: number; safeY: number }, max = 1, row = false): Room {
  const x = 2 * (EDGE + el.safeX), y = 2 * (EDGE + el.safeY);
  const full = fitSize(nw, nh, el.w, el.h, max), above = fitSize(nw, nh, el.w, el.h - y, max), beside = fitSize(nw, nh, el.w - x, el.h, max);
  const enough = (r: Room | typeof full) => r.w >= full.w * LEAST;
  if (enough(above) && (row || above.w >= beside.w)) return { at: "above", ...above };
  return enough(beside) ? { at: "beside", ...beside } : { at: "on", ...full };
}
/** The size of what fills the screen, and what the device keeps for itself at its edges (its padding; the larger one of two). */
export function screenOf(el: HTMLElement) {
  const s = getComputedStyle(el), px = (a: string, b: string) => Math.max(parseFloat(a) || 0, parseFloat(b) || 0);
  return { w: el.clientWidth || innerWidth, h: el.clientHeight || innerHeight, safeX: px(s.paddingLeft, s.paddingRight), safeY: px(s.paddingTop, s.paddingBottom) };
}
