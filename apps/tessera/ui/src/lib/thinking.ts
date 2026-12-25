// Per-model reasoning modes. Each model advertises exactly the levels it
// supports (`ModelInfo.thinking`) with provider-native labels; the UI only
// ever offers those. Generic labels are a fallback for unknown models.
import type { ModelInfo } from "../proto/ModelInfo";
import type { ThinkingLevel } from "../proto/ThinkingLevel";
import type { ThinkingOption } from "../proto/ThinkingOption";

export const LEVELS: ThinkingLevel[] = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

const GENERIC: Record<ThinkingLevel, { label: string; hint: string }> = {
  auto: { label: "Server default", hint: "As your server is set up" },
  off: { label: "Off", hint: "Answer directly, no reasoning; fastest" },
  minimal: { label: "Minimal", hint: "A very short think before answering" },
  low: { label: "Low", hint: "Quick, light reasoning" },
  medium: { label: "Medium", hint: "Balanced speed and depth" },
  high: { label: "High", hint: "Thorough reasoning for hard problems" },
  xhigh: { label: "Extra high", hint: "Very thorough; best for hard, many-step work" },
  max: { label: "Max", hint: "Maximum depth; slowest and most expensive" },
};

export const genericThinking = (l: ThinkingLevel) => GENERIC[l] ?? { label: l, hint: "" };

/** The modes a model supports (empty = the model has no reasoning control). */
export function thinkingOptions(model: ModelInfo | undefined): ThinkingOption[] {
  return model?.thinking ?? [];
}

const rank = (l: ThinkingLevel) => LEVELS.indexOf(l);

/**
 * The supported level closest to `want`, mirroring the server's snapping
 * (ties go to the cheaper level; never silently turns reasoning off).
 */
export function clampThinking(want: ThinkingLevel, options: ThinkingOption[], def: ThinkingLevel = "auto"): ThinkingLevel {
  if (!options.length) return "auto";
  if (options.some((o) => o.level === want)) return want;
  if (want === "auto") return options.some((o) => o.level === def) ? def : options[0].level;
  let best: ThinkingOption | null = null;
  let bestKey = Infinity;
  for (const o of options) {
    if (o.level === "auto" || o.level === "off") continue;
    const key = Math.abs(rank(o.level) - rank(want)) * 2 + (rank(o.level) > rank(want) ? 1 : 0);
    if (key < bestKey) {
      bestKey = key;
      best = o;
    }
  }
  return best?.level ?? options[0].level;
}

/** Label for a level as this model names it. */
export function thinkingLabel(level: ThinkingLevel, model: ModelInfo | undefined): string {
  return model?.thinking?.find((o) => o.level === level)?.label ?? genericThinking(level).label;
}

/** Short label without the "(model default)" suffix, for chips. */
export const shortLabel = (label: string) => label.replace(/\s*\(model default\)\s*$/i, "").replace(/^server default$/i, "Automatic");

/** What "Server default" comes to, where the server knows it. */
const comesTo = (o: ThinkingOption) => /\(([^)]+)\)/.exec(o.hint)?.[1] ?? "";
/** The word on its chip: "Automatic (extra high)", as the header says it. */
export const chipLabel = (o: ThinkingOption) => shortLabel(o.label) + (o.level === "auto" && comesTo(o) ? ` (${comesTo(o).toLowerCase()})` : "");

/**
 * How hard a chat's model thinks, in a word for the chat's header. "Server default" says nothing there: what it comes
 * to does (the server writes that behind the hint, in brackets), and where nobody knows it nothing is said.
 */
export function levelNow(level: ThinkingLevel, model: ModelInfo | undefined): string {
  const options = thinkingOptions(model), now = clampThinking(level, options, model?.default_thinking), o = options.find((x) => x.level === now);
  const word = o?.level === "auto" ? comesTo(o) : o ? shortLabel(o.label) : "";
  // "High" says enough beside a model's name, "On" and "Off" don't.
  return /^(on|off)$/i.test(word) ? `Thinking ${word.toLowerCase()}` : word;
}
