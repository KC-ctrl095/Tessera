// Notes: markdown documents kept by the server ("like artifacts"), written by
// the user or an agent, listed in the notes library (components/notes/NotesList)
// and shown in note tiles (components/notes/NoteTile). A note is
// rendered with the same sanitizer as chat markdown: never raw HTML. Its HTML
// code can be previewed, but only like an HTML whiteboard: on another origin,
// with no network, in a sandboxed frame (`previewSrc`).
//
// `openNote(id)` puts a note on screen (focus its tile, or open one).
import { produce } from "solid-js/store";
import type { Note } from "../proto/Note";
import type { NoteInfo } from "../proto/NoteInfo";
import { setState, state } from "./store";
import { toastError } from "./ui";
import { openBeside, place, paneShowingNote, focusPane, setWentTo, workspace, type OpenOpts } from "./workspace";

export const NOTE_MAX = 200 << 10;

/** What a note's info is from the full note. Its preview is the server's (`plain_preview`), which came with this version already;
 *  until then its text. (A first heading that says its title once more is no preview.) */
export const infoOf = (n: Note): NoteInfo => ({
  id: n.id,
  title: n.title,
  preview: state.notes[n.id]?.version === n.version ? state.notes[n.id].preview : n.content.replace(/^\s*#{1,6}[ \t]+(.*)/, (line, words: string) => (words.trim() === n.title ? "" : line)).replace(/\s+/g, " ").trim().slice(0, 140),
  version: n.version,
  created_at: n.created_at,
  updated_at: n.updated_at,
  ...(n.session_id ? { session_id: n.session_id } : {}),
  by_user: n.by_user,
  archived: n.archived,
  owner_opened_at: n.owner_opened_at,
  ...(n.all_bots !== undefined ? { all_bots: n.all_bots } : {}),
  ...(n.keep_from_agents !== undefined ? { keep_from_agents: n.keep_from_agents } : {}),
});

/** Keep the store's list in step with a note we just saved or fetched. */
export function rememberNote(n: Note) {
  setState("notes", n.id, infoOf(n));
}

/** Show a note: focus its tile, or open one, beside the focused tile where nothing else is said. */
export function openNote(noteId: string, opts: OpenOpts = {}): string | null {
  setWentTo({ id: "" });
  const existing = paneShowingNote(noteId);
  if (existing && !opts.pane && !opts.zone) {
    focusPane(existing);
    return existing;
  }
  const content = { type: "note" as const, noteId };
  return opts.pane || opts.zone || opts.newPane || opts.beside ? place(content, opts) : openBeside(content, workspace.focused());
}

/** A new, empty note, open in a tile (the tile's editor starts focused on the title). */
export async function newNote(opts: OpenOpts & { sessionId?: string | null } = {}): Promise<string | null> {
  try {
    const note = await (await import("./noteDrafts")).makeNote(opts.sessionId);
    rememberNote(note);
    return openNote(note.id, opts);
  } catch (e) {
    toastError(e, "Couldn't make a note");
    return null;
  }
}

/** Forget a note locally (it was deleted). */
export function forgetNote(id: string) {
  if (state.notes[id]) setState("notes", produce((d) => void delete d[id]));
}
