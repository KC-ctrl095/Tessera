// Settings → Memory & skills: what assistants remember, entry by entry, and the skills they saved.
// Saved text stays out of the overview: each list opens on its own.
import { For, Show, createEffect, createResource, createSignal, lazy, on, onCleanup, onMount } from "solid-js";
import type { MemoryState } from "../../proto/MemoryState";
import { api, serverGeneration } from "../../lib/store";
import { confirmDialog, errorMessage, settingsTab, settingsTarget, toast, toastError } from "../../lib/ui";
import { keepFieldInView } from "../../lib/fieldInView";
import { dismissPersonalNotice, personalNoticeSeen } from "../../lib/personalNotice";
import { asText, entriesOf, rememberedNow, setRememberedNow, SHELVES, type Shelf } from "../../lib/remembered";
import { Icon, Spinner } from "../icons";
import { holdUnsaved } from "../../lib/unsaved";
import { Modal, useBackToClose } from "../primitives";
import { LoadingBlock, Unfold, pageWaitsFor } from "./kit";
import "../../styles/ux-memory.css";
import "../../styles/ux-know.css";

const SkillsTab = lazy(() => import("./SkillsTab").then((m) => ({ default: m.SkillsTab })));
const NAMES = Object.fromEntries(SHELVES) as Record<Shelf, string>;
const ANCHORS: Partial<Record<Shelf, string>> = { user: "shared-profile", memory: "shared-work-memory" };
const HELP: Record<Shelf, string> = {
  user: "For every assistant that uses your profile.",
  personal: "Only for your own chats and the bots you allow.",
  memory: "For your chats, and bots without a memory of their own.",
};
/** The counts of characters are the server's: it counts whole characters, not their halves. */
const size = (text: string) => [...text].length;

