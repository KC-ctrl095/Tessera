// The notes library in the sidebar's Notes tab: every saved note, newest
// first, with who made it (you, or the chat whose agent wrote it). A click
// opens the note in a tile (lib/notes.ts, NoteTile). The list itself lives in
// the store (`state.notes`), kept live by `note_updated` / `note_removed`.
import { Show, createEffect, createMemo, createRoot, type JSX } from "solid-js";
import type { NoteInfo } from "../../proto/NoteInfo";
import { chatInfo, state } from "../../lib/store";
import { sessionLabel } from "../bots";
import { onDemand } from "../../lib/onDemand";
import { PartError } from "../PartError";

/** Every note, newest first. */
export const noteList = createRoot(() => createMemo(() => Object.values(state.notes).sort((a, b) => Number(b.by_user) - Number(a.by_user) || b.updated_at - a.updated_at)));

/** Which agent made a note: its chat's title, or "An agent". */
export function noteAuthor(n: NoteInfo): { label: string; title: string } {
  const chat = chatInfo(n.session_id);
  if (!chat) return { label: "An agent", title: n.session_id ? "Written by an agent in a chat that's no longer here" : "Written by an agent" };
  const label = sessionLabel(chat);
  return { label, title: `Written in “${label}”` };
}

// Rows, menus and filters come once there is a note.
const views = onDemand(() => import("./NotesListViews"), "NotesListViews");

export function NoteRow(props: { note: NoteInfo; onPick: () => void; active?: boolean; query?: string; text?: string; by?: boolean }) {
  void views.load();
  return <Show when={views.get()} fallback={<>
    <li class="srow nrow nrow-loading" aria-busy={!views.error()}>
      <div class="srow-main nrow-main">
        <span class="nrow-line"><span class="srow-title nrow-title">{props.note.title || "Untitled note"}</span></span>
        <Show when={props.note.preview}><span class="nrow-preview" aria-hidden="true">{props.note.preview}</span></Show>
      </div>
      <span class="icon-btn sm srow-more" aria-hidden="true" />
    </li>
    <Show when={views.error()}><li class="note-list-error"><PartError error={views.error()} retry={views.retry} /></li></Show>
  </>}>{(m) => { const Row = m().NoteRow; return <Row {...props} />; }}</Show>;
}

/** `none`: what stands there before the first note (Sidebar.tsx). */
export function NotesList(props: { onPick: () => void; focusedNote?: string | null; none: JSX.Element }) {
  createEffect(() => { if (noteList().length && !views.get() && !views.error()) void views.load(); });
  return <Show when={noteList().length} fallback={<div class="notes-list">
    <Show when={state.notesLoaded} fallback={<div class="sb-note-empty"><p>This server doesn't keep notes yet. Update Tessera on it to use notes.</p></div>}>
      {props.none}
    </Show>
  </div>}><Show when={views.get()} fallback={<Show when={views.error()} fallback={<p class="muted" role="status">Loading notes…</p>}>
    <PartError error={views.error()} retry={views.retry} />
  </Show>}>{(m) => { const List = m().NotesList; return <List {...props} />; }}</Show></Show>;
}
