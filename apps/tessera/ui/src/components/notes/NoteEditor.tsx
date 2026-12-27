// A note's page: the editor (./editor, CodeMirror with a live page) and
// what goes with it here: links to other notes, pictures (paste, drop, pick,
// or the phone's camera), the menus of pictures and tables, the HTML
// preview, the notes that link here, and on a phone the format bar above
// the keyboard. Loaded as its own chunk the first time a note opens.
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js";
import { render } from "solid-js/web";
import type { NoteInfo } from "../../proto/NoteInfo";
import { onReceivedFiles } from "../../lib/clipboard";
import { readFrom, readingAt } from "../../lib/cmReadAt";
import { linkAddress } from "../../lib/boardUrls";
import { fileDestination, type ReadAt } from "../../lib/workspace";
import { saveBlob } from "../../lib/files";
import { lineFinder, markWord, textFinder } from "../../lib/findText";
import { assetBytes, assetName, assetUrl } from "../../lib/noteAssets";
import { openNote } from "../../lib/notes";
import { findNote, openLinkedNote } from "../../lib/noteView";
import { state } from "../../lib/store";
import { diffText } from "../../lib/textDiff";
import { promptDialog, toastError } from "../../lib/ui";
import { openExternal, touchUi } from "../../lib/util";
import { openViewer } from "../../lib/viewer";
import { when } from "../../lib/when";
import { FindBar, LineBar } from "../FindBar";
import { openMenu, type MenuItem } from "../primitives";
import { Icon, type IconName } from "../icons";
import { PreviewFrame } from "./PreviewFrame";
import { LinkBox } from "./LinkBox";
import { INSERTS, addPictures, askLink, createNoteEditor, headings, unlink, writeLink, type LineKind, type NoteEditor as Editor, type NoteHooks, type NoteLink } from "./editor";
import type { Picture } from "./editor/hooks";
import { movePictureBy, setPicture } from "./editor/pictures";

export interface NoteEditorHandle {
  focus: (where?: "start" | "end") => void;
  /** `replace`: to put other words in the place of what is found. */
  find: (replace?: boolean) => void;
  goToLine: () => void;
  /** Pick a picture to put in (a phone asks: camera or photos). */
  pickPicture: (anchor?: HTMLElement) => void;
  headings: () => { level: number; text: string; pos: number }[];
  goTo: (pos: number) => void;
  /** Tint what was added since `before` (an agent's changes), or stop (null). */
  tint: (before: string | null) => void;
  /** Text from an Undo or Restore here: it can be undone again. */
  replace: (text: string) => void;
  editing: () => boolean;
  /** Where one is reading, and back to it. */
  at: () => ReadAt | undefined;
  show: (at: ReadAt) => void;
}

/** Sizes offered for a picture (its width in the page). */
const SIZES: [string, number | null][] = [
  ["Small", 240],
  ["Medium", 480],
  ["Large", 720],
  ["Full width", null],
];