export function MemoryTab() {
  const [mem, { mutate }] = createResource(() => api.getMemory());
  const [busy, setBusy] = createSignal(false);
  const [editor, setEditor] = createSignal<Shelf>();
  const [failed, setFailed] = createSignal<{ shelf: Shelf; message: string }>();
  const [showSkills, setShowSkills] = createSignal(false);
  const [skills, { mutate: setSkills, refetch: readSkills }] = createResource(() => api.listSkills(null));
  pageWaitsFor(() => mem.loading || skills.loading);
  createEffect(on(rememberedNow, (now) => now && mutate(now), { defer: true }));
  createEffect(() => {
    if (settingsTab() === "skills" || settingsTarget()?.id === "set-skills") setShowSkills(true);
  });
  const limit = (shelf: Shelf) => (shelf === "memory" ? mem()!.memory_limit : mem()!.user_limit);
  const write = async (request: () => Promise<MemoryState>) => {
    const server = serverGeneration();
    setBusy(true);
    try {
      const next = await request();
      if (server !== serverGeneration()) return false;
      setRememberedNow(next);
      return true;
    } finally {
      setBusy(false);
    }
  };
  /** One entry at a time, in what the server has now: an assistant may have added to it since the page opened. */
  const change = (shelf: Shelf, edit: (entries: string[]) => string[]) => write(async () => {
    const now = await api.getMemory();
    const text = asText(edit(entriesOf(now[shelf])));
    const over = size(text) - limit(shelf);
    if (over > 0) throw new Error(`${over.toLocaleString()} characters too long. Shorten it, or delete another entry first.`);
    return api.setMemory(shelf, text);
  });
  const save = (shelf: Shelf, old: string | null, text: string) => change(shelf, (entries) => {
    if (entries.includes(text)) throw new Error("It is there already.");
    if (old === null) return [...entries, text];
    const at = entries.indexOf(old);
    if (at < 0) throw new Error("An assistant changed this entry in the meantime. Open the page again to see it.");
    return entries.map((entry, i) => (i === at ? text : entry));
  });
  const remove = async (shelf: Shelf, entry: string) => {
    if (busy()) return;
    const server = serverGeneration();
    let at = -1;
    try {
      if (!await change(shelf, (entries) => {
        at = entries.indexOf(entry);
        return entries.filter((_, i) => i !== at);
      })) return;
    } catch (e) {
      if (server === serverGeneration()) toastError(e, "Couldn't delete it");
      return;
    }
    toast({ level: "success", message: `Forgot “${entry}”`, action: { label: "Undo", run: () => {
      if (at >= 0 && server === serverGeneration()) void change(shelf, (entries) => [...entries.slice(0, at), entry, ...entries.slice(at)]).catch((e) => toastError(e, "Couldn't put it back"));
    } } });
  };
  const move = async (entry: string, from: Shelf) => {
    if (busy()) return;
    const server = serverGeneration();
    const personal = from === "user";
    if (!await confirmDialog(personal ? { title: "Move this entry to Personal?", body: "Only your own chats and the bots you allow to use Personal will get it from your profile.",
      confirmLabel: "Move to Personal" }
      : { title: "Share this entry with every assistant?", body: "It will leave Personal and be available to assistants that use your shared profile.",
        confirmLabel: "Move to shared profile" })) return;
    if (server !== serverGeneration() || busy()) return;
    setFailed(undefined);
    try {
      if (await write(() => api.moveProfileEntry(entry, personal))) toast({ level: "success", message: `Moved to ${NAMES[personal ? "personal" : "user"]}`, timeout: 2000 });
    } catch (e) {
      if (server === serverGeneration()) setFailed({ shelf: from, message: errorMessage(e) });
    }
  };
  return (
    <Show when={mem()} fallback={<LoadingBlock error={mem.error} />}>{(memory) => (
      <div class="stack ux-know-memory">
        <div class="card kept-lists">
          {/* Servers from before the personal shelf have one profile. */}
          <For each={SHELVES.filter(([shelf]) => memory()[shelf] !== undefined)}>{([shelf, name]) => (
            <KeptList shelf={shelf} name={name} entries={entriesOf(memory()[shelf])} busy={busy()}
              notice={shelf === "personal" && memory().existing_bots_keep_personal && !personalNoticeSeen()}
              pending={shelf === "personal" ? memory().pending_sort : undefined}
              error={failed()?.shelf === shelf ? failed()?.message : undefined}
              onSave={(old, text) => save(shelf, old, text)} onDelete={(entry) => void remove(shelf, entry)}
              onMove={shelf === "memory" || memory().personal === undefined ? undefined : (entry) => void move(entry, shelf)}
              onText={() => { setEditor(shelf); setFailed(undefined); }} />
          )}</For>
          <section class="profile-shelf" aria-label="Saved skills">
            <button type="button" id="set-skills" class="disclosure" aria-expanded={showSkills()} onClick={() => setShowSkills(!showSkills())}>
              Saved skills
              <Show when={!skills.error && skills()}>{(list) => <span class="shelf-count">{list().length || "None"}</span>}</Show>
              <Unfold />
            </button>
            <Show when={showSkills()}>
              <SkillsTab skills={skills} onReread={() => void readSkills()}
                onRemoved={(name) => setSkills((list) => list?.filter((s) => s.name !== name))} />
            </Show>
          </section>
        </div>
        <Show when={editor()} keyed>{(shelf) => {
          const opened = memory()[shelf] ?? "";
          return (
            <MemoryEditor title={NAMES[shelf]} value={opened} limit={limit(shelf)}
              busy={busy()} onClose={() => setEditor(undefined)}
              onSave={async (text) => {
                const saved = await write(async () => {
                  // What an assistant added while the text was open stays.
                  const mine = entriesOf(text), known = [...mine, ...entriesOf(opened)];
                  const added = entriesOf((await api.getMemory())[shelf]).filter((entry) => !known.includes(entry));
                  return api.setMemory(shelf, asText([...mine, ...added]));
                });
                if (saved) toast({ level: "success", message: `${NAMES[shelf]} saved`, timeout: 2000 });
                return saved;
              }} />
          );
        }}</Show>
      </div>
    )}</Show>
  );
}

