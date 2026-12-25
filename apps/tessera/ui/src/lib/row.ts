// The row of tiles on phones and foldables: one or two of them fill the screen, the others wait beside
// them. Whatever is drawn in the row (tiles, pages, the grips between tiles, a tile being carried) asks
// here, so nothing sits a few pixels away from the rest. Pure: pixels in, pixels out.

export interface Row {
  /** Left edge and width of each tile, counted from the row's start. */
  x: number[];
  w: number[];
  /** Beside the tiles on screen, and between two tiles. */
  gap: number;
}

export interface RowShape {
  tiles: number;
  /** The screen's width, and the space around tiles. */
  width: number;
  gap: number;
  /** Tiles side by side on screen. */
  side: 1 | 2;
  /**
   * How much of a pair's width the first, third, fifth… tile takes. Any two neighbours then fill the
   * screen exactly, so a tile keeps its width as the pages turn: nothing is laid out again on the way.
   */
  share: number;
  /** Tiles as wide as the screen although two stand side by side elsewhere in the row. */
  full?: (i: number) => boolean;
}

export function rowOf(o: RowShape): Row {
  const x: number[] = [];
  const w: number[] = [];
  const whole = Math.max(0, o.width - 2 * o.gap);
  const pair = Math.max(0, whole - o.gap);
  for (let i = 0, at = o.gap; i < o.tiles; i++) {
    x.push(at);
    w.push(o.side === 1 && (o.full?.(i) ?? true) ? whole : pair * (i % 2 ? 1 - o.share : o.share));
    at += w[i] + o.gap;
  }
  return { x, w, gap: o.gap };
}

/** How far the row moves so that tile `i` stands at the left of the screen. */
export const shiftTo = (r: Row, i: number) => (r.x[i] ?? r.gap) - r.gap;

/** The middle of the space before tile `i`: where the grip between it and the one before belongs. */
export const gapBefore = (r: Row, i: number) => (r.x[i] ?? 0) - r.gap / 2;

/** The left tile's part of a pair for a grip standing at `at` (pixels from the screen's left edge), and back. */
export const partAt = (at: number, width: number, gap: number) => (at - 1.5 * gap) / Math.max(1, width - 3 * gap);