export default function NoteEditor(props: {
  noteId: string;
  /** The title, drawn by the tile: it stands over the text and scrolls with it. */
  head: HTMLElement;
  /** Up from the text's first line. */
  onLeaveTop: () => void;
  text: string;
  readOnly: boolean;
  /** The tile is on screen. */
  visible: () => boolean;
  /** Notes linking here (null: still asking). */
  backlinks: () => NoteInfo[] | null;
  onChange: (text: string) => void;
  onSave: () => void;
  handle?: (h: NoteEditorHandle) => void;
}) {
  let host!: HTMLDivElement;
  let camera!: HTMLInputElement;
  let gallery!: HTMLInputElement;
  let ed: Editor | undefined;
  const touch = touchUi();
  /** How often it was asked for since it is there. */
  const [finding, setFinding] = createSignal(0);
  const [replacing, setReplacing] = createSignal(false);
  const [lining, setLining] = createSignal(false);
  const find = (replace = false) => {
    if (replace && ed) markWord(ed.view);
    setLining(false);
    setReplacing(replace);
    setFinding(finding() + 1);
  };
  const goToLine = () => {
    setFinding(0);
    setLining(true);
  };
  const [focused, setFocused] = createSignal(false);
  const [kind, setKind] = createSignal<LineKind>("p");
  /** The text as the editor has it (anything else came from outside). */
  let mine = props.text;

  const notesList = createMemo(() =>
    Object.values(state.notes)
      .sort((a, b) => b.updated_at - a.updated_at)
      .map((n) => ({ id: n.id, title: n.title })),
  );

  // ── pictures ───────────────────────────────────────────────────────────
  /**
   * What a picker or the camera gave: read into memory first (on Android a picked file can stop
   * being readable once the input lets go of it), then put in. The value is cleared so choosing
   * again fires `change` again.
   */
  const picked = async (input: HTMLInputElement) => {
    const files = Array.from(input.files ?? []);
    if (!files.length) return;
    const check = fileDestination();
    const read = (f: File) => { check(); return f.arrayBuffer().then((b) => new File([b], f.name, { type: f.type, lastModified: f.lastModified })); };
    let copies: File[];
    try {
      copies = await Promise.all(files.map((f) => read(f).catch(() => new Promise<File>((r) => setTimeout(r, 400)).then(() => read(f)))));
      check();
    } catch (e) {
      toastError(e, "Couldn't read the picture");
      return;
    } finally {
      input.value = "";
    }
    ed?.addPictures(copies);
  };
  const pickPicture = (anchor?: HTMLElement) => {
    if (props.readOnly) return;
    if (!touch) return gallery.click();
    const at = anchor ?? caretAnchor();
    openMenu(
      at,
      [
        { label: "Take photo", icon: "camera", onSelect: () => camera.click() },
        { label: "Photos", icon: "image", onSelect: () => gallery.click() },
      ],
      "top-start",
      { sheet: false },
    );
  };
  const caretAnchor = () => {
    const v = ed?.view;
    const c = v?.coordsAtPos(v.state.selection.main.head);
    return c ? { x: c.left, y: c.bottom } : host;
  };

  /** The picture's markdown again, with `alt` / `width` changed. */
  const rewritePicture = (p: Picture, alt: string, width: number | null) => {
    if (ed) setPicture(ed.view, p.from, p.to, alt, width);
  };
  const pictureMenu = (anchor: HTMLElement, p: Picture) => {
    const name = assetName(p.src);
    const items: MenuItem[] = [];
    if (name || p.src.startsWith("data:")) {
      items.push({
        label: "View",
        icon: "maximize",
        onSelect: () => void (name ? assetUrl(name) : Promise.resolve(p.src)).then((src) => openViewer([{ src, alt: p.alt || "Picture" }])),
      });
    }
    if (!props.readOnly) {
      items.push({ separator: true });
      for (const [label, w] of SIZES) items.push({ label, checked: p.width === w, onSelect: () => rewritePicture(p, p.alt, w) });
      if (p.width !== null && !SIZES.some(([, w]) => w === p.width)) items.push({ label: `Custom (${p.width} px)`, checked: true, disabled: true, onSelect: () => {} });
      // Phones can't drag it (a finger scrolls the page); computers can do both.
      items.push({ separator: true });
      items.push({ label: "Move up", icon: "arrowUp", onSelect: () => ed && movePictureBy(ed.view, p.from, p.to, -1) });
      items.push({ label: "Move down", icon: "arrowDown", onSelect: () => ed && movePictureBy(ed.view, p.from, p.to, 1) });
      items.push({
        label: "Description…",
        icon: "pencil",
        description: p.alt || "What the picture shows (for search, agents and screen readers)",
        onSelect: async () => {
          const alt = await promptDialog({ title: "Describe the picture", value: p.alt, placeholder: "A photo of…", confirmLabel: "Save" });
          if (alt !== null) rewritePicture(p, alt, p.width);
        },
      });
    }
    if (name) {
      items.push({ separator: true });
      items.push({
        label: "Save picture",
        icon: "download",
        onSelect: async () => {
          try {
            const b = await assetBytes(name);
            await saveBlob(`${(p.alt || "picture").replace(/[\\/:*?"<>|]+/g, " ").slice(0, 60)}.${name.split(".")[1]}`, b.type, b);
          } catch (e) {
            toastError(e, "Couldn't save the picture");
          }
        },
      });
    }
    if (!props.readOnly) {
      items.push({
        label: "Remove from note",
        description: "Keeps the image file.",
        icon: "trash",
        danger: true,
        onSelect: () => {
          const v = ed?.view;
          if (!v) return;
          const doc = v.state.doc;
          const line = doc.lineAt(p.from);
          // Alone on its line: the line goes too.
          const whole = line.text.trim() === doc.sliceString(p.from, p.to);
          const from = whole ? line.from : p.from;
          const to = whole ? Math.min(doc.length, line.to + 1) : p.to;
          v.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: "delete.picture" });
          v.focus();
        },
      });
    }
    openMenu(anchor, items, "bottom-start", { class: "ux-know-menu", within: anchor.closest(".pane") });
  };

  // ── links ──────────────────────────────────────────────────────────────
  const openLink = (target: string, anchor: HTMLElement) => {
    const hit = findNote(target);
    if (hit) return void openNote(hit.id);
    openMenu(anchor, [{ label: `Make the note “${target}”`, icon: "note", description: "Nothing is called that yet", onSelect: () => void openLinkedNote(target) }], "bottom-start", { sheet: false });
  };

  /** The link that is asked about: where should it go? */
  const [asking, setAsking] = createSignal<NoteLink>();
  const linkTo = (goes?: Parameters<typeof writeLink>[2]) => {
    const link = asking()!, view = ed!.view;
    setAsking(undefined);
    if (goes) writeLink(view, link.words, goes);
    else if (link.note || link.url) view.dispatch({ selection: { anchor: view.state.selection.main.to } });
    view.focus();
  };
  const linkMenu = (anchor: HTMLElement, link: NoteLink) => {
    const missing = link.note !== undefined && !findNote(link.note);
    openMenu(
      anchor,
      [
        missing
          ? { label: `Make the note “${link.note}”`, icon: "note", description: "Nothing is called that yet", onSelect: () => void openLinkedNote(link.note!) }
          : { label: "Open", icon: link.note ? "note" : "external", onSelect: () => (link.note ? openLink(link.note, anchor) : void openExternal(link.url ?? "")) },
        { label: "Change…", icon: "pencil", onSelect: () => ed && askLink(ed.view, link) },
        ...(link.bare ? [] : [{ label: "Remove link", icon: "x", onSelect: () => { unlink(ed!.view, link); ed!.view.focus(); } } as MenuItem]),
      ],
      "bottom-start",
      { sheet: false },
    );
  };

  const hooks: NoteHooks = {
    get noteId() { return props.noteId; }, // (one begun here gets its real one later)
    notes: notesList,
    resolve: (t) => findNote(t)?.id ?? null,
    openLink,
    openUrl: (url) => void openExternal(url),
    linkMenu,
    askLink: setAsking,
    pictureMenu,
    pickPicture: () => pickPicture(),
    addPictures: (files, at) => ed && addPictures(ed.view, files, at),
    tableMenu: (anchor, items) =>
      openMenu(
        anchor,
        items.map((i) => ({ label: i.label, icon: i.icon as IconName | undefined, danger: i.danger, onSelect: i.run })),
        "bottom-end",
      ),
    preview: (dom, html) => render(() => <PreviewFrame html={html} visible={props.visible} />, dom),
    footer: (dom) => render(() => <Backlinks list={props.backlinks} />, dom),
  };

  onMount(() => {
    // Pictures an Android keyboard inserted (its clipboard, GIFs, stickers) while writing here: the
    // app's activity hands them over as an event of their own (lib/clipboard.ts).
    onCleanup(
      onReceivedFiles((files) => {
        const pics = files.filter((f) => f.type.startsWith("image/"));
        if (!ed || props.readOnly || !pics.length || ed.view.root.activeElement !== ed.view.contentDOM) return false;
        ed.addPictures(pics);
        return true;
      }),
    );
    ed = createNoteEditor({
      parent: host,
      text: props.text,
      readOnly: props.readOnly,
      touch,
      head: props.head,
      onLeaveTop: props.onLeaveTop,
      hooks,
      onChange: (t) => {
        mine = t;
        props.onChange(t);
      },
      onSave: props.onSave,
      onAsk: (what) => (what === "line" ? goToLine() : find(true)),
      onCursor: setKind,
      // Hidden a moment after the text loses the focus, and only if it is still gone (a menu, a
      // picker or Android's selection toolbar can take it for a moment).
      onFocus: (f) => {
        if (f) return setFocused(true);
        setTimeout(() => setFocused(!!ed && ed.view.root.activeElement === ed.view.contentDOM), 250);
      },
    });
    props.handle?.({
      focus: (w) => ed?.focus(w),
      find,
      goToLine,
      pickPicture,
      headings: () => (ed ? headings(ed.view.state.doc.toString()) : []),
      goTo: (pos) => ed?.goTo(pos),
      // After the text from outside is in (it may come in the same step).
      tint: (before) =>
        requestAnimationFrame(() => {
          if (!ed) return;
          if (before === null) return ed.tint(null);
          const out: { from: number; to: number }[] = [];
          let pos = 0;
          for (const r of diffText(before, ed.view.state.doc.toString())) {
            if (r.op === 1) out.push({ from: pos, to: (pos += r.text.length) });
            else if (r.op === 0) pos += r.text.length;
          }
          ed.tint(out);
        }),
      replace: (t) => {
        mine = t;
        ed?.setText(t, true);
      },
      editing: () => !!ed?.view.hasFocus,
      at: () => ed && readingAt(ed.view),
      show: (at) => ed && readFrom(ed.view, at),
    });
  });
  onCleanup(() => ed?.destroy());

  // Text from elsewhere (another device, an agent): the least change, the caret kept.
  createEffect(
    on(
      () => props.text,
      (t) => {
        if (t === mine || !ed) return;
        mine = t;
        ed.setText(t, false);
      },
      { defer: true },
    ),
  );
  createEffect(on(() => props.readOnly, (ro) => ed?.setReadOnly(ro), { defer: true }));
  // Off screen (swiped away, another mosaic): stop writing, so the keyboard goes.
  createEffect(on(props.visible, (v) => !v && ed?.blur(), { defer: true }));
  // Notes made, renamed or removed: links are drawn again (found or not).
  createEffect(
    on(
      () => notesList()
        .map((n) => n.title)
        .join("\n"),
      () => ed?.redraw(),
      { defer: true },
    ),
  );

  const bar = () => focused() && touch && !props.readOnly;
  const tool = (label: string, icon: () => import("solid-js").JSX.Element, run: (el: HTMLElement) => void, on?: () => boolean) => (
    <button
      type="button"
      class="nb-tool"
      aria-label={label}
      data-tool={label}
      aria-pressed={on ? on() : undefined}
      onClick={(e) => {
        run(e.currentTarget);
      }}
    >
      {icon()}
    </button>
  );
  /** The phone's ＋: what `/` offers. */
  const insertMenu = (anchor: HTMLElement) => openMenu(anchor, INSERTS.map((it) => ({ label: it.label, onSelect: () => ed?.insert(it) })), "top-start");

  return (
    <div class="note-ed-wrap">
      <div ref={host} class="note-ed" classList={{ "read-only": props.readOnly }} />
      <Show when={finding() && !!ed}>
        <FindBar tile={host.closest<HTMLElement>(".note-tile")!} label="Find in note" finder={textFinder(ed!.view)} asked={finding()} replace={replacing()} close={() => setFinding(0)} />
      </Show>
      <Show when={lining() && !!ed}>
        <LineBar tile={host.closest<HTMLElement>(".note-tile")!} finder={lineFinder(ed!.view)} close={() => setLining(false)} />
      </Show>
      <Show when={asking()}>
        {(link) => (
          <LinkBox
            at={link().url ?? (link().note ? findNote(link().note!)?.title ?? link().note! : linkAddress(link().words) ? link().words : "")}
            notes={notesList().filter((n) => n.id !== props.noteId && n.title.trim())}
            onPick={linkTo}
            onClose={() => linkTo()}
          />
        )}
      </Show>
      <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => void picked(e.currentTarget)} />
      <input ref={gallery} type="file" accept="image/*" multiple hidden onChange={(e) => void picked(e.currentTarget)} />
      <Show when={bar()}>
        {/* Pressing these never takes the focus (and the keyboard) away from the text. */}
        <div class="nb-tools" role="toolbar" aria-label="Format" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()}>
          <div class="nb-tools-row">
            {tool("Heading", () => <span class="nb-h">{/^h\d$/.test(kind()) ? kind().toUpperCase() : "H"}</span>, () => ed?.run("heading"), () => /^h\d$/.test(kind()))}
            {tool("Bold", () => <b>B</b>, () => ed?.run("bold"))}
            {tool("Italic", () => <i class="nb-i">I</i>, () => ed?.run("italic"))}
            {tool(
              "List",
              () => (
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
                  <path d="M9.5 6.5h10M9.5 12h10M9.5 17.5h10" />
                  <circle cx="4.8" cy="6.5" r="1.1" fill="currentColor" />
                  <circle cx="4.8" cy="12" r="1.1" fill="currentColor" />
                  <circle cx="4.8" cy="17.5" r="1.1" fill="currentColor" />
                </svg>
              ),
              () => ed?.run("bullet"),
              () => kind() === "bullet",
            )}
            {tool("Task", () => <Icon name="listChecks" size={17} />, () => ed?.run("task"), () => kind() === "task")}
            {tool("Picture", () => <Icon name="image" size={17} />, (el) => pickPicture(el))}
            {tool("Undo", () => <Icon name="undo" size={17} />, () => ed?.undo())}
            {tool("Insert", () => <Icon name="plus" size={17} />, (el) => insertMenu(el))}
          </div>
          <button type="button" class="nb-tool done" onClick={() => ed?.blur()}>
            Done
          </button>
        </div>
      </Show>
    </div>
  );
}

/** "Linked from": the notes whose text links here. */
function Backlinks(props: { list: () => NoteInfo[] | null }) {
  return (
    <Show when={props.list()?.length}>
      <div class="note-links">
        <div class="note-links-title">Linked from</div>
        <For each={props.list()!}>
          {(n) => (
            <button type="button" class="note-link" onClick={() => openNote(n.id)}>
              <Icon name="note" size={13} />
              <span class="note-link-title">{n.title}</span>
              <span class="note-link-when">{when(n.updated_at)}</span>
            </button>
          )}
        </For>
      </div>
    </Show>
  );
}
