// Note-list rows, menus and filter controls load only when the notes list or search needs them.
import { For, Show, createMemo, createSignal, untrack } from "solid-js";
import type { NoteInfo } from "../../proto/NoteInfo";
import type { Note } from "../../proto/Note";
import type { NoteTidyPlan } from "../../proto/NoteTidyPlan";
import { forgetNote, openNote, rememberNote } from "../../lib/notes";
import { api, call, state } from "../../lib/store";
import { RpcError } from "../../lib/transport";
import { confirmDialog, promptDialog, toastError } from "../../lib/ui";
import { plural } from "../../lib/util";
import { openSession } from "../../lib/workspace";
import { when } from "../../lib/when";
import { Icon } from "../icons";
import { Snippet } from "../Snippet";
import { longPress, openMenu, Modal, type MenuItem } from "../primitives";
import { newSince } from "../../lib/notesSeen";
import { spawnTile } from "../../lib/spawn";
import { noteList, noteAuthor } from "./NotesList";
import "../../styles/clutter.css";
import "../../styles/ux-know.css";

export async function archiveNote(id: string, archived: boolean) {
  try { rememberNote(await call<Note>({ method: "set_note_archived", params: { id, archived } })); }
  catch (e) { toastError(e, "Couldn't change the archive"); }
}

// ── actions ──────────────────────────────────────────────────────────────

export async function renameNote(id: string) {
  const cur = state.notes[id];
  const title = (await promptDialog({ title: "Rename note", label: "Title", value: cur?.title ?? "", confirmLabel: "Rename", required: true }))?.trim();
  if (!title || title === cur?.title) return;
  // The title travels with the content: save both on the latest version.
  for (let attempt = 0; ; attempt++) {
    try {
      const n = await api.getNote(id);
      rememberNote(await api.saveNote({ id, title, content: n.content, base_version: n.version }));
      return;
    } catch (e) {
      if (e instanceof RpcError && e.code === "conflict" && attempt < 2) continue;
      toastError(e, "Couldn't rename the note");
      return;
    }
  }
}

