// What was typed into a note stays here until the server has it: when its tile is closed, when a save fails or two
// devices changed the same lines, and when the app is closed or killed. It is kept on this device like a message that
// waits (./outbox.ts), goes out by itself, and is gone here once the server has it, the note was deleted or this device
// signed out. A note begun without a connection is one like that too: `new:…` until the server makes it.
import { batch, createSignal } from "solid-js";
import { produce } from "solid-js/store";
import type { Note } from "../proto/Note";
import { keptHere } from "./keptHere";
import { infoOf, NOTE_MAX, openNote } from "./notes";
import { reconcile } from "./noteSync";
import { api, onBootstrapped, onNoteEvent, privateIds, serverGeneration, setState, state } from "./store";
import { merge3 } from "./textDiff";
import { toast } from "./ui";
import { lsSet, uid } from "./util";
import { quietly, setPaneContent, workspace, workspaceServer } from "./workspace";

export interface NoteDraft { base: Note; title: string; content: string }
/** As it lies on the device. Each window of a browser keeps its own, so none writes over another's. */
interface Kept extends NoteDraft { key: string; server: string; window: string; at: number }

const drafts = new Map<string, NoteDraft>();
const key = (server: string, id: string) => JSON.stringify([server, id]);
export const noteDraft = (server: string, id: string) => drafts.get(key(server, id));
/** A note the server has yet to make. */
export const isNewNote = (id: string) => id.startsWith("new:");

// ── kept on this device ──────────────────────────────────────────────────

const stored = keptHere("tessera-notes", "drafts", "key");
const own = uid("w");
/** False: this browser keeps nothing (full, or forbidden), so it lasts as long as the app is open. */
const [safe, setSafe] = createSignal(true);
/** How long what was typed here will last. */
export const keptAs = (n: Note) => safe() && !privateIds.has(n.session_id ?? "") ? "Only on this device" : "Only while the app is open";

const changed = new Set<string>();
/** Signed out of these: their tiles close, and leave nothing behind. */
const left = new Set<string>();
/** Far more than a note may hold: not worth the writing. */
const MOST = 5 * NOTE_MAX;
let timer: ReturnType<typeof setTimeout> | undefined;
async function write() {
  clearTimeout(timer);
  timer = undefined;
  const list = [...changed];
  changed.clear();
  try {
    let left = 0;
    for (const k of list) {
      const d = drafts.get(k), [server] = JSON.parse(k);
      left = await stored("readwrite", (s) => {
        // (A private chat's note stays in memory, like the chat.)
        if (d && d.content.length <= MOST && !privateIds.has(d.base.session_id ?? "")) s.put({ ...d, key: k + own, server, window: own, at: Date.now() } satisfies Kept);
        else s.delete(k + own);
        return s.count();
      });
    }
    if (list.length) lsSet("tessera.unsentNotes", left || undefined);
    setSafe(true);
  } catch (e) {
    console.warn("could not keep an unsaved note", e);
    setSafe(false);
  }
}
/** Not with every letter, and at once when the app is put away. */
const keep = (k: string) => {
  changed.add(k);
  timer ??= setTimeout(write, 250);
};
const now = () => void (timer && write());
addEventListener("pagehide", now);
document.addEventListener("visibilitychange", now);

export function keepNoteDraft(server: string, draft: NoteDraft) {
  if (left.has(server)) return;
  const k = key(server, draft.base.id), had = drafts.get(k);
  if (draft.base.version && draft.title === draft.base.title && draft.content === draft.base.content) {
    if (!drafts.delete(k)) return;
  } else if (had && had.base.version === draft.base.version && had.title === draft.title && had.content === draft.content) return;
  else drafts.set(k, draft);
  keep(k);
}
export const discardNoteDraft = (server: string, id: string) => {
  if (drafts.delete(key(server, id))) keep(key(server, id));
};
/** An answer cannot discard edits typed since that save was sent. `as`: what the note was called here before the server made it. */
export function noteDraftSaved(server: string, saved: Note, sent: { title: string; content: string }, as = saved.id) {
  const draft = noteDraft(server, as);
  if (as !== saved.id) discardNoteDraft(server, as);
  if (!draft || saved.version < draft.base.version) return;
  if (draft.title === sent.title && draft.content === sent.content) discardNoteDraft(server, saved.id);
  else keepNoteDraft(server, { ...draft, base: saved });
}

// ── back after the app was closed ────────────────────────────────────────

/** The other open windows of this browser say who they are: what is theirs, they send themselves. */
const windows = typeof BroadcastChannel === "function" ? new BroadcastChannel("tessera-notes") : null;
const alive = new Set<string>();
if (windows) windows.onmessage = ({ data }) => { if (data) alive.add(data); else windows.postMessage(own); };

/** Two windows had written into the same note, and both were closed: the older words. */
const older: Kept[] = [];
const restored = new Map<string, Promise<void>>();
/** What was kept for this server is here again. */
export const restoreNotes = (server = workspaceServer() ?? "") => {
  left.delete(server);
  let done = restored.get(server);
  if (!done) restored.set(server, done = take(server));
  return done;
};
async function take(server: string) {
  const all = () => stored<Kept[]>("readonly", (s) => s.getAll()).then((l) => l.filter((d) => d.server === server && d.window !== own), () => []);
  if (!(await all()).length) return;
  alive.clear();
  windows?.postMessage(null);
  if (windows) await new Promise((r) => setTimeout(r, 120));
  for (const { key: was, window, at, ...d } of (await all()).sort((a, b) => b.at - a.at)) {
    if (alive.has(window)) continue;
    const k = key(server, d.base.id);
    if (drafts.has(k)) older.push({ key: was, window, at, ...d });
    else {
      drafts.set(k, { base: d.base, title: d.title, content: d.content });
      changed.add(k);
      await write();
      await stored("readwrite", (s) => s.delete(was)).catch(() => {});
    }
  }
  void send();
}