function KeptList(props: {
  shelf: Shelf;
  name: string;
  entries: string[];
  busy: boolean;
  pending?: number;
  notice?: boolean;
  error?: string;
  /** `old` null adds one. */
  onSave: (old: string | null, text: string) => Promise<boolean>;
  onDelete: (entry: string) => void;
  onMove?: (entry: string) => void;
  onText: () => void;
}) {
  const [open, setOpen] = createSignal(false);
  /** The search leads to one entry (lib/remembered.ts). */
  const entryId = (i: number) => `kept-${props.shelf}-${i}`;
  createEffect(() => {
    const id = settingsTarget()?.id;
    if (id && (id.startsWith(`kept-${props.shelf}-`) || id === "shared-work-memory" && props.shelf === "memory")) setOpen(true);
  });
  /** The entry being changed by its text, or null for a new one. */
  const [writing, setWriting] = createSignal<string | null>();
  const form = (old: string | null) => (
    <EntryForm value={old ?? ""} busy={props.busy} label={old === null ? `New entry in ${props.name}` : "Entry"} onCancel={() => setWriting(undefined)}
      move={old === null || !props.onMove ? undefined : { label: props.shelf === "user" ? "Move to Personal" : "Move to shared", run: () => props.onMove!(old) }}
      onSave={async (text) => { if (await props.onSave(old, text)) setWriting(undefined); }} />
  );
  return (
    <section class="profile-shelf" id={ANCHORS[props.shelf]} tabIndex={-1} data-shelf={props.shelf} aria-label={props.name} aria-busy={props.busy}>
      <button type="button" class="disclosure" aria-expanded={open()} onClick={() => setOpen(!open())}>
        {props.name}
        <span class="shelf-count">{props.entries.length || "None"}</span>
        <Unfold />
      </button>
      <Show when={props.notice}>
        <p class="setting-help personal-notice">
          Existing bots can still read Personal. Change access in each bot’s settings.
          <button type="button" class="icon-btn" aria-label="Dismiss personal shelf notice" onClick={dismissPersonalNotice}><Icon name="x" size={16} /></button>
        </p>
      </Show>
      <Show when={!!props.pending}>
        <p class="setting-help" role="status">{props.pending === 1 ? "1 older entry is" : `${props.pending} older entries are`} still waiting to be sorted here.</p>
      </Show>
      <Show when={props.error}><p class="setting-help ux-know-error" role="alert">{props.error}</p></Show>
      <Show when={open()}>
        <div class="shelf-body">
          <p class="setting-help">{HELP[props.shelf]}</p>
          <ul>
            <For each={props.entries}>{(entry, i) => (
              <li id={entryId(i())} tabIndex={-1}>
                <Show when={writing() === entry} fallback={<>
                  <span class="kept-text">{entry}</span>
                  <button type="button" class="icon-btn" aria-label={`Edit: ${entry}`} data-tip="Edit" disabled={props.busy} onClick={() => setWriting(entry)}><Icon name="pencil" size={15} /></button>
                  <button type="button" class="icon-btn danger" aria-label={`Delete: ${entry}`} data-tip="Delete" disabled={props.busy} onClick={() => props.onDelete(entry)}><Icon name="trash" size={15} /></button>
                </>}>{form(entry)}</Show>
              </li>
            )}</For>
            <Show when={writing() === null}><li>{form(null)}</li></Show>
          </ul>
          <div class="shelf-actions">
            <button type="button" class="btn" disabled={props.busy || writing() === null} onClick={() => setWriting(null)}><Icon name="plus" size={15} />Add</button>
            <button type="button" class="btn btn-ghost" disabled={props.busy} onClick={props.onText}>Edit as text</button>
          </div>
        </div>
      </Show>
    </section>
  );
}

/** One entry in its row: the text, and under it what can be done with it. */
function EntryForm(props: { value: string; label: string; busy: boolean; move?: { label: string; run: () => void }; onCancel: () => void; onSave: (text: string) => Promise<void> }) {
  const [text, setText] = createSignal(props.value);
  const [error, setError] = createSignal<string>();
  let form!: HTMLFormElement, field!: HTMLTextAreaElement;
  const fit = () => { field.style.height = "auto"; field.style.height = `${field.scrollHeight + 2}px`; };
  onMount(() => { fit(); onCleanup(keepFieldInView(form)); field.focus(); field.setSelectionRange(field.value.length, field.value.length); });
  holdUnsaved(() => text().trim() !== props.value);
  const changed = () => text().trim() !== "" && text().trim() !== props.value;
  const save = async () => {
    if (!changed() || props.busy) return;
    setError(undefined);
    try { await props.onSave(text().trim()); } catch (e) { setError(errorMessage(e)); }
  };
  return (
    <form ref={form} class="kept-form" data-keep onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <textarea ref={field} class="input" rows={2} aria-label={props.label} value={text()} disabled={props.busy}
        onInput={(e) => { setText(e.currentTarget.value); fit(); }}
        on:keydown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); }
          // What was typed stays; only an untouched field closes, and Settings stays open.
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (!changed()) props.onCancel(); }
        }} />
      <Show when={error()}><p class="setting-help ux-know-error" role="alert">{error()}</p></Show>
      <div class="kept-actions">
        <Show when={props.move}>{(move) => <button type="button" class="btn btn-ghost" disabled={props.busy || changed()} onClick={() => move().run()}>{move().label}</button>}</Show>
        <button type="button" class="btn btn-ghost" disabled={props.busy} onClick={props.onCancel}>Cancel</button>
        <button type="submit" class="btn btn-primary" disabled={!changed() || props.busy}>Save</button>
      </div>
    </form>
  );
}