export async function deleteNote(id: string) {
  const title = state.notes[id]?.title || "this note";
  const ok = await confirmDialog({
    title: "Delete note?",
    body: `“${title}” will be deleted for good, on every device. Its tiles close.`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteNote(id);
    forgetNote(id);
  } catch (e) {
    toastError(e, "Couldn't delete the note");
  }
}

const noteMenu = (n: NoteInfo, onPick: () => void): MenuItem[] => [
  { label: "Open beside", icon: "splitRight", onSelect: () => (openNote(n.id, { newPane: true, zone: "right" }), onPick()) },
  ...(n.session_id && state.sessions[n.session_id]
    ? [{ label: "Open the chat that wrote it", icon: "chat" as const, onSelect: () => (openSession(n.session_id!, { newPane: true }), onPick()) }]
    : []),
  { separator: true },
  { label: n.archived ? "Restore to Notes" : "Archive note", icon: "note", onSelect: () => void archiveNote(n.id, !n.archived) },
  { label: "Rename…", icon: "pencil", onSelect: () => void renameNote(n.id) },
  { label: "Delete…", icon: "trash", danger: true, onSelect: () => void deleteNote(n.id) },
];

// ── rows ─────────────────────────────────────────────────────────────────

/** `text`: the line a search found it by. `by`: an agent's note says whose it is, no heading does. */
export function NoteRow(props: { note: NoteInfo; onPick: () => void; active?: boolean; query?: string; text?: string; by?: boolean }) {
  const n = () => props.note;
  const menuAt = (anchor: Parameters<typeof openMenu>[0]) => openMenu(anchor, noteMenu(n(), props.onPick), "bottom-end", { class: "ux-know-menu" });
  const lp = longPress((x, y) => menuAt({ x, y }));
  const open = () => {
    openNote(n().id, { newPane: true });
    props.onPick();
  };
  return (
    <li
      class="srow nrow"
      data-note={n().id}
      classList={{ active: !!props.active }}
      onContextMenu={(e) => {
        e.preventDefault();
        menuAt({ x: e.clientX, y: e.clientY });
      }}
      {...lp}
    >
      <button type="button" class="srow-main nrow-main" onClick={open} onAuxClick={(e) => e.button === 1 && open()} title={n().title}>
        <span class="nrow-line">
          <span class="srow-title nrow-title">
            <Snippet text={n().title || "Untitled note"} query={props.query} raw />
          </span>
          <Show when={n().keep_from_agents}>
            <span class="nrow-kept" title="Limited access" aria-label="Limited access">
              <Icon name="eyeOff" size={11} />
            </span>
          </Show>
          <span class="srow-meta nrow-time" title={new Date(n().updated_at).toLocaleString()}>
            {n().archived ? "Archived · " : ""}{when(n().updated_at)}
          </span>
        </span>
        <Show when={props.text ?? n().preview}>{(text) => (
          <span class={props.text ? "hit-snippet" : "nrow-preview"}>
            <Show when={props.by && !n().by_user && noteAuthor(n())}>
              {/* A chat is called like what it wrote more often than not: only a bot says who it was. */}
              {(by) => <span class="nrow-by" title={by().title}>{state.sessions[n().session_id!]?.info.bot_id ? by().label : "From a chat"} · </span>}
            </Show>
            <Snippet text={text()} query={props.query} />
          </span>
        )}</Show>
      </button>
      <Show when={n().archived}><button type="button" class="note-restore" onClick={() => void archiveNote(n().id, false)}>Restore</button></Show>
      <button type="button" class="icon-btn sm srow-more" aria-label={`Options for ${n().title || "note"}`} aria-haspopup="menu" onClick={(e) => menuAt(e.currentTarget)}>
        <Icon name="more" size={15} />
      </button>
    </li>
  );
}

// ── the tab ──────────────────────────────────────────────────────────────

export function NotesList(props: { onPick: () => void; focusedNote?: string | null }) {
  const [archive, setArchive] = createSignal(false);
  const [plan, setPlan] = createSignal<NoteTidyPlan | null>(null);
  const [busy, setBusy] = createSignal(false);
  const shown = createMemo(() => noteList().filter((n) => !!n.archived === archive()));
  // What agents made within a day stands among your own, newest first: the last three, so they never fill the list.
  const made = createMemo(() => archive() ? []
    : shown().filter((n) => !n.by_user && Date.now() - n.created_at < 86_400_000).sort((a, b) => b.created_at - a.created_at).slice(0, 3));
  const mine = () => [...made(), ...shown().filter((n) => n.by_user)].sort((a, b) => b.updated_at - a.updated_at);
  const agents = () => shown().filter((n) => !n.by_user && !made().includes(n));
  // By who made them, keyed by name, so a group stays open (or closed) as its notes change.
  const groups = createMemo(() => [...new Set(agents().map((n) => noteAuthor(n).label))]);
  const groupNotes = (label: string) => agents().filter((n) => noteAuthor(n).label === label);
  // What agents wrote since the list was last looked at (the tab's badge) is in view when it opens.
  const since = untrack(newSince);
  const fresh = new Set(since === null ? [] : untrack(noteList).filter((n) => !n.by_user && !n.archived && n.updated_at > since).map((n) => n.id));
  const preview = async () => {
    setBusy(true);
    try { setPlan(await call<NoteTidyPlan>({ method: "preview_note_tidy" })); }
    catch (e) { toastError(e, "Couldn't prepare a tidy up"); }
    finally { setBusy(false); }
  };
  const apply = async () => {
    setBusy(true);
    try { await call({ method: "apply_note_tidy", params: { plan: plan()! } }); setPlan(null); }
    catch (e) { toastError(e, "Notes changed. Review a fresh proposal before applying."); setPlan(null); }
    finally { setBusy(false); }
  };
  const rows = (notes: NoteInfo[]) => <ul class="srows"><For each={notes}>{(n) => <NoteRow note={n} by={made().includes(n)} onPick={props.onPick} active={props.focusedNote === n.id} />}</For></ul>;
  const tools = (): MenuItem[] => [
    { label: "Archive", icon: "archive", description: "Agent notes nobody opened for 60 days move here.", onSelect: () => setArchive(true) },
    { label: "Tidy up…", icon: "listChecks", disabled: busy(), onSelect: () => void preview() },
  ];
  return <div class="notes-list">
    <div class="sb-panel-head" classList={{ "with-action": !archive() }}>
      <Show when={archive()} fallback={<>
        <span class="sb-panel-count">{plural(shown().length, "note", "notes")}</span>
        <button type="button" class="btn btn-sm sb-panel-add" aria-label="New note" onClick={() => { props.onPick(); spawnTile("note"); }}><Icon name="plus" size={14} /> New note</button>
        <button type="button" class="icon-btn sm nl-more" aria-label="Archive and tidy up" aria-haspopup="menu" onClick={(e) => openMenu(e.currentTarget, tools(), "bottom-end", { class: "ux-know-menu" })}>
          <Icon name="more" size={15} />
        </button>
      </>}>
        <button type="button" class="nl-back" aria-label="Back to notes" onClick={() => setArchive(false)}><Icon name="chevronLeft" size={14} /> Archive</button>
      </Show>
    </div>
    {rows(mine())}
    <Show when={agents().length}>
      <details class="note-agent-group" open={archive() || agents().some((n) => fresh.has(n.id))}>
        <summary>Made by agents <span>{agents().length}</span></summary>
        <For each={groups()}>{(label) => <details open={groupNotes(label).some((n) => fresh.has(n.id))}><summary>{label} <span>{groupNotes(label).length}</span></summary>{rows(groupNotes(label))}</details>}</For>
      </details>
    </Show>
    <Show when={!shown().length}><p class="sb-empty">{archive() ? "Archive is empty." : "No notes."}</p></Show>
    <Show when={plan()}>{(p) => <Modal title="Tidy up notes" onClose={() => !busy() && setPlan(null)} size="md" class="note-tidy">
      <p>Only agent notes are included. Originals stay in Archive so links and bot knowledge keep working.</p>
      <Show when={!p().merges.length && !p().archive.length}><p>Nothing needs tidying.</p></Show>
      <For each={p().merges}>{(m) => <p>Merge “{m.from.title}” into “{m.into.title}” and archive the original.</p>}</For>
      <For each={p().archive}>{(n) => <p>Archive “{n.title}”, not opened for 30 days.</p>}</For>
      <div class="note-tidy-actions"><button type="button" class="btn" disabled={busy()} onClick={() => setPlan(null)}>Cancel</button>
        <button type="button" class="btn" disabled={busy() || (!p().merges.length && !p().archive.length)} onClick={() => void apply()}>Confirm tidy up</button></div>
    </Modal>}</Show>
  </div>;
}
