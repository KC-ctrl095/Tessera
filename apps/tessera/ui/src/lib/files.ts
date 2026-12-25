// Files from a chat the user can download: shared by an agent
// (`share_file`), downloaded in a web view, or their own uploads (to get
// them on another device).
//
// * The apps save natively (`file_download`) into Downloads. The file comes
//   over the app's own encrypted connection; progress arrives as
//   `tessera://download` events.
// * A browser fetches the pieces itself (lib/mediaStore.ts) and hands the
//   result to the browser's own download. Both: lib/saving.ts.
import { createStore } from "solid-js/store";
import type { Event } from "../proto/Event";
import type { SharedFile } from "../proto/SharedFile";
import { backend } from "./backend";
import { humanBytes } from "./images";
import { native } from "./native";
import { call } from "./store";
import { errorMessage, toast, toastError } from "./ui";
import { isTauri, isTauriMobile } from "./util";

export type { SharedFile };

export interface DownloadState {
  phase: "downloading" | "saved" | "error";
  received: number;
  size: number;
  /** Where it was saved (a path, or Android's `content://` address). */
  location?: string;
  /** "Downloads", or the folder it went to. */
  place?: string;
  name?: string;
  error?: string;
  /** No connection now: it goes on by itself. */
  waiting?: boolean;
  /** Since when it runs without a break, and from where (for how long it still takes). */
  since?: { at: number; have: number };
}

const [downloads, setDownloads] = createStore<Record<string, DownloadState>>({});
export { downloads, setDownloads };

// The saving itself loads with the first file saved.
const saving = () => import("./saving");

/** Save a shared file on this device (`ask`: where, in the system's dialog; Linux). Goes on by itself after a lost connection. */
export async function download(f: SharedFile, ask = false): Promise<void> {
  if (downloads[f.id]?.phase === "downloading") return;
  // From nothing: a merge would keep the last try's place and error.
  setDownloads(f.id, undefined!);
  setDownloads(f.id, { phase: "downloading", received: 0, size: f.size });
  try {
    await (await saving()).save(f, ask);
  } catch (e) {
    setDownloads(f.id, { phase: "error", error: errorMessage(e) });
  }
}

/** How a save stands that the app began for an earlier page, or an earlier run. */
export interface SaveNow { id: string; name: string; mime: string; size: number; received: number; waiting: boolean; saved?: Saved | null; error?: string | null }

let asked = false;
/** The first file shown asks the app: its saves outlive a page that was built anew, and a restart. */
export function rejoinSaves() {
  if (asked || !isTauri) return;
  asked = true;
  void native<SaveNow[]>("file_saves").then(async (list) => { if (list?.length) (await saving()).rejoin(list); }).catch(() => {});
}

/** Stop saving it; what is here already stays for the next try. */
export const stopDownload = (id: string) => void saving().then((m) => m.stop(id));

/** Open a file saved here (`reveal`: show it in its folder; computers only). */
export async function openSaved(f: SharedFile, reveal = false): Promise<void> {
  const location = downloads[f.id]?.location;
  if (!location) return;
  try {
    await native("file_open", { location, mime: f.mime, reveal });
  } catch (e) {
    toastError(e, `Could not open ${f.name}`);
  }
}

/**
 * Save text made here (a note as Markdown) on this device, like a download:
 * the apps save natively (a phone into Downloads), a browser through its
 * own download.
 */
export async function saveText(name: string, mime: string, text: string): Promise<boolean> {
  return saveBlob(name, mime, new Blob([text], { type: mime }));
}

