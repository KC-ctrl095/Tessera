// Saving a file on this device (lib/files.ts starts it, with the first file saved).
// The card says how far it is and where it went; a toast only says it when the card
// is out of sight. What the page already has is handed over, never fetched again.
import { blobBase64, downloads, handOut, openSaved, placed, setDownloads, type Saved, type SaveNow, type SharedFile } from "./files";
import { humanBytes } from "./images";
import { take, wholeOf } from "./mediaStore";
import { native } from "./native";
import { state } from "./store";
import { errorMessage, toast, toastError } from "./ui";
import { isTauri } from "./util";

/** A browser keeps this much in memory for one download, at most. */
const BROWSER_MAX = 512 << 20;
/** What the page hands to the app in one go, at most (its `file_save` takes 32 MB). */
const HAND_OVER = 24 << 20;

/** Its card is on screen: that says it. */
const inView = (id: string) => [...document.querySelectorAll(`[data-file="${CSS.escape(id)}"]`)].some((e) => {
  const r = e.getBoundingClientRect();
  return r.width > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
});

function progress(id: string, p: { have: number; size: number; waiting: boolean }) {
  const d = downloads[id];
  if (d?.phase !== "downloading") return;
  // How long it still takes is measured from the last time it began to move.
  setDownloads(id, { received: p.have, size: p.size, waiting: p.waiting, since: p.waiting ? undefined : d.since ?? { at: Date.now(), have: p.have } });
}

let listening: Promise<unknown> | undefined;
const listen = () => (listening ??= import("@tauri-apps/api/event").then(({ listen }) => listen<{ id: string; received: number; size: number; waiting?: boolean }>("tessera://download", ({ payload: p }) =>
  progress(p.id, { have: p.received, size: p.size, waiting: !!p.waiting }))));

const stops = new Map<string, () => void>();
/** Stop saving it. */
export const stop = (id: string) => stops.get(id)?.();

export async function save(f: SharedFile, ask: boolean): Promise<void> {
  try {
    const r = isTauri ? await inApp(f, ask) : await inBrowser(f);
    setDownloads(f.id, { phase: "saved", received: f.size, waiting: false, name: r?.name ?? f.name, location: r?.location, place: r?.place });
    if (r && !inView(f.id)) toast({ level: "success", title: r.name, message: placed(r.place), action: { label: "Open", run: () => void openSaved(f) } });
  } catch (e) {
    const msg = errorMessage(e);
    // Stopped, or the save dialog closed: as if nothing was asked.
    if (/^cancel/i.test(msg)) return void setDownloads(f.id, undefined!);
    setDownloads(f.id, { phase: "error", error: msg });
    if (!inView(f.id)) toastError(e, `Could not save ${f.name}`);
  } finally {
    stops.delete(f.id);
  }
}

/** Saves this page didn't begin: shown like its own. */
export function rejoin(list: SaveNow[]) {
  for (const s of list) {
    if (downloads[s.id]) continue;
    const { received, size, waiting } = s;
    if (s.saved) setDownloads(s.id, { phase: "saved", received: size, size, ...s.saved });
    else if (s.error) setDownloads(s.id, { phase: "error", received, size, error: s.error });
    else {
      setDownloads(s.id, { phase: "downloading", received, size, waiting });
      void save({ id: s.id, name: s.name, mime: s.mime, size, created_at: 0, source: "agent", path: "" }, false);
    }
  }
}

async function inApp(f: SharedFile, ask: boolean): Promise<Saved> {
  const here = wholeOf(f.id);
  let r: Saved | null;
  if (here && here.size <= HAND_OVER) r = await native<Saved>("file_save", { name: f.name, mime: f.mime, data: await blobBase64(here), ask });
  else {
    await listen();
    stops.set(f.id, () => void native("file_download_stop", { id: f.id }));
    r = await native<Saved>("file_download", { id: f.id, name: f.name, mime: f.mime, size: f.size, ask, private: !!(f.session_id && state.sessions[f.session_id]?.info.private) });
  }
  if (!r) throw new Error("This version of the app can't save files yet. Update it, or use the browser.");
  return r;
}

async function inBrowser(f: SharedFile): Promise<undefined> {
  const t = take(f, { rank: 2, max: BROWSER_MAX, progress: (p) => progress(f.id, p) });
  stops.set(f.id, t.stop);
  const blob = await t.blob;
  if (!blob) throw new Error(`Too big for a browser: over ${humanBytes(BROWSER_MAX)}. The Tessera app can save it.`);
  handOut(f.name, new Blob([blob], { type: f.mime || "application/octet-stream" }));
}
