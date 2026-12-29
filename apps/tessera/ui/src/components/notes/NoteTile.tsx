// A note tile: a markdown document from the notes library, open to write in
// (NoteEditor: a live page, Obsidian-style; read-only from the ⋯ menu). Its
// title is the first thing on that page and written in place; the header says
// it, small, once the page has scrolled past it. It saves on its own a moment
// after you stop typing.
//
// Changes made elsewhere (another device, an agent's `note` tool) follow it
// in (lib/noteSync.ts): quietly when nothing is typed here or they touch
// other lines, with a question only when both changed the same lines. Its own
// saves coming back are never mistaken for someone else's. An agent's changes
// can be looked at and undone; earlier versions are kept (Version history).
import { For, Match, Show, Suspense, Switch, createEffect, createMemo, createSignal, lazy, on, onCleanup, onMount, untrack } from "solid-js";
import type { Note } from "../../proto/Note";
import type { NoteInfo } from "../../proto/NoteInfo";
import type { NoteVersion } from "../../proto/NoteVersion";
import { forgetNote, infoOf, NOTE_MAX } from "../../lib/notes";
import { agentName, backlinks, isReadOnly, markReviewed, noteFileName, reviewedUpTo, setReadOnly } from "../../lib/noteView";
import { assetBytes, assetRefs } from "../../lib/noteAssets";
import { noteDraft, keepNoteDraft, noteDraftSaved, discardNoteDraft, isNewNote, keptAs, noteMade, noteOpen, restoreNotes } from "../../lib/noteDrafts";
import { connectionGeneration } from "../../lib/connectionGeneration";
import { noteKey, reconcile, serverTitle } from "../../lib/noteSync";
import { keepReading } from "../../lib/readAt";
import { merge3 } from "../../lib/textDiff";
import { activeServer } from "../../lib/app";
import { api, onBootstrapped, onNoteEvent, serverGeneration, setState, state } from "../../lib/store";
import { confirmDialog, offlineLate, setDrawerOpen, toast, toastError } from "../../lib/ui";
import { copyText, debounce, touchUi } from "../../lib/util";
import { onPaneAction } from "../../lib/bus";
import { saveBlob, saveText } from "../../lib/files";
import { zip } from "../../lib/zip";
import { unanswered } from "../../lib/transport";
import { mention } from "../../lib/mention";
import { closePane, dropFocus, focusComposer, openSession, paneShowing, registerComposer, workspace, workspaceServer } from "../../lib/workspace";
import { when, whenIn } from "../../lib/when";
import { Icon, Tessellate } from "../icons";
import { usePane } from "../PaneContext";
import { FullScreenButton } from "../FullScreenButton";
import { TileMenu, TileName, fullScreenRow } from "../TileName";
import { openMenu, type MenuItem } from "../primitives";
import { ChoiceList, Row, SwitchRow } from "../settings/kit";
import { ALT, MOD } from "../TopBar";
import { NoteDiff } from "./NoteDiff";
import type { NoteEditorHandle } from "./NoteEditor";
import "../../styles/notes.css";
import "../../styles/ux-know.css";
import { NewTileButton, newInHeader } from "../NewMenu";

/** The editor and everything it needs, loaded with the first note opened. */
const NoteEditor = lazy(() => import("./NoteEditor"));

type SaveState = "saved" | "dirty" | "saving" | "conflict" | "error";

/** An agent's changes, to look at or undo: the text before and after them. */
type Review = { before: string; beforeTitle: string; after: string; afterTitle: string; who: string; version: number };

type View = { kind: "doc" } | { kind: "review" } | { kind: "compare" } | { kind: "history" } | { kind: "version"; v: NoteVersion } | { kind: "outline" } | { kind: "access" };
const ACCESS = "Who can read this note?";
/** What the server calls a note without a title: here it is an empty line that says so. */
const UNTITLED = "Untitled note";
const written = (title: string) => (title === UNTITLED ? "" : title);

