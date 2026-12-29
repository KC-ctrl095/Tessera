// What a note on screen needs: its links, who wrote a version, the marks this device keeps,
// previews of its HTML and its file name. Loads with the note tiles, not on the first screen.
import { createSignal } from "solid-js";
import type { NoteInfo } from "../proto/NoteInfo";
import { backend, webAccess } from "./backend";
import { pinFrames, previewFrameUrl } from "./boardFrames";
import { fileNameFor } from "./files";
import { openNote, rememberNote } from "./notes";
import { resolvedTheme } from "./prefs";
import { api, botById, call, state } from "./store";
import { toastError } from "./ui";
import { isTauri, lsGet, lsSet } from "./util";
import { webPageSrc } from "./webVisual";
import type { OpenOpts } from "./workspace";

// ── links between notes ──────────────────────────────────────────────────

/** The note a wikilink means: `[[Title]]` (any case) or `[[note id]]`; the newest when titles repeat. */
export function findNote(target: string): NoteInfo | null {
  const t = target.trim();
  if (!t) return null;
  if (state.notes[t]) return state.notes[t];
  const low = t.toLowerCase();
  let best: NoteInfo | null = null;
  for (const n of Object.values(state.notes)) if (n.title.trim().toLowerCase() === low && (!best || n.updated_at > best.updated_at)) best = n;
  return best;
}

/** The notes that link to this one (older servers: none). */
export async function backlinks(id: string): Promise<NoteInfo[]> {
  try {
    return await call<NoteInfo[]>({ method: "note_backlinks", params: { id } });
  } catch {
    return [];
  }
}

/** Open the note a wikilink means, or make it (Obsidian's way: a link to a note that isn't there yet makes it). */
export async function openLinkedNote(target: string, opts: OpenOpts = {}): Promise<void> {
  const hit = findNote(target);
  if (hit) {
    openNote(hit.id, opts);
    return;
  }
  try {
    const n = await api.saveNote({ id: null, title: target.trim().slice(0, 120) || "Untitled note", content: "", base_version: null });
    rememberNote(n);
    openNote(n.id, opts);
  } catch (e) {
    toastError(e, "Couldn't make the note");
  }
}

// ── who changed it ───────────────────────────────────────────────────────

/** "Nova", "the agent": whose agent wrote a version (the chat's bot, if any). */
export function agentName(sessionId: string | null | undefined): string {
  const info = sessionId ? state.sessions[sessionId]?.info : undefined;
  return botById(info?.bot_id)?.name ?? "the agent";
}

// ── per device: read-only notes, agent changes already looked at ─────────

const RO_KEY = "tessera.notes.readOnly";
const [readOnlyIds, setReadOnlyIds] = createSignal<string[]>(lsGet<string[]>(RO_KEY, []));
/** Shown read-only on this device (the ⋯ menu). */
export const isReadOnly = (id: string) => readOnlyIds().includes(id);
export function setReadOnly(id: string, on: boolean) {
  const next = readOnlyIds().filter((x) => x !== id);
  if (on) next.push(id);
  setReadOnlyIds(next.slice(-500));
  lsSet(RO_KEY, readOnlyIds());
}

const SEEN_KEY = "tessera.notes.reviewed";
/** The newest version of each note whose agent changes were looked at (or waved off) here. */
export function reviewedUpTo(id: string): number {
  return lsGet<Record<string, number>>(SEEN_KEY, {})[id] ?? 0;
}
export function markReviewed(id: string, version: number) {
  const all = lsGet<Record<string, number>>(SEEN_KEY, {});
  if ((all[id] ?? 0) >= version) return;
  all[id] = version;
  const keys = Object.keys(all);
  // Keep the newest few hundred.
  for (const k of keys.slice(0, Math.max(0, keys.length - 400))) delete all[k];
  lsSet(SEEN_KEY, all);
}

// ── previews of HTML ─────────────────────────────────────────────────────

/**
 * Where to frame a preview of `html`: the app's board origin (Tauri), or
 * the server's preview page (browser UI). Never srcdoc or a blob: those
 * would run with the app's origin or policy.
 */
export async function previewSrc(html: string): Promise<string> {
  const theme = resolvedTheme();
  if (isTauri) {
    const url = await previewFrameUrl(html);
    if (!url) throw new Error("This version of the app can't preview HTML yet. Update Tessera to see it.");
    return theme === "light" ? `${url}?theme=light` : url;
  }
  if (webAccess) return webPageSrc(html, { theme });
  const { path } = await api.previewPage(html);
  const u = new URL(path, backend.sameOrigin ? location.origin : state.conn.endpoint ?? location.origin);
  u.searchParams.set("theme", theme);
  pinFrames(u.toString());
  return u.toString();
}

// ── export ───────────────────────────────────────────────────────────────

/** A file name for a note. */
export const noteFileName = (title: string, ext: string) => fileNameFor(title, ext, "note");
