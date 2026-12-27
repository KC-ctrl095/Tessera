// The large picture of a page the agent showed in the chat (`browser` `show`).
// Its result carries only the picture's id and size (`details.preview`); the
// bytes come from `get_page_preview` when the chat draws it. One fetch per
// picture while the chat's view keeps it: rows that scroll out and back in, or
// draw again, reuse it. A view of another chat starts afresh.
//
// What is kept is bounded (PICTURE_BUDGET, counted in characters of the data
// URLs): the least recently used pictures go first, never one on its way or one
// a card near the screen holds (`retainPreview`). A picture the server no longer
// has is not asked for again; a failed request (a lost connection) or a picture
// that couldn't be decoded is, after RETRY_MS.
import type { SnapshotImage } from "../proto/SnapshotImage";
import { call, onServerReset } from "./store";

export type PreviewInfo = { id: string; width: number; height: number };
export type SmallShot = { src: string; width: number; height: number };

const validData = (data: unknown): data is string => typeof data === "string" && data.length > 0 && data.length <= 1_000_000;

const PICTURE = /^image\/(jpeg|png|webp)$/;

/** The preview a `show` result names, or none (an older server, another action). */
export function previewOf(details: unknown): PreviewInfo | null {
  const p = (details as { preview?: { id?: unknown; mime?: unknown; width?: unknown; height?: unknown } } | undefined)?.preview;
  if (!p || typeof p.id !== "string" || !p.id || !PICTURE.test(String(p.mime ?? ""))) return null;
  const { width, height } = p;
  if (typeof width !== "number" || typeof height !== "number" || !(width > 0) || !(height > 0)) return null;
  return { id: p.id, width, height };
}

/** The small picture every browser step carries (at most 240 px long). */
export function shotOf(details: unknown): SmallShot | null {
  const s = (details as { shot?: { mime?: string; data?: string; width?: number; height?: number } } | undefined)?.shot;
  if (!validData(s?.data) || !s?.width || !s.height || !PICTURE.test(s.mime ?? "")) return null;
  return { src: `data:${s.mime};base64,${s.data}`, width: s.width, height: s.height };
}

/** How much picture data is kept, in characters of the data URLs (about 16 MB of text). */
export const PICTURE_BUDGET = 16 << 20;
/** When a request that failed for a passing reason may be made again. */
export const RETRY_MS = 30_000;

type Entry = {
  cache: ViewCache;
  id: string;
  done: Promise<string | null>;
  /** The picture; null when there is none to have (for now, while `failed`). */
  src?: string | null;
  /** When a passing failure happened (the request may be made again RETRY_MS later). */
  failed?: number;
  /** Cards on the page showing it. */
  holders: number;
};
type ViewCache = { session: string; pictures: Map<string, Entry> };
// Keyed by the chat view's element, so the pictures go when the view does.
const views = new WeakMap<Element, ViewCache>();
// Every kept picture, least recently used first.
const order = new Set<Entry>();
let kept = 0;
onServerReset(() => {
  for (const entry of order) drop(entry);
});

function cacheOf(view: Element, session: string): ViewCache {
  let c = views.get(view);
  if (!c || c.session !== session) {
    if (c) for (const e of c.pictures.values()) drop(e);
    views.set(view, (c = { session, pictures: new Map() }));
  }
  return c;
}
const sizeOf = (e: Entry) => (typeof e.src === "string" ? e.src.length : 0);
function drop(e: Entry) {
  if (order.delete(e)) kept -= sizeOf(e);
  if (e.cache.pictures.get(e.id) === e) e.cache.pictures.delete(e.id);
}
function touch(e: Entry) {
  if (!order.delete(e)) return;
  order.add(e);
}
function trim() {
  for (const e of order) {
    if (kept <= PICTURE_BUDGET) return;
    if (e.holders > 0 || e.src === undefined) continue;
    drop(e);
  }
}
/** The entry, unless it is a passing failure whose wait is over (then it is asked again). */
function live(view: Element, session: string, id: string): Entry | undefined {
  const c = views.get(view);
  const e = c?.session === session ? c.pictures.get(id) : undefined;
  if (e?.failed !== undefined && Date.now() - e.failed >= RETRY_MS) {
    drop(e);
    return undefined;
  }
  return e;
}

/** What is known already: the picture, null when it can't be had (now), undefined while unknown. */
export function knownPreview(view: Element, session: string, id: string): string | null | undefined {
  const e = live(view, session, id);
  if (e) touch(e);
  return e?.src;
}

/** After a passing failure: how long until the picture may be asked for again; else null. */
export function retryIn(view: Element, session: string, id: string): number | null {
  const e = live(view, session, id);
  return e?.failed === undefined ? null : Math.max(1, RETRY_MS - (Date.now() - e.failed));
}

/** A card shows this picture: keep it while the returned function isn't called. */
export function retainPreview(view: Element, session: string, id: string): () => void {
  const e = live(view, session, id);
  if (!e) return () => {};
  e.holders++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    e.holders--;
    trim();
  };
}

/** Kept picture data, in characters (for tests and diagnostics). */
export const keptBytes = () => kept;

/**
 * The picture as a decoded image source, or null when there is none to have
 * (an older server, a deleted chat, a fork pointing at its parent's picture:
 * never asked again) or the request or the decoding failed (asked again after
 * RETRY_MS).
 */
export function loadPreview(view: Element, session: string, id: string): Promise<string | null> {
  const had = live(view, session, id);
  if (had) {
    touch(had);
    return had.done;
  }
  const c = cacheOf(view, session);
  const entry: Entry = { cache: c, id, done: Promise.resolve(null), holders: 0 };
  entry.done = fetchPicture(session, id).then(
    (src) => src,
    (e: unknown) => {
      // "Not found" and a malformed request won't change; anything else may.
      const code = (e as { code?: unknown } | null)?.code;
      if (code !== "not_found" && code !== "bad_request") entry.failed = Date.now();
      return null;
    },
  ).then((src) => {
    // A reset or a switch of chat can happen while the picture is decoding.
    if (c.pictures.get(id) !== entry) return null;
    entry.src = src;
    kept += sizeOf(entry);
    trim();
    return src;
  });
  c.pictures.set(id, entry);
  order.add(entry);
  return entry.done;
}

async function fetchPicture(session: string, id: string): Promise<string | null> {
  const p = await call<SnapshotImage>({ method: "get_page_preview", params: { session_id: session, id } });
  if (!validData(p?.data) || !PICTURE.test(p.mime)) return null;
  const src = `data:${p.mime};base64,${p.data}`;
  // Decode before it is shown, away from the frames that draw the chat.
  // A picture that won't decode now (memory, a busy device) may later: a passing failure, not a missing picture.
  const img = new Image();
  img.decoding = "async";
  img.src = src;
  await img.decode();
  return src;
}