/** Save bytes made here (a note with its pictures, a picture), like `saveText`: whether they were. */
export async function saveBlob(name: string, mime: string, blob: Blob): Promise<boolean> {
  if (!isTauri) {
    handOut(name, blob);
    toast({ level: "success", title: name, message: placed() });
    return true;
  }
  try {
    const r = await native<Saved>("file_save", { name, mime, data: await blobBase64(blob) });
    if (!r) throw new Error("This version of the app can't save files yet. Update it, or use Copy.");
    toast({
      level: "success",
      title: r.name,
      message: placed(r.place),
      action: { label: "Open", run: () => void native("file_open", { location: r.location, mime, reveal: false }).catch((e) => toastError(e, `Could not open ${r.name}`)) },
    });
    return true;
  } catch (e) {
    // The user closed the save dialog.
    if (!/^cancel/i.test(errorMessage(e))) toastError(e, `Could not save ${name}`);
    return false;
  }
}

/** A file's name for something that has a title: the title as it is written, without what no computer takes in a name. */
export const fileNameFor = (title: string, ext: string, none: string) =>
  `${title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || none}.${ext}`;

export interface Saved { name: string; location: string; place: string }
/** Said wherever something was saved: on its card, or in a toast. (A browser doesn't tell where: this is where they put it.) */
export const placed = (place?: string) => `Saved in ${isTauriMobile ? "Downloads" : place ?? "Downloads"}`;

/** The browser's own download. */
export function handOut(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** A blob's bytes as base64. */
export async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ── files of a chat, by session ─────────────────────────────────────────

const [bySession, setBySession] = createStore<Record<string, SharedFile[]>>({});
const loading = new Set<string>();

/** A chat's downloadable files (loaded on first use, kept up to date). */
export function sessionFiles(sessionId: string): SharedFile[] {
  if (!(sessionId in bySession) && !loading.has(sessionId)) {
    loading.add(sessionId);
    call<SharedFile[]>({ method: "list_shared_files", params: { session_id: sessionId } })
      .then((list) => setBySession(sessionId, list))
      .catch(() => setBySession(sessionId, []))
      .finally(() => loading.delete(sessionId));
  }
  return bySession[sessionId] ?? [];
}

/** Whether it is known yet which copies there are. */
export const filesKnown = (sessionId: string) => sessionId in bySession;

/** The downloadable copy of a file the user attached in this chat. */
export function uploadFile(sessionId: string | undefined, path: string | undefined): SharedFile | undefined {
  if (!sessionId || !path) return undefined;
  return sessionFiles(sessionId).find((f) => f.source === "upload" && f.path === path);
}

// ── web view downloads ──────────────────────────────────────────────────

const [webDownloads, setWebDownloads] = createStore<Record<string, SharedFile[]>>({});
export { webDownloads };

/** Hide a web view download from its tile (it stays in the chat's files). */
export function dismissWebDownload(boardId: string, id: string) {
  setWebDownloads(boardId, (l) => (l ?? []).filter((f) => f.id !== id));
}

function onEvent(e: Event) {
  if (e.type !== "file_shared") return;
  const f = e.file;
  if (f.session_id && f.session_id in bySession && !bySession[f.session_id].some((x) => x.id === f.id))
    setBySession(f.session_id, (l) => [f, ...l]);
  if (f.source === "web_view") {
    if (f.board_id) setWebDownloads(f.board_id, (l) => [f, ...(l ?? []).filter((x) => x.id !== f.id)].slice(0, 5));
    // The tile may be out of sight (or the agent's own browser fetched it).
    toast({
      level: "info",
      title: f.name,
      message: `Downloaded in the web view · ${fileMeta(f)}`,
      action: { label: "Save", run: () => void download(f) },
      key: `web-download:${f.board_id ?? f.session_id ?? f.id}`,
      timeout: 10_000,
    });
  }
}

let watching = false;
/** Follow new files as they are shared. */
export function watchFiles() {
  if (watching) return;
  watching = true;
  backend.onEvent(onEvent);
}

/** "2.1 MB · PDF" */
export function fileMeta(f: Pick<SharedFile, "size" | "name" | "mime">): string {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(f.name)?.[1]?.toUpperCase();
  return ext ? `${humanBytes(f.size)} · ${ext}` : humanBytes(f.size);
}
