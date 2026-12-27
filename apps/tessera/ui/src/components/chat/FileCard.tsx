// A downloadable file in the chat: shared by an agent, downloaded in a web
// view, or one the user attached. One tap on Save puts it on this
// device (a phone: Downloads; a computer: where you pick), then opens it. A
// tap on its name opens it where Settings says (a text file: a tile by
// default; a picture: the picture viewer); its ⋯ menu (or a right-click, or
// a long press) offers every way (components/files/fileMenu.ts).
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { OPEN_LABEL, defaultOpen, isPictureFile, isTextLike, openFile, openWithApp, sharedViewFile, viewPicture } from "../../lib/fileOpen";
import { dismissWebDownload, downloads, fileMeta, filesKnown, openSaved, placed, rejoinSaves, uploadFile, webDownloads, type SharedFile } from "../../lib/files";
import { TINY, aloneShape, toldSize, type AttachedFile, type OwnImage } from "../../lib/images";
import { savingLine } from "../../lib/mediaFacts";
import { mediaKind } from "../../lib/mediaFrame";
import { isDesktopApp } from "../../lib/native";
import { pictureSize } from "../../lib/pictureSize";
import type { SessionInfo } from "../../proto/SessionInfo";
import { state, type SessionState } from "../../lib/store";
import { toldOf, watchRow } from "../../lib/toldPicture";
import { argsObject } from "../../lib/tools";
import { basename, isTauri } from "../../lib/util";
import { fileMenuItems, openFileMenu } from "../files/fileMenu";
import { Icon, Tessellate } from "../icons";
import { longPress, type Anchor } from "../primitives";
import { SaveButton } from "./MediaLine";
import { FileIcon } from "../files/FileIcon";
import { SharedMedia } from "./SharedMedia";
import { ToldImage, ToolPicture } from "./ToldImage";
import { ToolCard, toolView } from "./ToolCard";

export { NoteCallCard, NoteOpenButton } from "./NoteCard";
export { ScheduleCard } from "./ScheduleCard";
export { ToolPicture };