/** All entries as one text, for those who want to change many at once. A line of dashes stands between two
 *  (the stored sign where an entry has such a line of its own). */
function MemoryEditor(props: { title: string; value: string; limit: number; busy: boolean; onClose: () => void; onSave: (text: string) => Promise<boolean> }) {
  const bar = /^\s*---\s*$/m.test(props.value) ? "§" : "---";
  const shown = entriesOf(props.value).join(`\n${bar}\n`);
  const [text, setText] = createSignal(shown);
  const [error, setError] = createSignal<string>();
  const [confirming, setConfirming] = createSignal(false);
  const stored = () => {
    const entries: string[][] = [[]];
    for (const line of text().split("\n")) line.trim() === bar ? entries.push([]) : entries.at(-1)!.push(line);
    return asText(entries.map((lines) => lines.join("\n").trim()).filter(Boolean));
  };
  const count = () => size(stored());
  const over = () => count() > props.limit;
  const dirty = () => text() !== shown;
  holdUnsaved(dirty);
  const close = () => {
    if (props.busy) return;
    if (dirty()) setConfirming(!confirming());
    else props.onClose();
  };
  onMount(() => onCleanup(useBackToClose(() => {
    // Back doesn't leave the editor while a write or a draft needs attention.
    const stays = dirty() || !!props.busy;
    close();
    return stays;
  })));
  const save = async () => {
    setError(undefined);
    try {
      if (await props.onSave(stored())) props.onClose();
    } catch (e) { setError(errorMessage(e)); }
  };
  return (
    <Modal title={props.title} size="md" class="ux-know-editor" ownBack onClose={close}>
      <div class="ux-know-edit-body">
        <div class="mem-head">
          <p class="setting-help">A line with {bar} stands between two entries.</p>
          <span class="counter" classList={{ over: over(), near: !over() && count() > props.limit * 0.9 }}>
            {count().toLocaleString()} of {props.limit.toLocaleString()} characters
          </span>
        </div>
        <textarea class="input mem-text" value={text()} onInput={(e) => setText(e.currentTarget.value)} rows={12} disabled={props.busy} aria-label={props.title} />
        <Show when={over()}>
          <p class="setting-help ux-know-error" role="status">Shorten this text by at least {(count() - props.limit).toLocaleString()} characters, or merge related entries to make room.</p>
        </Show>
        <Show when={error()}><p class="setting-help ux-know-error" role="alert">{error()}</p></Show>
        <Show when={confirming()} fallback={
          <div class="form-actions">
            <button type="button" class="btn btn-ghost" disabled={props.busy} onClick={close}>Cancel</button>
            <button type="button" class="btn btn-primary" disabled={!dirty() || over() || props.busy} onClick={() => void save()}>
              <Show when={props.busy}><Spinner size={14} /></Show>
              Save
            </button>
          </div>
        }>
          <div class="ux-know-discard">
            <p class="setting-help" role="alert">Discard unsaved edits? Your saved memory will stay as it was.</p>
            <div class="form-actions">
              <button type="button" class="btn btn-ghost" onClick={() => setConfirming(false)}>Keep editing</button>
              <button type="button" class="btn btn-danger" onClick={props.onClose}>Discard edits</button>
            </div>
          </div>
        </Show>
      </div>
    </Modal>
  );
}
