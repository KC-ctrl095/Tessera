// Shared guards for answer fences (`card`, `chart`, `diagram`, `calc`, `status`).
// A fence's JSON is data from a model: bound it before parsing and never treat it as markup.
export type Dict = Record<string, unknown>;
export const object = (x: unknown): x is Dict => x !== null && typeof x === "object" && !Array.isArray(x);
export const number = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 1e12;
export const text = (x: unknown, max: number): x is string => typeof x === "string" && x.length <= max;
/** Every listed field is absent or a string within its limit. */
export const strings = (x: Dict, limits: Record<string, number>) => Object.entries(limits).every(([k, max]) => x[k] === undefined || text(x[k], max));
export const tones = ["good", "warn", "bad", "accent"] as const;
export type Tone = (typeof tones)[number] | "neutral";
export const tone = (x: unknown): Tone => (tones as readonly unknown[]).includes(x) ? x as Tone : "neutral";

/** At most 16,384 code units and five levels of nesting, or null. */
export function parse(src: string): unknown {
  if (src.length > 16_384) return null;
  // Bound even unknown fields before JSON.parse. Brackets in strings don't count.
  let depth = 0, quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if ((c === "[" || c === "{") && ++depth > 5) return null;
      if (c === "]" || c === "}") depth--;
    }
  }
  try { return JSON.parse(src); } catch { return null; }
}
