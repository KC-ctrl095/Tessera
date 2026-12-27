// Only sample thin strips. A plain margin can agree across many pictures
// without belonging to a fixed bar; look for stationary detail at the edge.
const COLUMNS = 48;
const ROW_PX = 2;
const LIMIT_PX = 96;
const EDGE_ACTIVITY_PX = 44;
const PAIRS = 3;

type Bars = { top: number; bottom: number };
type Sample = { top: Uint8ClampedArray; bottom: Uint8ClampedArray };
const none = (): Bars => ({ top: 0, bottom: 0 });
const contrast = (a: Uint8ClampedArray, i: number, b: Uint8ClampedArray, j: number) =>
  Math.max(Math.abs(a[i] - b[j]), Math.abs(a[i + 1] - b[j + 1]), Math.abs(a[i + 2] - b[j + 2]));

/** Height in sample rows, scanning inward from the given edge. */
export function fixedRows(a: Uint8ClampedArray, b: Uint8ClampedArray, width: number, bottom = false) {
  const stride = width * 4;
  const rows = Math.floor(a.length / stride);
  let end = 0, detailRows = 0, candidate = 0;
  for (let i = 0; i < rows; i++) {
    const row = (bottom ? rows - 1 - i : i) * stride;
    let changed = 0, detail = 0;
    for (let x = row; x < row + stride; x += 4) {
      if (contrast(a, x, b, x) > 19) changed++;
      if (x > row && contrast(b, x, b, x - 4) > 22) detail++;
    }
    if (changed > Math.max(1, width * 0.1)) {
      if (detailRows >= 3) candidate = end;
      // A clock, counter or video at the outer edge needn't move the
      // whole header. Look a little farther in for stable detail.
      if (i * ROW_PX >= EDGE_ACTIVITY_PX) return candidate;
      end = detailRows = 0;
      continue;
    }
    if (detail >= 2) {
      detailRows++;
      end = i + 1;
    }
  }
  // A single sharp line, or an entire strip that didn't change, doesn't show
  // both a bar and where it gives way to the moving page.
  return candidate;
}

export class StableBars {
  readonly size: Bars = none();
  private runs: Bars = none();
  private previous: Bars = none();
  private misses: Bars = none();

  update(top: number, bottom: number) {
    const next = { top, bottom };
    for (const edge of ["top", "bottom"] as const) {
      const value = next[edge];
      this.runs[edge] = value && Math.abs(value - this.previous[edge]) <= ROW_PX * 2 ? this.runs[edge] + 1 : Number(value > 0);
      const pinned = this.size[edge];
      if (this.runs[edge] >= PAIRS) {
        this.size[edge] = Math.min(value, this.previous[edge]);
        this.misses[edge] = 0;
      } else if (!pinned || (value && Math.abs(value - pinned) <= ROW_PX * 2)) {
        this.misses[edge] = 0;
      } else if (++this.misses[edge] >= 2) {
        // A single noisy picture shouldn't make a proven bar jump.
        this.size[edge] = 0;
      }
    }
    this.previous = next;
    return this.size;
  }
}

export class BrowserBars {
  private sampler?: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  private last?: { x: number; y: number; w: number; h: number; sample: Sample };
  private vote = new StableBars();
  private failed = false;

  get size() { return this.vote.size; }

  reset() {
    this.last = undefined;
    this.vote = new StableBars();
  }

  frame(pic: { source: CanvasImageSource; width: number; height: number }, x: number | undefined, y: number | undefined, w: number, h: number) {
    if (this.failed) return;
    if (x == null || y == null || w < 80 || h < 200) return this.reset();
    const before = this.last;
    if (before && (before.w !== w || before.h !== h || before.x !== x)) this.reset();
    if (this.last && Math.abs(y - this.last.y) < 6) return;
    const rows = Math.floor(Math.min(h / 8, LIMIT_PX) / ROW_PX);
    const strip = rows * ROW_PX * pic.height / h;
    try {
      if (!this.sampler) {
        const canvas = typeof OffscreenCanvas === "undefined" ? document.createElement("canvas") : new OffscreenCanvas(COLUMNS, rows * 2);
        this.sampler = canvas.getContext("2d", { willReadFrequently: true }) ?? undefined;
      }
      const ctx = this.sampler;
      if (!ctx) return;
      if (ctx.canvas.width !== COLUMNS) ctx.canvas.width = COLUMNS;
      if (ctx.canvas.height !== rows * 2) ctx.canvas.height = rows * 2;
      ctx.drawImage(pic.source, 0, 0, pic.width, strip, 0, 0, COLUMNS, rows);
      ctx.drawImage(pic.source, 0, pic.height - strip, pic.width, strip, 0, rows, COLUMNS, rows);
      const px = ctx.getImageData(0, 0, COLUMNS, rows * 2).data;
      const sample = { top: px.subarray(0, px.length / 2), bottom: px.subarray(px.length / 2) };
      if (this.last) {
        const previous = this.last.sample;
        this.vote.update(fixedRows(previous.top, sample.top, COLUMNS) * ROW_PX, fixedRows(previous.bottom, sample.bottom, COLUMNS, true) * ROW_PX);
      }
      this.last = { x, y, w, h, sample };
    } catch {
      this.reset();
      this.failed = true;
    }
  }
}