/** Signed out of a server: what waits for it goes. Paired with it anew (`to`): it waits under its new name. */
export async function moveNotes(from: string, to?: string) {
  await restoreNotes(from);
  left.add(from);
  for (const [k, d] of [...drafts]) {
    if (JSON.parse(k)[0] !== from) continue;
    drafts.delete(k);
    if (to) drafts.set(key(to, d.base.id), d), changed.add(key(to, d.base.id));
    changed.add(k);
  }
  await write();
  const rest = await stored<Kept[]>("readonly", (s) => s.getAll()).catch(() => []);
  for (const d of rest) if (d.server === from) await stored("readwrite", (s) => s.delete(d.key)).catch(() => {});
  restored.delete(from);
  if (to) void send();
}

// ── on its way ───────────────────────────────────────────────────────────

/** Notes open in a tile see to themselves. */
const open = new Map<string, number>();
export function noteOpen(id: string) {
  open.set(id, (open.get(id) ?? 0) + 1);
  return () => {
    const n = open.get(id)! - 1;
    n ? open.set(id, n) : open.delete(id);
  };
}

/** The server made the note that was begun here: from now on it is that one, wherever it is shown. */
export function noteMade(id: string, made: Note) {
  quietly(() => batch(() => {
    setState("notes", produce((d) => void delete d[id]));
    setState("notes", made.id, infoOf(made));
    for (const p of Object.values(workspace.panes)) if (p.content.type === "note" && p.content.noteId === id) setPaneContent(p.id, { type: "note", noteId: made.id });
  }));
}

/** No answer is not a no. */
export const unanswered = (e: unknown) => {
  const { code, reason } = (e ?? {}) as { code?: string; reason?: string };
  return code === "not_sent" || code === "transport" || code === "busy" || reason === "connection";
};
/** The person was told of these. */
const told = new Set<string>();
let sending = false;
/** What no tile sees to goes out here. Where somebody else changed the same words, it waits for the person. */
async function send() {
  if (sending || state.conn.state !== "connected") return;
  sending = true;
  const server = workspaceServer() ?? "", generation = serverGeneration();
  const here = () => generation === serverGeneration();
  try {
    for (let d; here() && (d = older.find((o) => o.server === server)); ) {
      if (!(await give(server, d, true))) return;
      const { key: was } = d;
      older.splice(older.indexOf(d), 1);
      await stored("readwrite", (s) => s.delete(was)).catch(() => {});
    }
    for (const [k, d] of [...drafts]) if (JSON.parse(k)[0] === server && here() && !open.has(d.base.id)) {
      if (!(await give(server, d))) return;
    }
  } finally {
    sending = false;
  }
}
/** One of them. False: there is no answer now. `both`: nobody can be asked any more, so both stay in the note. */
async function give(server: string, d: NoteDraft, both = false): Promise<boolean> {
  const { base } = d;
  let { title, content } = d;
  const fresh = !base.version;
  try {
    for (let tries = 0; tries < 3; tries++) {
      let version: number | undefined;
      if (!fresh) {
        const n = await api.getNote(base.id);
        const r = reconcile(base, { title, content }, n, []);
        if (r.kind === "conflict") {
          if (!both) {
            if (!told.has(base.id)) toast({ level: "info", message: `“${n.title}” was also changed elsewhere`, action: { label: "Open", run: () => void openNote(n.id) } });
            told.add(base.id);
            return true;
          }
          const m = merge3(base.content, content, n.content, true);
          if (m.ok) content = m.text;
          title = n.title;
        } else if (r.kind === "merge") ({ title, content } = r);
        version = n.version;
      }
      try {
        const saved = await api.saveNote({ id: fresh ? null : base.id, title, content, base_version: version ?? null, ...(fresh ? { client_id: base.id, session_id: base.session_id ?? null } : {}) });
        if (!both) noteDraftSaved(server, saved, { title: d.title, content: d.content }, base.id);
        if (fresh) noteMade(base.id, saved);
        return true;
      } catch (e) {
        if ((e as { code?: string }).code !== "conflict") throw e;
      }
    }
    return true;
  } catch (e) {
    if (unanswered(e)) return false;
    // Deleted meanwhile, for good and on every device: so is this.
    if ((e as { code?: string }).code === "not_found" && !fresh) discardNoteDraft(server, base.id);
    else console.warn("could not save a note", e);
    return true;
  }
}

/** A new, empty note. Without a connection it begins on this device, and the server makes it when there is one. */
export async function makeNote(session_id: string | null = null): Promise<Note> {
  const id = `new:${uid()}`, title = "Untitled note";
  if (state.conn.state === "connected") {
    try {
      return await api.saveNote({ id: null, client_id: id, title, content: "", base_version: null, session_id });
    } catch (e) {
      if ((e as { code?: string }).code !== "transport" && state.conn.state === "connected") throw e;
    }
  }
  const at = Date.now();
  const note: Note = { id, title, content: "", version: 0, created_at: at, updated_at: at, by_user: true, agent_edit: false, ...(session_id ? { session_id } : {}) };
  keepNoteDraft(workspaceServer() ?? "", { base: note, title, content: "" });
  return note;
}

/** What waits here for this server. */
export const notesFor = async (server: string) => (await restoreNotes(server), [...drafts].filter(([k]) => JSON.parse(k)[0] === server).map(([, d]) => d));

onBootstrapped(() => void send());
onNoteEvent((e) => { if (e.type === "note_removed") discardNoteDraft(workspaceServer() ?? "", e.id); });
