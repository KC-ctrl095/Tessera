// The row of tiles on phones and foldables (lib/row.ts): the same space everywhere, the grip in the middle of
// its gap, and tiles that keep their width as the pages turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gapBefore, partAt, rowOf, shiftTo } from "../src/lib/row.ts";

const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} is not ${b}`);
const SCREENS = [673, 693, 769, 841, 915, 1099];

test("a pair has the same space left, between and right on every page", () => {
  for (const width of SCREENS) for (const gap of [0, 6, 12]) for (const share of [0.3, 0.5, 0.68]) for (const tiles of [2, 3, 5, 9]) {
    const r = rowOf({ tiles, width, gap, side: 2, share });
    for (let s = 0; s + 1 < tiles; s++) {
      const at = shiftTo(r, s), what = `${width} wide, gap ${gap}, share ${share}, page ${s}`;
      near(r.x[s] - at, gap, `${what}, left`);
      near(r.x[s + 1] - (r.x[s] + r.w[s]), gap, `${what}, between`);
      near(width - (r.x[s + 1] + r.w[s + 1] - at), gap, `${what}, right`);
      near(gapBefore(r, s + 1), (r.x[s] + r.w[s] + r.x[s + 1]) / 2, `${what}, the grip`);
    }
  }
});

test("a grip dragged somewhere stands there", () => {
  for (const width of SCREENS) for (const gap of [0, 6, 12]) for (const at of [260, 336.5, 410]) {
    const left = partAt(at, width, gap);
    for (const s of [0, 1]) {
      const r = rowOf({ tiles: 4, width, gap, side: 2, share: s % 2 ? 1 - left : left });
      near(gapBefore(r, s + 1) - shiftTo(r, s), at, `${width} wide, gap ${gap}, page ${s}`);
    }
  }
});

test("one tile on screen fills it, on a phone from edge to edge", () => {
  const phone = rowOf({ tiles: 3, width: 344, gap: 0, side: 1, share: 0.5 });
  assert.deepEqual(phone.w, [344, 344, 344]);
  assert.deepEqual([0, 1, 2].map((i) => shiftTo(phone, i)), [0, 344, 688]);
  const wide = rowOf({ tiles: 3, width: 693, gap: 6, side: 1, share: 0.4 });
  assert.deepEqual(wide.w, [681, 681, 681]);
  near(wide.x[2] - shiftTo(wide, 2), 6, "the last one stands like the first");
});

test("while one takes the screen the others keep their width beside it", () => {
  const pair = rowOf({ tiles: 3, width: 693, gap: 6, side: 2, share: 0.5 });
  const r = rowOf({ tiles: 3, width: 693, gap: 6, side: 1, share: 0.5, full: (i) => i === 1 });
  assert.deepEqual([r.w[0], r.w[2]], [pair.w[0], pair.w[2]]);
  assert.equal(r.w[1], 681);
  near(r.x[2], r.x[1] + 681 + 6, "the next one starts after it");
});

test("no tiles, no trouble", () => {
  const r = rowOf({ tiles: 0, width: 693, gap: 6, side: 1, share: 0.5 });
  assert.equal(shiftTo(r, 0), 0);
});
