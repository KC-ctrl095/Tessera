// How tall a figure was at a width, so its next showing gets that frame at
// once. On the chat's first load: an answer's figure slot (lib/mdstream.ts) is
// made, with its frame, before the figure's own part has loaded
// (components/board/InlineVisual.tsx, lib/visualFrame.ts).
import { lsGet, lsSet } from "./util";

/** Heights a figure can take, in CSS pixels. */
export const MIN_HEIGHT = 32;
export const MAX_HEIGHT = 20000;

/** What the on-screen keyboard takes of the screen now (components/Workspace.tsx). */
export const keyboard = { takes: 0 };

/**
 * The share of the chat's visible height a visual may take. It never fills the screen: the app's own
 * header and message box, and the visual's title bar with its actions, stay in sight, so a page can't
 * pass for one of the app's screens. "Show all" opens a taller one to its full height, in the chat.
 */
export const SCREEN_SHARE = 0.8;
export const capFor = (visible: number) => Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.floor(visible * SCREEN_SHARE)));

/** What a visual `h` tall takes before "Show all": all of it when little more than its share (a last row isn't worth a tap). */
export const closedHeight = (h: number, cap: number) => (h > Math.max(cap * 1.15, cap + 60) ? cap : h);

const HEIGHTS_KEY = "tessera.visualHeights";
const MAX_REMEMBERED = 300;
let heights: Record<string, [number, number]> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const load = () => (heights ??= lsGet<Record<string, [number, number]>>(HEIGHTS_KEY, {}) ?? {});

/** The height a visual had at about this width, if it was seen before. */
export function knownHeight(key: string, width: number): number | undefined {
  const hit = load()[key];
  if (!hit || !width) return undefined;
  const [h, w] = hit;
  return Math.abs(w - width) <= width * 0.15 ? h : undefined;
}

export function rememberHeight(key: string, height: number, width: number) {
  const all = load();
  delete all[key];
  all[key] = [Math.round(height), Math.round(width)];
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED))) delete all[k];
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => lsSet(HEIGHTS_KEY, all), 800);
}