export function NoteTile(props: { paneId: string }) {
  const pane = usePane();
  const noteId = () => {
    const c = workspace.panes[props.paneId]?.content;
    return c?.type === "note" ? c.noteId : "";
  };
  /** The version the text here was last in step with (its base). */
  const [note, setNote] = createSignal<Note | null>(null);
  const [missing, setMissing] = createSignal(false);
  const [loadFailed, setLoadFailed] = createSignal(false);
  let draftServer = workspaceServer() ?? "";
  let disposed = false;
  let openGeneration = 0;
  const [title, setTitle] = createSignal("");
  const [text, setText] = createSignal("");
  const [save, setSave] = createSignal<SaveState>("saved");
  /** A newer version that changed the same lines as what's typed here. */
  const [theirs, setTheirs] = createSignal<Note | null>(null);
  const [review, setReview] = createSignal<Review | null>(null);
  const [view, setView] = createSignal<View>({ kind: "doc" });
  /** Said for a moment where the save status is ("Combined with…"). */
  const [notice, setNotice] = createSignal("");
  const [savingAccess, setSavingAccess] = createSignal(false);
  let header!: HTMLElement;
  const readOnly = () => isReadOnly(noteId());
  let titleInput: HTMLTextAreaElement | undefined;
  const [doc, setDoc] = createSignal<NoteEditorHandle>();
  let tile!: HTMLDivElement;
  /** Where one was reading before a reload, or before the tile was closed and brought back. */
  let was = untrack(() => {
    const c = workspace.panes[props.paneId]?.content;
    return c?.type === "note" ? c.at : undefined;
  });
  keepReading(props.paneId, () => tile, () => doc()?.at());
  /** The notes that link here ("Linked from"). */
  const [links, setLinks] = createSignal<NoteInfo[] | null>(null);
  const loadLinks = async () => {
    const id = noteId();
    if (!id || isNewNote(id)) return;
    const list = await backlinks(id);
    if (id === noteId()) setLinks(list);
  };
  const loadLinksSoon = debounce(() => void loadLinks(), 1500);
  onCleanup(() => loadLinksSoon.cancel());

  // ── keeping in step ────────────────────────────────────────────────────
  /** A save is on its way. */
  let saving = false;
  /** A newer version was announced while saving: fetch it after. */
  let behind = false;
  let fetching = false;
  let refetch = false;
  /** Fingerprints of what this tile sent lately (its own saves, answered or not). */
  const sent: number[] = [];
  const draft = () => ({ title: serverTitle(title()), content: text() });
  const rememberDraft = () => {
    const base = note();
    if (base) keepNoteDraft(draftServer, { base, ...draft() });
  };
  const unsaved = () => {
    const n = note();
    return !!n && (!n.version || serverTitle(title()) !== n.title || text() !== n.content);
  };
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const say = (msg: string) => {
    setNotice(msg);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => setNotice(""), 4000);
  };
  onCleanup(() => clearTimeout(noticeTimer));

  /** An agent's change came in: keep it to look at (several in a row add up). */
  const offerReview = (before: Note, after: Note) => {
    if (!after.agent_edit || (before.content === after.content && before.title === after.title)) return;
    const r = review();
    setReview({
      before: r ? r.before : before.content,
      beforeTitle: r ? r.beforeTitle : before.title,
      after: after.content,
      afterTitle: after.title,
      who: agentName(after.edit_session),
      version: after.version,
    });
  };

  const open = async (id: string) => {
    rememberDraft();
    const server = workspaceServer() ?? "";
    await restoreNotes(server);
    if (disposed || id !== noteId() || server !== (workspaceServer() ?? "")) return;
    const connection = connectionGeneration();
    const generation = ++openGeneration;
    const kept = noteDraft(server, id);
    if (draftServer !== server || note()?.id !== id) {
      setNote(null);
      setTitle("");
      setText("");
      setTheirs(null);
      setMissing(false);
    }
    draftServer = server;
    if (kept) {
      draftServer = server;
      setNote(kept.base);
      setTitle(written(kept.title));
      setText(kept.content);
      setTheirs(null);
      setMissing(false);
      setSave("dirty");
      // The server has yet to make it.
      if (isNewNote(id)) return void saveSoon();
    }
    const valid = () => !disposed && generation === openGeneration && connection === connectionGeneration() && server === (workspaceServer() ?? "") && id === noteId();
    setLoadFailed(false);
    try {
      const n = await api.getNote(id);
      if (!valid()) return;
      draftServer = server;
      const kept = noteDraft(server, id);
      const local = note()?.id === id && unsaved();
      setMissing(false);
      setState("notes", n.id, infoOf(n));
      setTheirs(null);
      setReview(null);
      setView({ kind: "doc" });
      sent.length = 0;
      if (local) {
        take(n);
        if (unsaved() && !theirs()) saveSoon();
      } else {
        setNote(kept?.base ?? n);
        setTitle(written(kept?.title ?? n.title));
        setText(kept?.content ?? n.content);
        setSave(kept ? "dirty" : "saved");
        if (kept) {
          take(n);
          if (unsaved() && !theirs()) saveSoon();
        }
      }
      setLinks(null);
      void loadLinks();
      void lookForAgentChanges(n);
    } catch (e) {
      if (!valid()) return;
      if ((e as { code?: string }).code === "not_found") setMissing(true);
      else {
        setLoadFailed(true);
        if (!kept) toastError(e, "Couldn't open the note");
      }
    }
  };
  /** What was begun here is a note of the server's now: the same page goes on under its name. */
  let made = "";
  createEffect(on(() => [workspaceServer(), noteId()] as const, ([, id]) => {
    if (!id) return;
    onCleanup(noteOpen(id));
    if (id !== made) void open(id);
    made = "";
  }));

  /** Opened after an agent changed it (and nobody looked yet here): offer its changes. */
  const lookForAgentChanges = async (n: Note) => {
    if (!n.agent_edit || n.version <= 1 || reviewedUpTo(n.id) >= n.version) return;
    try {
      const kept = await api.noteHistory(n.id);
      const from = kept.find((v) => !v.agent_edit) ?? kept[0];
      if (!from || note()?.version !== n.version) return;
      const v = await api.getNoteVersion(n.id, from.version);
      if (note()?.version !== n.version || review()) return;
      setReview({ before: v.content, beforeTitle: v.title, after: n.content, afterTitle: n.title, who: agentName(n.edit_session), version: n.version });
    } catch {
      /* an older server keeps no history */
    }
  };

  /** Fetch the latest version and take it in. */
  const pull = async () => {
    const id = noteId();
    if (!id || disposed || isNewNote(id)) return;
    const connection = connectionGeneration();
    const server = draftServer;
    const valid = () => !disposed && id === noteId() && connection === connectionGeneration() && server === (workspaceServer() ?? "");
    if (!note()) return open(id);
    if (fetching) {
      refetch = true;
      return;
    }
    fetching = true;
    try {
      const n = await api.getNote(id);
      if (valid()) take(n);
    } catch (e) {
      if (valid() && (e as { code?: string }).code === "not_found") setMissing(true);
    } finally {
      fetching = false;
      if (refetch) {
        refetch = false;
        void pull();
      }
    }
  };

  /** A version from the server, maybe newer than the base. */
  const take = (n: Note) => {
    const base = note();
    if (!base) return;
    if (n.version >= (state.notes[n.id]?.version ?? 0)) setState("notes", n.id, infoOf(n));
    const waiting = theirs();
    if (waiting) {
      // Already asking: the question is about the newest version, unless it now says what's typed here.
      if (n.version <= waiting.version) return;
      const d = draft();
      if (d.title === n.title && d.content === n.content) {
        setTheirs(null);
        setNote(n);
        setSave("saved");
      } else setTheirs(n);
      return;
    }
    const d = reconcile(base, draft(), n, sent);
    switch (d.kind) {
      case "ignore":
        return;
      case "rebase":
        setNote(n);
        setSave(unsaved() ? "dirty" : "saved");
        if (unsaved()) saveSoon();
        return;
      case "follow":
        setNote(n);
        if (document.activeElement !== titleInput || serverTitle(title()) !== n.title) setTitle(written(n.title));
        setText(n.content);
        setSave("saved");
        offerReview(base, n);
        return;
      case "merge":
        setNote(n);
        if (d.title !== serverTitle(title())) setTitle(written(d.title));
        setText(d.content);
        setSave("dirty");
        saveSoon();
        offerReview(base, n);
        say(n.agent_edit ? `Combined with ${agentName(n.edit_session)}'s changes` : "Combined with changes from elsewhere");
        return;
      case "conflict":
        setTheirs(n);
        setSave("conflict");
        return;
    }
  };

  onMount(() => {
    const off = onNoteEvent((e) => {
      if (draftServer !== (workspaceServer() ?? "")) return;
      if (e.type === "note_removed" && e.id === noteId()) setMissing(true);
      // Another note changed: it may link here now (or no longer).
      if ((e.type === "note_updated" && e.note.id !== noteId()) || e.type === "note_removed") loadLinksSoon();
      if (e.type !== "note_updated" || e.note.id !== noteId()) return;
      // Who may read it changed (no new version).
      const cur = note();
      if (cur && ((e.note.all_bots !== undefined && e.note.all_bots !== cur.all_bots) || (e.note.keep_from_agents !== undefined && e.note.keep_from_agents !== cur.keep_from_agents)))
        setNote({ ...cur, all_bots: e.note.all_bots, keep_from_agents: e.note.keep_from_agents });
      if (e.note.version <= (note()?.version ?? 0)) return;
      // Our own save comes back before its answer: wait for the answer, then look.
      if (saving) behind = true;
      else void pull();
    });
    // Back after a dropped connection: catch up, then save what's waiting.
    const offBoot = onBootstrapped(() => {
      void pull().then(() => {
        if (unsaved() && !theirs()) saveSoon();
      });
    });
    onCleanup(() => {
      off();
      offBoot();
    });
  });

  const flush = async () => {
    const n = note();
    // Don't autosave over a newer version while the user is resolving a conflict.
    if (!n || theirs() || saving) return;
    if (!unsaved()) {
      if (save() !== "conflict") setSave("saved");
      return;
    }
    if (text().length > NOTE_MAX) {
      setSave("error");
      toast({ level: "warning", message: "This note is too long to save (about 200 KB at most)." });
      return;
    }
    rememberDraft();
    // It goes with the next connection.
    if (state.conn.state !== "connected") return void setSave("dirty");
    const out = draft();
    const server = draftServer;
    const connection = connectionGeneration();
    let { id } = n;
    const valid = () => !disposed && connection === connectionGeneration() && server === (workspaceServer() ?? "") && noteId() === id;
    sent.push(noteKey(out.title, out.content));
    if (sent.length > 8) sent.shift();
    saving = true;
    setSave("saving");
    let retry = false;
    try {
      const fresh = isNewNote(n.id);
      const saved = await api.saveNote(fresh ? { id: null, client_id: n.id, title: out.title, content: out.content, base_version: null, session_id: n.session_id } : { id: n.id, title: out.title, content: out.content, base_version: n.version });
      noteDraftSaved(server, saved, out, n.id);
      const here = valid();
      if (fresh) {
        made = here ? saved.id : "";
        if (here) setNote({ ...n, id: saved.id });
        noteMade(n.id, saved);
        id = saved.id;
      }
      if (!here) return;
      if (saved.version >= (note()?.version ?? 0)) {
        setNote(saved);
        // The server may update a self-link during a rename. Don't autosave
        // the old spelling over its reply or discard typing that came later.
        if (saved.content !== out.content) {
          const merged = merge3(out.content, text(), saved.content);
          if (merged.ok) setText(merged.text);
          else { setTheirs(saved); setSave("conflict"); return; }
        }
      }
      setState("notes", saved.id, infoOf(saved));
      setSave(unsaved() ? "dirty" : "saved");
    } catch (e) {
      // (Without an answer it goes again with the next connection.)
      if (!valid() || unanswered(e)) return void (disposed || noteId() !== id || setSave("dirty"));
      if ((e as { code?: string }).code === "conflict") {
        // Newer than our base: maybe our own earlier save whose answer got lost, maybe someone else's.
        saving = false;
        await pull();
        retry = true;
      } else {
        setSave("error");
        toastError(e, "The note wasn't saved");
      }
    } finally {
      saving = false;
      if (!valid()) return;
      rememberDraft();
      if (behind) {
        behind = false;
        void pull();
      }
      if (unsaved() && !theirs() && (save() !== "error" || retry)) saveSoon();
    }
  };
  const saveSoon = debounce(() => void flush(), 700);
  const edited = () => {
    rememberDraft();
    if (save() !== "conflict") setSave("dirty");
    saveSoon();
  };
  // Leaving (tile closed, app backgrounded): save what's pending now.
  onCleanup(() => {
    rememberDraft();
    saveSoon.flush();
    saveSoon.cancel();
    disposed = true;
  });
  const onHidden = () => {
    if (document.visibilityState === "hidden") saveSoon.flush();
  };
  document.addEventListener("visibilitychange", onHidden);
  onCleanup(() => document.removeEventListener("visibilitychange", onHidden));

  // ── a conflict ─────────────────────────────────────────────────────────
  /** `mine`: what is here goes on top of theirs, which stays among the note's versions. */
  const answer = (mine: boolean) => {
    const t = theirs(), base = note();
    if (!t || !base) return;
    setNote(t);
    setTheirs(null);
    setView({ kind: "doc" });
    if (!mine) {
      setTitle(written(t.title));
      setText(t.content);
      setSave("saved");
      return offerReview(base, t);
    }
    setSave("dirty");
    void flush();
  };
  /** Both, one below the other; a line that is gone here stays as they have it. */
  const keepBoth = () => {
    const t = theirs(), base = note();
    if (!t || !base) return;
    const both = merge3(base.content, text(), t.content, true);
    if (draft().title === base.title) setTitle(written(t.title));
    if (both.ok) setText(both.text);
    answer(true);
  };
  const useTheirs = async () => {
    const { id } = theirs()!, was = draft();
    const kept = await api.keepNoteText(id, was.title, was.content).then(() => true, () => false);
    if (theirs()?.id !== id) return;
    discardNoteDraft(draftServer, id);
    answer(false);
    toast({
      level: "info",
      key: "note-other",
      message: kept ? "Your words are in this note's versions" : "Your words were taken out",
      action: { label: "Undo", run: () => { if (disposed || noteId() !== id) return; setTitle(written(was.title)); setText(was.content); edited(); } },
    });
  };
  const elsewhere = (n: Note) => n.agent_edit ? `by ${agentName(n.edit_session)}` : n.edit_device && n.edit_device !== activeServer()?.deviceName ? `on ${n.edit_device}` : "elsewhere";

  // ── an agent's changes ─────────────────────────────────────────────────
  const doneReview = () => {
    const r = review();
    if (r) markReviewed(noteId(), r.version);
    setReview(null);
    if (view().kind === "review") setView({ kind: "doc" });
  };
  /** Take the agent's changes back out, keeping what was typed since. */
  const undoAgent = () => {
    const r = review();
    if (!r) return;
    const m = merge3(r.after, text(), r.before);
    if (!m.ok) {
      toast({ level: "warning", title: "Couldn't undo just those changes", message: "You've changed the same lines since. Version history has the earlier text." });
      return;
    }
    doc()?.replace(m.text);
    setText(m.text);
    if (serverTitle(title()) === r.afterTitle && r.afterTitle !== r.beforeTitle) setTitle(written(r.beforeTitle));
    doneReview();
    edited();
    say(`Undid ${r.who}'s changes`);
  };

  // While its changes are offered, the agent's words are tinted in the note.
  createEffect(on([review, doc], ([r, d]) => d?.tint(r ? r.before : null)));

  // ── history ────────────────────────────────────────────────────────────
  const [history, setHistory] = createSignal<NoteVersion[] | null>(null);
  const openHistory = async () => {
    setView({ kind: "history" });
    setHistory(null);
    try {
      setHistory(await api.noteHistory(noteId()));
    } catch (e) {
      setHistory([]);
      toastError(e, "Couldn't load the note's history");
    }
  };
  // Left open, it gets the versions too that come from elsewhere.
  createEffect(on(() => note()?.version, () => {
    const id = noteId();
    if (view().kind === "history" && history()) void api.noteHistory(id).then((list) => id === noteId() && setHistory(list), () => {});
  }, { defer: true }));
  const showVersion = async (v: NoteVersion) => {
    try {
      setView({ kind: "version", v: await api.getNoteVersion(noteId(), v.version) });
    } catch (e) {
      toastError(e, "Couldn't open that version");
    }
  };
  const restore = (v: NoteVersion) => {
    doc()?.replace(v.content);
    setText(v.content);
    setTitle(written(v.title));
    setView({ kind: "doc" });
    edited();
    say(`Restored the version from ${whenIn(v.updated_at, true)}`);
  };
  const versionBy = (v: { agent_edit: boolean; edit_session?: string }) => (v.agent_edit ? agentName(v.edit_session) : "You");

  // ── the rest ───────────────────────────────────────────────────────────
  /** Not at the server, and it can't go there now. */
  const here = () => offlineLate() && (save() === "dirty" || save() === "saving");
  const status = () => notice() || (here() ? keptAs(note()!) : {  saved: "Saved", dirty: "Saving…", saving: "Saving…", conflict: "Not saved yet", error: "Not saved" }[save()]);

  /**
   * Its name in the message box of the chat it was made in, as "@" puts it there: the agent reads it by its id (sent, it is
   * readable in that chat). Other chats get a note when the user links it in a message of theirs ([[Title]]).
   */
  const askAbout = () => {
    const n = note();
    if (!n?.session_id) return;
    const chat = paneShowing(n.session_id) ?? openSession(n.session_id);
    if (!chat) return;
    void mention(chat, n.title || "Note", `note ${n.id}`).then(() => focusComposer(chat));
  };

  const setAccess = async (value: boolean, legacy = false) => {
    const n = note();
    if (!n || savingAccess() || (legacy ? !!n.all_bots : !!n.keep_from_agents) === value) return;
    const server = serverGeneration();
    setSavingAccess(true);
    try {
      const saved = await (legacy ? api.setNoteBots(n.id, value) : api.setNoteAgents(n.id, value));
      const cur = note();
      if (server !== serverGeneration() || cur?.id !== saved.id) return;
      setNote({ ...cur, keep_from_agents: saved.keep_from_agents, all_bots: saved.all_bots });
      say(!legacy && saved.keep_from_agents ? "Limited to shared chats and bots" : "Note access updated");
    } catch (e) {
      if (server === serverGeneration()) toastError(e, "Couldn't change who can read it");
    } finally {
      setSavingAccess(false);
    }
  };
  const knowledgeBots = createMemo(() => {
    const id = note()?.id;
    return state.bots.filter((bot) => id && bot.knowledge?.includes(id));
  });
  const accessAnswer = (n: Note) => n.keep_from_agents !== undefined
    ? n.keep_from_agents ? "Limited to shared chats and bots" : "All assistants and bots"
    : n.all_bots === undefined ? "Access not reported" : n.all_bots ? "All bots" : "Limited for bots with separate memory";

  const remove = async () => {
    const n = note();
    if (!n) return;
    const ok = await confirmDialog({ title: "Delete this note?", body: `“${n.title}” is removed for good on every device, and its links will no longer open the note.`, confirmLabel: "Delete note", danger: true });
    if (!ok) return;
    try {
      if (isNewNote(n.id)) {
        discardNoteDraft(draftServer, n.id);
        setNote(null);
        forgetNote(n.id);
        closePane(props.paneId, false);
      } else await api.deleteNote(n.id);
    } catch (e) {
      toastError(e, "Couldn't delete the note");
    }
  };

  const markdownOut = () => {
    const t = serverTitle(title());
    // The title as a heading, unless the text starts with it already.
    const first = text().trimStart().split("\n")[0].replace(/^#+\s*/, "").trim();
    return first === t ? text() : `# ${t}\n\n${text()}`;
  };
  const copyMarkdown = async () => {
    if (await copyText(markdownOut())) toast({ level: "success", message: "Copied the note as Markdown" });
  };
  /** The note as a file: its markdown, or (with pictures) a .zip of it and an assets/ folder, as the markdown refers to them. */
  const download = async () => {
    const name = serverTitle(title());
    const md = markdownOut();
    const pics = assetRefs(md);
    if (!pics.length) return void saveText(noteFileName(name, "md"), "text/markdown", md);
    try {
      const files = [{ path: noteFileName(name, "md"), data: new TextEncoder().encode(md) }];
      for (const p of pics) {
        try {
          files.push({ path: `assets/${p}`, data: new Uint8Array(await (await assetBytes(p)).arrayBuffer()) });
        } catch {
          /* gone from the server: the note still refers to it */
        }
      }
      await saveBlob(noteFileName(name, "zip"), "application/zip", zip(files));
    } catch (e) {
      toastError(e, "Couldn't make the download");
    }
  };
  const hasPictures = () => assetRefs(text()).length > 0;
  const outline = () => doc()?.headings() ?? [];

  const menu = (anchor: HTMLElement) => {
    const n = note();
    const items: MenuItem[] = [];
    if (n?.session_id) {
      items.push({ label: "Ask about this", icon: "chat", description: n.keep_from_agents ? "Gives the chat access" : undefined, onSelect: askAbout });
      items.push({ label: "Go to the chat", icon: "arrowRight", onSelect: () => openSession(n.session_id!, { newPane: true }) });
    }
    if (items.length) items.push({ separator: true });
    items.push({ label: "Find in note", icon: "search", hint: workspace.mode() === "tile" ? `${MOD} F` : undefined, onSelect: () => doc()?.find() });
    if (outline().length >= 2) items.push({ label: "Outline", icon: "menu", onSelect: () => setView({ kind: "outline" }) });
    items.push({ separator: true });
    items.push({ label: "Lock editing here", icon: "lock", checked: readOnly(), onSelect: () => setReadOnly(noteId(), !readOnly()) });
    if (review()) items.push({ label: `Changes by ${review()!.who}`, icon: "eye", onSelect: () => setView({ kind: "review" }) });
    items.push({ label: "Version history", icon: "clock", onSelect: () => void openHistory() });
    if (n) {
      items.push({ separator: true });
      items.push({ label: ACCESS, icon: "eye", description: accessAnswer(n), onSelect: () => setView({ kind: "access" }) });
    }
    items.push({ separator: true });
    items.push({ label: "Copy as Markdown", icon: "copy", onSelect: () => void copyMarkdown() });
    items.push(
      hasPictures()
        ? { label: "Download (.zip)", icon: "download", onSelect: () => void download() }
        : { label: "Download (.md)", icon: "download", onSelect: () => void download() },
    );
    items.push({ separator: true });
    items.push(...fullScreenRow(pane), { label: "Close tile", icon: "x", hint: workspace.mode() === "tile" ? `${ALT} W` : undefined, onSelect: () => closePane(props.paneId) });
    if (n) items.push({ label: "Delete note…", icon: "trash", danger: true, onSelect: () => void remove() });
    openMenu(anchor, items, "bottom-end", { class: "ux-know-menu", within: anchor.closest(".pane") });
  };

  // A new, empty note starts on its title (once the page is there to hold it).
  const fresh = createMemo(() => !!note() && note()!.version <= 1 && !note()!.content && note()!.title === UNTITLED);
  createEffect(
    on([fresh, doc], ([f]) => {
      if (f && workspace.focused() === props.paneId) requestAnimationFrame(() => titleInput?.isConnected && !titleInput.value && titleInput.focus({ preventScroll: true }));
    }),
  );
  onCleanup(onPaneAction(props.paneId, (a) => {
    if (!doc() || view().kind !== "doc") return;
    if (a === "find" || a === "replace") return doc()!.find(a === "replace"), true;
    if (a === "line") return doc()!.goToLine(), true;
  }));
  createEffect(() => {
    const d = doc();
    if (d) onCleanup(registerComposer(props.paneId, () => {
      if (fresh()) titleInput?.focus({ preventScroll: true });
      // Its versions, its changes, who reads it: they stand over the text.
      else if (view().kind === "doc") d.focus();
      else dropFocus();
    }));
  });

  /** What the note is called before (and without) its text. */
  const known = () => title() || (note() ? "" : (state.notes[noteId()]?.title ?? "")) || UNTITLED;

  /**
   * The title, first on the page. The editor puts it over the text, where it scrolls with it. The box
   * behind it holds the same words, so a long title gets the rows it needs in every browser.
   */
  const head = (
    <div class="note-head">
      <div class="note-title-box" data-text={title() || UNTITLED}>
        <textarea
          ref={titleInput}
          class="note-title"
          rows={1}
          value={title()}
          placeholder={UNTITLED}
          aria-label="Note title"
          maxLength={120}
          readOnly={readOnly()}
          data-swipe=""
          enterkeyhint="next"
          autocapitalize="sentences"
          onInput={(e) => {
            // One line, also from the clipboard.
            const v = e.currentTarget.value;
            if (/[\r\n]/.test(v)) e.currentTarget.value = v.replace(/\s*[\r\n]+\s*/g, " ");
            setTitle(e.currentTarget.value);
            edited();
          }}
          onKeyDown={(e) => {
            if (e.isComposing) return;
            const t = e.currentTarget;
            const last = t.selectionStart === t.value.length || t.clientHeight < 2 * parseFloat(getComputedStyle(t).lineHeight);
            if (e.key === "Enter" || (e.key === "ArrowDown" && !e.shiftKey && last)) {
              e.preventDefault();
              if (!readOnly()) doc()?.focus("start");
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              saveSoon.flush();
            }
          }}
        />
      </div>
    </div>
  ) as HTMLElement;
  const toTitle = () => {
    titleInput?.focus();
    titleInput?.setSelectionRange(titleInput.value.length, titleInput.value.length);
  };
  /** The page before its text is there: the title already stands where it will. */
  const Waiting = () => (
    <div class="note-wait">
      <div class="note-head">
        <div class="note-title-box" data-text={known()}>
          <span class="note-title">{known()}</span>
        </div>
      </div>
      <div class="board-loading"><Tessellate size={10} /></div>
    </div>
  );

  return (
    <div ref={tile} class="board note-tile" classList={{ "read-only": readOnly() }}>
      <header
        ref={header}
        class="pane-head board-head"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button, input, a, [data-nodrag]")) return;
          pane.startDrag(e);
        }}
      >
        <Show when={pane.showMenuButton()}>
          <button type="button" class="icon-btn head-menu" data-keep-focus aria-label="Open sidebar" onClick={() => setDrawerOpen(true)}>
            <Icon name="menu" />
          </button>
        </Show>
        <div class="head-title">
          <TileName name={known()} menu={menu} />
        </div>
        <Show when={note()}>
          <Show when={readOnly()} fallback={<span class="note-status" classList={{ here: here() }} data-state={notice() ? "notice" : save()}>{status()}</span>}>
            <button type="button" class="note-ro" data-tip="Write in it again" onClick={() => setReadOnly(noteId(), false)}>
              <Icon name="lock" size={10} /> Editing locked
            </button>
          </Show>
        </Show>
        <div class="head-controls">
          {/* Computers: a picture in one click (phones have it on the format bar while writing). */}
          <Show when={note() && !readOnly() && !touchUi() && view().kind === "doc"}>
            <button type="button" class="icon-btn note-add-pic" aria-label="Add a picture" data-tip="Add a picture (or paste or drop one)" onClick={(e) => doc()?.pickPicture(e.currentTarget)}>
              <Icon name="image" size={16} />
            </button>
          </Show>
          <TileMenu label="Note options" menu={menu} />
          <FullScreenButton />
          <button type="button" class="icon-btn head-close" aria-label="Close tile" data-tip="Close tile (the note stays)" data-kbd={`${ALT} W`} onClick={() => closePane(props.paneId)}>
            <Icon name="x" size={15} />
          </button>
          <Show when={newInHeader() && pane.showMenuButton()}><NewTileButton /></Show>
        </div>
      </header>
      <Show when={theirs()}>
        {(t) => (
          <div class="note-bar warn" role="alert">
            <Icon name="alert" size={14} />
            <span class="note-bar-text">
              Also changed {elsewhere(t())}
            </span>
            <span class="note-bar-actions">
              <button type="button" class="btn btn-xs btn-primary" onClick={keepBoth}>
                Keep both
              </button>
              <button type="button" class="btn btn-xs" onClick={() => answer(true)}>
                Keep mine
              </button>
              <button type="button" class="btn btn-xs" onClick={() => void useTheirs()}>
                Use the other
              </button>
              <button type="button" class="btn btn-xs btn-ghost" aria-pressed={view().kind === "compare"} onClick={() => setView(view().kind === "compare" ? { kind: "doc" } : { kind: "compare" })}>
                Compare
              </button>
            </span>
          </div>
        )}
      </Show>
      <Show when={!theirs() && review() && view().kind === "doc"}>
        <div class="note-bar">
          <Icon name="pencil" size={14} />
          <span class="note-bar-text">{review()!.who === "the agent" ? "The agent" : review()!.who} changed this note.</span>
          <span class="note-bar-actions">
            <button type="button" class="btn btn-xs btn-ghost" onClick={() => setView({ kind: "review" })}>
              See changes
            </button>
            <Show when={!readOnly()}>
              <button type="button" class="btn btn-xs btn-ghost" onClick={undoAgent}>
                Undo
              </button>
            </Show>
            <button type="button" class="icon-btn sm" aria-label="Dismiss" data-tip="Keep the changes" onClick={doneReview}>
              <Icon name="x" size={12} />
            </button>
          </span>
        </div>
      </Show>
      <div class="board-body note-body">
        <Show
          when={note()}
          fallback={
            <Show when={missing() || loadFailed()} fallback={<Waiting />}>
              <div class="board-loading">
                <Show when={missing()} fallback={
                  <>
                    <span>Couldn't open the note.</span>
                    <button type="button" class="btn btn-sm" onClick={() => void open(noteId())}>Retry</button>
                  </>
                }>
                  <Icon name="note" size={20} />
                  <span>This note is gone.</span>
                  <button type="button" class="btn btn-sm" onClick={() => closePane(props.paneId)}>
                    Close tile
                  </button>
                </Show>
              </div>
            </Show>
          }
        >
          {/* The page stays put under the panels (its caret, scroll and undo with it). */}
          <Suspense fallback={<Waiting />}>
            <NoteEditor
              noteId={noteId()}
              head={head}
              onLeaveTop={toTitle}
              text={text()}
              readOnly={readOnly()}
              visible={() => pane.visible() && view().kind === "doc"}
              backlinks={links}
              onChange={(t) => {
                setText(t);
                edited();
              }}
              onSave={() => saveSoon.flush()}
              handle={(h) => {
                setDoc(h);
                if (was) h.show(was);
                was = undefined;
              }}
            />
          </Suspense>
          <Switch>
            <Match when={view().kind === "access" && note()}>{(n) => (
              <Panel title={ACCESS} onBack={() => {
                setView({ kind: "doc" });
                requestAnimationFrame(() => header.querySelector<HTMLElement>("[aria-haspopup=menu]")?.focus());
              }}>
                <div class="ux-know-access">
                  <Show when={n().keep_from_agents !== undefined} fallback={
                    <Row title="Access on this server" answer={accessAnswer(n())} col>
                      <Show when={n().all_bots !== undefined && state.bots.some((bot) => bot.own_memory)}>
                        <ChoiceList label="Bots that can read this note" value={n().all_bots ? "all" : "limited"}
                          options={[
                            { value: "limited", label: "Limit bots with separate memory", help: "Bots with separate memory need to be given the note or have it shared in a chat." },
                            { value: "all", label: "Allow all bots", help: "Bots with separate memory can also read this note." },
                          ]} busy={savingAccess()} onChange={(v) => void setAccess(v === "all", true)} />
                      </Show>
                    </Row>
                  }>
                    <SwitchRow title="Hide from agents" answer={accessAnswer(n())} checked={!!n().keep_from_agents} saving={savingAccess()}
                      help="Hiding keeps the note from other assistants, but chats you shared it with and bots given the note as knowledge can still read it."
                      onChange={(v) => void setAccess(v)} details={
                        <dl class="ux-know-readers">
                          <dt>Chats you shared it with</dt>
                          <dd>This server doesn’t list those chats. Sending a link while the note is hidden gives that chat access, and archiving the chat doesn’t take it away.</dd>
                          <dt>Bots given this note as knowledge</dt>
                          <dd><Show when={knowledgeBots().length} fallback="No bots listed.">
                            <ul><For each={knowledgeBots()}>{(bot) => <li>{bot.name}</li>}</For></ul>
                          </Show></dd>
                        </dl>
                      } />
                  </Show>
                </div>
              </Panel>
            )}</Match>
            <Match when={view().kind === "review" && review()}>
              {(r) => (
                <Panel
                  title={`Changes by ${r().who}`}
                  onBack={() => setView({ kind: "doc" })}
                  actions={
                    <>
                      <Show when={!readOnly()}>
                        <button type="button" class="btn btn-xs btn-ghost" onClick={undoAgent}>
                          Undo them
                        </button>
                      </Show>
                      <button type="button" class="btn btn-xs" onClick={doneReview}>
                        Keep
                      </button>
                    </>
                  }
                >
                  <NoteDiff before={r().before} after={r().after} />
                </Panel>
              )}
            </Match>
            <Match when={view().kind === "compare" && theirs()}>
              {(t) => {
                const named = (d: { title: string; content: string }) => (serverTitle(title()) === t().title ? "" : `${d.title}\n\n`) + d.content;
                return <Panel title="Compare" onBack={() => setView({ kind: "doc" })}>
                  <NoteDiff before={named(t())} after={named({ title: title(), content: text() })} names={[`Changed ${elsewhere(t())}`, "Written here"]} />
                </Panel>;
              }}
            </Match>
            <Match when={view().kind === "history"}>
              <Panel title="Version history" onBack={() => setView({ kind: "doc" })}>
                <Show when={history()} fallback={<div class="board-loading"><Tessellate size={10} /></div>}>
                  {(list) => (
                    <ul class="nh-list">
                      <li class="nh-row now">
                        <span class="nh-when">Now</span>
                        <span class="nh-by">{note()!.agent_edit ? agentName(note()!.edit_session) : "You"}</span>
                      </li>
                      <For each={list()}>
                        {(v) => (
                          <li>
                            <button type="button" class="nh-row" onClick={() => void showVersion(v)}>
                              <span class="nh-when">{when(v.updated_at, true)}</span>
                              <span class="nh-by">{versionBy(v)}</span>
                              <Icon name="chevronRight" size={13} />
                            </button>
                          </li>
                        )}
                      </For>
                      <Show when={!list().length}>
                        <li class="nh-empty">Earlier versions show up here once the note changes: one before each of an agent's edits, and one every few minutes while you write.</li>
                      </Show>
                    </ul>
                  )}
                </Show>
              </Panel>
            </Match>
            <Match when={(() => { const v = view(); return v.kind === "version" ? v.v : null; })()}>
              {(v) => (
                <Panel
                  title={`${when(v().updated_at, true)} · ${versionBy(v())}`}
                  onBack={() => void openHistory()}
                  actions={
                    <Show when={!readOnly()}>
                      <button type="button" class="btn btn-xs" onClick={() => restore(v())}>
                        Restore this version
                      </button>
                    </Show>
                  }
                >
                  {/* As the note looked then: what was changed or taken out since is marked. */}
                  <NoteEditor
                    noteId={noteId()}
                    head={(<div class="note-head"><div class="note-title-box"><div class="note-title" role="heading" aria-level={1}>{v().title || UNTITLED}</div></div></div>) as HTMLElement}
                    text={v().content}
                    readOnly
                    visible={pane.visible}
                    backlinks={() => null}
                    onLeaveTop={() => {}}
                    onChange={() => {}}
                    onSave={() => {}}
                    handle={(h) => h.tint(text())}
                  />
                </Panel>
              )}
            </Match>
            <Match when={view().kind === "outline"}>
              <Panel title="Outline" onBack={() => setView({ kind: "doc" })}>
                <ul class="nh-list note-outline">
                  <For each={outline()}>
                    {(h) => (
                      <li>
                        <button
                          type="button"
                          class="nh-row"
                          style={{ "padding-left": `${10 + (h.level - 1) * 14}px` }}
                          data-level={h.level}
                          onClick={() => {
                            setView({ kind: "doc" });
                            requestAnimationFrame(() => doc()?.goTo(h.pos));
                          }}
                        >
                          <span class="nh-when">{h.text}</span>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Panel>
            </Match>
          </Switch>
        </Show>
      </div>
    </div>
  );
}

/** A view over the note (changes, history): a slim bar with Back, then its content. */
function Panel(props: { title: string; onBack: () => void; actions?: import("solid-js").JSX.Element; children: import("solid-js").JSX.Element }) {
  return (
    <div class="note-panel">
      <div class="np-bar">
        <button type="button" class="icon-btn sm" aria-label="Back to the note" data-tip="Back" onClick={() => props.onBack()}>
          <Icon name="arrowLeft" size={14} />
        </button>
        <span class="np-title">{props.title}</span>
        <span class="np-actions">{props.actions}</span>
      </div>
      <div class="np-body">{props.children}</div>
    </div>
  );
}