/** `note`: why it is a card and not seen in place. `text`: what is in it, when the chat has that. */
export function FileCard(props: { file: SharedFile; text?: string; compact?: boolean; note?: string; onDismiss?: () => void }) {
  onMount(rejoinSaves);
  const f = () => props.file;
  // A private chat's file: its text is never kept on this device.
  const vf = () => ({ ...sharedViewFile(f()), ...(props.text !== undefined ? { text: props.text } : {}), ...(f().session_id && state.sessions[f().session_id!]?.info.private ? { private: true } : {}) });
  /** What a tap on the name does: open it (text, pictures), else nothing (Save is beside it). */
  const opens = () => isPictureFile(vf()) || defaultOpen(vf()) !== null;
  const open = () => {
    // A long press opened its menu: that tap was for the menu.
    if (document.querySelector(".menu-pop")) return;
    void (isPictureFile(vf()) ? viewPicture(vf()) : openFile(vf()));
  };
  // Save stands beside it: the menu holds the rest, and is there when there is a rest.
  const more = () => isTextLike(vf()) || fileMenuItems(vf(), null).length > 0;
  const menu = (anchor: Anchor) => { if (more()) openFileMenu(anchor, vf(), null); };
  const press = longPress((x, y) => menu({ x, y }));
  const d = () => downloads[f().id];
  const pct = () => {
    const s = d();
    return s && s.size > 0 ? Math.min(100, Math.round((s.received / s.size) * 100)) : 0;
  };
  const saved = () => d()?.phase === "saved";
  const busy = () => d()?.phase === "downloading";
  const where = () => (saved() ? placed(d()!.place) : null);
  return (
    <div
      class="shared-file"
      classList={{ compact: !!props.compact, saved: saved(), busy: busy() }}
      data-file={f().id}
      {...press}
      onContextMenu={(e) => {
        e.preventDefault();
        menu({ x: e.clientX, y: e.clientY });
      }}
    >
      <Dynamic
        component={opens() ? "button" : "span"}
        {...(opens() ? { type: "button", "aria-label": `Open ${f().name}`, title: isPictureFile(vf()) ? "View" : OPEN_LABEL[defaultOpen(vf())!], onClick: open } : {})}
        class="shared-file-main"
        classList={{ opens: opens() }}
      >
        <span class="shared-file-icon">
          <FileIcon name={f().name} size={18} />
        </span>
        <span class="shared-file-text">
          <span class="shared-file-name" title={f().name}>
            {f().name}
          </span>
          <span class="shared-file-meta" classList={{ wrong: d()?.phase === "error" }} role={d() ? "status" : undefined}>
            {where() ?? (busy() ? savingLine(d()!) : d()?.phase === "error" ? d()!.error : [props.note, fileMeta(f())].filter(Boolean).join(" · "))}
          </span>
        </span>
      </Dynamic>
      <span class="shared-file-actions">
        <Show when={saved() && isDesktopApp && d()?.location}>
          <button type="button" class="icon-btn shared-file-more" aria-label="Show in folder" data-tip="Show in folder" onClick={() => void openSaved(f(), true)}>
            <Icon name="folder" size={15} />
          </button>
        </Show>
        <Show when={more()}>
          <button type="button" class="icon-btn shared-file-more" aria-label={`More for ${f().name}`} aria-haspopup="menu" data-tip="More" onClick={(e) => menu(e.currentTarget)}>
            <Icon name="more" size={15} />
          </button>
        </Show>
        <Show when={props.note && isTauri && !saved() && !busy()}>
          <button type="button" class="btn btn-sm" aria-label={`Open ${f().name}`} onClick={() => void openWithApp(vf())}>
            <Icon name="external" size={14} />
            <span>Open</span>
          </button>
        </Show>
        {/* The last one, here as on a note's card and under a video: down a chat they stand in one column. */}
        <SaveButton file={f()} class="shared-file-get" />
        <Show when={props.onDismiss}>
          <button type="button" class="icon-btn shared-file-x" aria-label="Dismiss" onClick={() => props.onDismiss?.()}>
            <Icon name="x" size={13} />
          </button>
        </Show>
      </span>
      <Show when={busy()}>
        <span class="shared-file-bar" style={{ transform: `scaleX(${pct() / 100})` }} />
      </Show>
    </div>
  );
}

/** At most this many pictures of one message are shown in it: the last says how many more there are. */
const PICTURES = 4;

/** The pictures of a message of mine as one block: one alone in its own shape, more side by side (chat.css). A press opens the viewer, with all of them (lib/viewer.ts). */
export function OwnPictures(props: { images: OwnImage[] }) {
  let box!: HTMLDivElement;
  const n = () => props.images.length;
  const sizeOf = ({ src, part }: OwnImage) => (src ? pictureSize(src) : toldSize(part));
  const [size, setSize] = createSignal(n() === 1 ? sizeOf(props.images[0]) : undefined);
  const [near, setNear] = createSignal(false);
  createEffect(() => { if (props.images.some((i) => !i.src)) onCleanup(watchRow(box, setNear)); });
  return (
    <div ref={box} class="bubble-images" data-n={n()} style={n() === 1 ? aloneShape(size()) : undefined}>
      <For each={props.images}>{(img, i) => {
        const drawn = {
          alt: img.name ?? "Attached image", "data-name": img.name,
          onLoad: ({ currentTarget: el }: { currentTarget: HTMLImageElement }) => { const { naturalWidth: w, naturalHeight: h } = el; el.classList.toggle("tiny", Math.max(w, h) <= TINY); setSize([w, h]); },
        };
        return (
          <button type="button" class="bubble-img" aria-label="View image" data-more={i() === PICTURES - 1 && n() > PICTURES ? n() - i() : undefined}>
            {img.src ? <img src={img.src} loading="lazy" decoding="async" {...drawn} /> : <ToldImage at={toldOf(img.part)!} near={near() && i() < PICTURES} {...drawn} />}
          </button>
        );
      }}</For>
    </div>
  );
}

/**
 * A file the user sent, drawn like the agent's: seen or heard in place, or its card. Where no copy is kept (a private
 * chat, an old one cleaned up) its card opens what the chat has of it.
 */
