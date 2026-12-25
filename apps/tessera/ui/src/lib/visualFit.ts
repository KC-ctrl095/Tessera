// The host cannot inspect a sandboxed page. Accept only its bounded layout
// hints, never markup, text or instructions to open another view.
/**
 * `full`: the width the page's layout needs (pages from older servers don't say). `fill`: it can use
 * any height.
 */
export type Drawing = { height: number; width: number; content: boolean; clipped: boolean; narrow: boolean; full?: number; fill?: true };

const MAX_WIDTH = 4096;
/** Drawn smaller than this, a page's text needs the enlarged view. */
export const READABLE = 0.62;

export function readDrawing(value: unknown): Drawing | null {
  const d = value as Partial<Drawing> | null;
  if (!d || !Number.isSafeInteger(d.height) || !Number.isSafeInteger(d.width) ||
    typeof d.content !== "boolean" || typeof d.clipped !== "boolean" || typeof d.narrow !== "boolean") return null;
  const { height, width, content, clipped, narrow } = d as Drawing;
  const full = Number.isSafeInteger(d.full) && d.full! >= width ? Math.min(d.full!, MAX_WIDTH) : undefined;
  return { height, width, content, clipped, narrow, full, ...(d.fill === true ? { fill: true as const } : {}) };
}

/** Whether `d` was laid out at `width` (a scrollbar can take some of it in a first measurement), not before a resize. */
export const laidOutAt = (d: Drawing, width: number) => width >= d.width - 2 && width <= d.width + 20;

/**
 * How a page that needs `need` px is laid out in a column of `width`: at the column's width when it
 * fits, else wider and drawn smaller, like a picture, so all of it is seen without scrolling.
 * The width a layout needs leaves its flexible parts (a bar's track between a label and a value) at
 * nothing, so it gets a quarter more where the text stays readable.
 */
export function layoutFor(need: number | undefined, width: number): { width: number; scale: number } {
  if (!need || !width || need <= width + 2) return { width, scale: 1 };
  const wide = Math.max(need, Math.floor(Math.min(need * 1.25, width / READABLE, 780)));
  return { width: wide, scale: width / wide };
}

/**
 * The width a page needs, learned from its reports. Each wider layout can ask for more again; a page
 * that always asks for the same share more (`width: 120%`) would never stop, so that ends it.
 */
export function widthNeed() {
  let need: number | undefined, rounds = 0, share = 0;
  return {
    /** The width to lay it out for, when this report asks for more than it had: `at`, some of which a scrollbar can take in a first measurement. */
    more(d: Drawing, at = d.width): number | undefined {
      const had = Math.max(d.width, at);
      if (!d.content || !d.full || d.full <= had + 2 || (need && d.full <= need + 2) || rounds > 3) return undefined;
      const grew = d.full / had;
      if (rounds && Math.abs(grew - share) < 0.02) return void (rounds = 9);
      share = grew;
      rounds++;
      return (need = d.full);
    },
  };
}

/** On the whole window a visual's text is at most this much bigger, and its page never laid out wider than this, nor narrower to get bigger. */
const MOST = 2, WIDEST = 1200, NARROWEST = 320;
/** Drawn smaller than this to be seen at once, a page is better scrolled. */
const SMALLEST = 0.72;
export type Size = { w: number; h: number };

/**
 * How a visual that was `was` big in the chat grows to fill `room`: until its width or its height is full. Upright a
 * phone has hardly more width than the chat: there it goes on, laid out narrower, as long as the lines that adds find
 * room under it.
 */
export function growth(was: Size, room: Size, most = MOST, narrowest = NARROWEST): number {
  const across = room.w / was.w, down = room.h / was.h;
  const by = across < down ? Math.max(across, Math.min(Math.sqrt(across * down), room.w / narrowest)) : down;
  return Math.min(most, Math.max(1, by));
}

/**
 * How a page is laid out that has the whole window, its text and all. A little too tall for it, it is drawn smaller, so
 * that all of it is seen (a phone on its side); much taller, it scrolls. `needs`: the width its layout can't do without.
 */
export function filled(was: Size, room: Size, needs = 0) {
  // That leaves its flexible parts (a bar between a label and a number) at nothing: it keeps up to a quarter more, as in the chat.
  const roomy = (full: number) => Math.max(full, Math.min(was.w, Math.floor(full * 1.25)));
  let need = needs && roomy(needs), scale = growth(was, room), rounds = 0, grew = false, fills = false, shrunk = 0, keep: number | undefined;
  const layout = () => {
    if (fills) return { width: Math.round(room.w), height: Math.round(room.h), scale: 1 };
    const k = need ? Math.max(READABLE, Math.min(scale, room.w / need)) : scale;
    return { width: keep ?? Math.round(Math.max(need, Math.min(WIDEST, room.w / k))), height: Math.round(room.h / k), scale: k };
  };
  return {
    /** The page's width and the window's height in the page's own pixels, and how much bigger it is drawn. */
    layout,
    /** What the page says of that. Whether it is laid out another way now, or as it is and only drawn smaller. */
    more(d: Drawing): boolean | "smaller" {
      if (d.fill) return !fills && (fills = true);
      const at = layout();
      if (!d.content || rounds > 5 || !laidOutAt(d, at.width)) return false;
      rounds++;
      // Cut off somewhere: at least as wide as it was in the chat, or as a small screen where there is that much room.
      const wants = Math.max(d.full && d.full > at.width + 2 ? roomy(d.full) : 0, d.clipped || d.narrow ? Math.max(was.w, Math.min(780, room.w)) : 0);
      if (wants > at.width + 2 && wants > need) {
        need = wants;
        return true;
      }
      const by = room.h / (d.height * at.scale);
      if (by < 0.998 && at.scale * by >= SMALLEST) {
        scale = at.scale * by;
        grew = true;
        // Wider, a drawing gets taller again: in the end it keeps its width, then it fits.
        if (++shrunk > 3) keep = at.width;
        return keep ? "smaller" : true;
      }
      // Wider, it got shorter than it was: once more.
      const next = Math.min(MOST, at.scale * Math.sqrt(by), room.w / Math.max(need, NARROWEST));
      if (grew || next < at.scale * 1.04) return false;
      scale = next;
      return grew = true;
    },
  };
}
