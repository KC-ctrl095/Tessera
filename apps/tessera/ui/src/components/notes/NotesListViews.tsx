// Note-list rows, menus and filter controls load only when the notes list or search needs them.
import { For, Show, createMemo, createSignal, untrack } from "solid-js";
import type { NoteInfo } from "../../proto/NoteInfo";
import type { Note } from "../../proto/Note";
import type { NoteTidyPlan } from "../../proto/NoteTidyPlan";
import { forgetNote, openNote, rememberNote } from "../../lib/notes";
import { api, botById, call, state } from "../../lib/store";
import { RpcError } from "../../lib/transport";
import { confirmDialog, promptDialog, toastError } from "../../lib/ui";
import { relTime } from "../../lib/util";
import { openSession, type OpenOpts } from "../../lib/workspace";
import { BotAvatar } from "../bots";
import { Icon } from "../icons";
import { Snippet } from "../Snippet";
import { longPress, openMenu, Modal, type MenuItem } from "../primitives";
import { newSince, noteList, noteAuthor, noteMatches } from "./NotesList";
import "../../styles/clutter.css";

export async function archiveNote(id: string, archived: boolean) {
  try { rememberNote(await call<Note>({ method: "set_note_archived", params: { id, archived } })); }
  catch (e) { toastError(e, "Couldn't change the archive"); }
}

// ── actions ──────────────────────────────────────────────────────────────

export async function renameNote(id: string) {
  const cur = state.notes[id];
  const title = (await promptDialog({ title: "Rename note", label: "Title", value: cur?.title ?? "", confirmLabel: "Rename" }))?.trim();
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
  { label: n.archived ? "Restore" : "Archive", icon: "note", onSelect: () => void archiveNote(n.id, !n.archived) },
  { label: "Rename…", icon: "pencil", onSelect: () => void renameNote(n.id) },
  { label: "Delete…", icon: "trash", danger: true, onSelect: () => void deleteNote(n.id) },
];

// ── rows ─────────────────────────────────────────────────────────────────

/** Ctrl/Cmd-click or middle-click opens in a new tile. */
const placement = (e?: MouseEvent): OpenOpts => ({ newPane: !!e && (e.ctrlKey || e.metaKey || e.button === 1) });

export function NoteRow(props: { note: NoteInfo; onPick: () => void; active?: boolean; query?: string }) {
  const n = () => props.note;
  const by = () => noteAuthor(n());
  const lp = longPress((x, y) => openMenu({ x, y }, noteMenu(n(), props.onPick)));
  const open = (e?: MouseEvent) => {
    openNote(n().id, placement(e));
    props.onPick();
  };
  return (
    <li
      class="srow nrow"
      data-note={n().id}
      classList={{ active: !!props.active }}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu({ x: e.clientX, y: e.clientY }, noteMenu(n(), props.onPick));
      }}
      {...lp}
    >
      <button type="button" class="srow-main nrow-main" onClick={(e) => open(e)} onAuxClick={(e) => e.button === 1 && open(e)} title={n().title}>
        <span class="nrow-line">
          <span class="srow-title nrow-title">
            <Snippet text={n().title || "Untitled note"} query={props.query} raw />
          </span>
          <span class="srow-meta nrow-time" title={new Date(n().updated_at).toLocaleString()}>
            {relTime(n().updated_at)}
          </span>
        </span>
        <Show when={n().preview}>
          <span class="nrow-preview">
            <Snippet text={n().preview} query={props.query} />
          </span>
        </Show>
        <span class="nrow-by" classList={{ you: n().by_user }} title={by().title}>
          <Show when={botById(by().botId)} fallback={<Icon name={n().by_user ? "user" : "chat"} size={11} />}>
            <BotAvatar bot={botById(by().botId)} size={13} />
          </Show>
          <span class="nrow-by-label">{by().label}</span>
          <Show when={n().archived}><span class="nrow-kept">Archived</span></Show>
          <Show when={n().keep_from_agents}>
            <span class="nrow-kept" title="Kept from agents" aria-label="Kept from agents">
              <Icon name="eyeOff" size={11} />
            </span>
          </Show>
        </span>
      </button>
      <Show when={n().archived}><button type="button" class="note-restore" onClick={() => void archiveNote(n().id, false)}>Restore</button></Show>
      <button type="button" class="icon-btn sm srow-more" aria-label={`Options for ${n().title || "note"}`} aria-haspopup="menu" onClick={(e) => openMenu(e.currentTarget, noteMenu(n(), props.onPick), "bottom-end")}>
        <Icon name="more" size={15} />
      </button>
    </li>
  );
}

// ── the tab ──────────────────────────────────────────────────────────────

export function NotesList(props: { onPick: () => void; focusedNote?: string | null }) {
  const [query, setQuery] = createSignal("");
  const [archive, setArchive] = createSignal(false);
  const [plan, setPlan] = createSignal<NoteTidyPlan | null>(null);
  const [busy, setBusy] = createSignal(false);
  const shown = createMemo(() => noteList().filter((n) => query().trim()
    ? noteMatches(n, query().trim().toLowerCase()) : !!n.archived === archive()));
  const mine = () => shown().filter((n) => n.by_user);
  const agents = () => shown().filter((n) => !n.by_user);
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
  const rows = (notes: NoteInfo[]) => <ul class="srows"><For each={notes}>{(n) => <NoteRow note={n} onPick={props.onPick} active={props.focusedNote === n.id} query={query()} />}</For></ul>;
  return <div class="notes-list">
    <div class="note-library-tools">
      <input class="input" aria-label="Search notes including Archive" placeholder="Find a note…" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
      <button type="button" aria-pressed={archive()} onClick={() => setArchive(!archive())}>{archive() ? "Notes" : "Archive"}</button>
      <button type="button" disabled={busy()} onClick={() => void preview()}>Tidy up</button>
    </div>
    <Show when={query().trim()}><p class="note-library-help">Search includes Archive.</p></Show>
    {rows(mine())}
    <Show when={agents().length}>
      <details class="note-agent-group" open={!!query().trim() || archive() || fresh.size > 0}>
        <summary>Made by agents <span>{agents().length}</span></summary>
        <For each={groups()}>{(label) => <details open={!!query().trim() || groupNotes(label).some((n) => fresh.has(n.id))}><summary>{label} <span>{groupNotes(label).length}</span></summary>{rows(groupNotes(label))}</details>}</For>
      </details>
    </Show>
    <Show when={!shown().length}><p class="sb-empty">{query() ? "No matching notes." : archive() ? "Archive is empty." : "Your notes go here. Agent notes stay grouped below."}</p></Show>
    <p class="note-library-help">Unused agent notes move to Archive after 60 days. Nothing is deleted.</p>
    <Show when={plan()}>{(p) => <Modal title="Tidy up notes" onClose={() => !busy() && setPlan(null)} size="md" class="note-tidy">
      <p>Only agent notes are included. Originals stay in Archive so links and bot knowledge keep working.</p>
      <Show when={!p().merges.length && !p().archive.length}><p>Nothing needs tidying.</p></Show>
      <For each={p().merges}>{(m) => <p>Merge “{m.from.title}” into “{m.into.title}” and archive the original.</p>}</For>
      <For each={p().archive}>{(n) => <p>Archive “{n.title}”, not opened for 30 days.</p>}</For>
      <div class="note-library-tools"><button type="button" class="btn" disabled={busy()} onClick={() => setPlan(null)}>Cancel</button>
        <button type="button" class="btn" disabled={busy() || (!p().merges.length && !p().archive.length)} onClick={() => void apply()}>Confirm tidy up</button></div>
    </Modal>}</Show>
  </div>;
}