export function OwnFile(props: { file: AttachedFile; chat?: SessionInfo; slot: () => JSX.Element }) {
  const f = () => props.file;
  const id = () => (props.file.path ? props.chat?.id : undefined);
  // (Under the name I gave it: on the server a second one of the same name has a number.)
  const shared = createMemo(() => { const s = uploadFile(id(), f().path); return s && { ...s, name: f().name }; });
  // Whether there is a copy is asked for once the message was read. A picture or a video keeps its frame until then,
  // a card says what the message says of the file: it never stands there empty.
  const waits = () => !!id() && !filesKnown(id()!) && !!mediaKind({ name: f().name, mime: "" });
  const vf = () => ({ name: f().name, text: f().text, sessionId: props.chat?.id, ...(props.chat?.private ? { private: true } : {}) });
  const opens = () => f().text !== undefined;
  return (
    <Show when={shared()} fallback={
      <Show when={!waits()} fallback={props.slot()}>
        <div class="shared-file">
          <Dynamic component={opens() ? "button" : "span"} class="shared-file-main" classList={{ opens: opens() }}
            {...(opens() ? { type: "button", "aria-label": `Open ${f().name}`, onClick: () => void openFile(vf()) } : {})}>
            <span class="shared-file-icon"><FileIcon name={f().name} size={18} /></span>
            <span class="shared-file-text">
              <span class="shared-file-name" title={f().name}>{f().name}</span>
              <span class="shared-file-meta">{f().size}</span>
            </span>
          </Dynamic>
        </div>
      </Show>
    }>
      {(s) => (
        <Show when={mediaKind(s())} fallback={<FileCard file={s()} text={f().text} />}>
          {(kind) => <SharedMedia file={s()} kind={kind()} private={props.chat?.private} fallback={(note) => <FileCard file={s()} note={note} />} />}
        </Show>
      )}
    </Show>
  );
}

/** The file details a `share_file` result carries. */
export function sharedOf(details: unknown): SharedFile | null {
  const f = (details as { file?: SharedFile } | null | undefined)?.file;
  return f && typeof f.id === "string" && typeof f.name === "string" ? f : null;
}

/**
 * A call that shared a file, in the transcript: a picture, a video or a recording to
 * see or hear in place, else the file's card (never folded into a steps group), a quiet
 * placeholder while it is copied, and the usual tool card when it was refused.
 */
export function SharedFileCall(props: { session: SessionState; callId: string; args: unknown }) {
  const result = () => props.session.results[props.callId];
  const file = createMemo(() => sharedOf(result()?.details));
  const path = () => {
    const p = argsObject(props.args)?.path;
    return typeof p === "string" ? basename(p) : "file";
  };
  return (
    <Show
      when={file()}
      fallback={
        <Show
          when={result()}
          fallback={
            <div class="shared-file busy tool-file" aria-busy="true">
              <span class="shared-file-icon">
                <Tessellate size={16} />
              </span>
              <span class="shared-file-text">
                <span class="shared-file-name">{path()}</span>
                <span class="shared-file-meta">Getting the file ready…</span>
              </span>
            </div>
          }
        >
          <ToolCard view={toolView(props.session, props.callId, "share_file", props.args)} session={props.session} />
        </Show>
      }
    >
      {(f) => (
        <div class="tool-file">
          <Show when={mediaKind(f())} fallback={<FileCard file={f()} />}>
            {(kind) => <SharedMedia file={f()} kind={kind()} private={props.session.info.private} fallback={(note) => <FileCard file={f()} note={note} />} />}
          </Show>
        </div>
      )}
    </Show>
  );
}

/**
 * What the server's browser downloaded in this web view, as a slim bar
 * between the address bar and the page: save it here with one tap.
 */
export function WebDownloads(props: { boardId: string }) {
  const list = () => webDownloads[props.boardId] ?? [];
  return (
    <Show when={list().length}>
      <div class="wv-downloads" aria-label="Downloads">
        <For each={list()}>{(f) => <FileCard file={f} compact onDismiss={() => dismissWebDownload(props.boardId, f.id)} />}</For>
      </div>
    </Show>
  );
}
