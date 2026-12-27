// What another app shared, and the chats it can go into (Android's Share menu, lib/share.ts).
import { For, Show, createEffect, createMemo, createSignal, onMount, type JSX } from "solid-js";
import { render } from "solid-js/web";
import type { SessionInfo } from "../proto/SessionInfo";
import { dayGroup, listOrder } from "../lib/chatList";
import { humanBytes } from "../lib/images";
import { showTiles } from "../lib/phoneAssistant";
import { isPicture, openShare, type Share, type Shared } from "../lib/share";
import { botById, state } from "../lib/store";
import { setInboxOpen } from "../lib/inboxState";
import { toastError } from "../lib/ui";
import { startOfToday } from "../lib/util";
import { focusComposer, newChat, openSession, workspace } from "../lib/workspace";
import { BotAvatar, sessionLabel } from "./bots";
import { FileIcon } from "./files/FileIcon";
import { Icon } from "./icons";
import { Modal, anyModalOpen } from "./primitives";
import { WindowedRows } from "./WindowedRows";
import "../styles/sidebar.css";
import "../styles/share.css";

/** Closes the view while it is open. */
let closeOpen: (() => void) | undefined;

/** A newer share takes the place of one that still waits for a chat. */
export function showShare(shared: Shared) {
  closeOpen?.();
  const share = openShare(shared);
  if (share.empty()) return; // It says why.
  setInboxOpen(false); // The only view that would lie over this one.
  const unmount = render(() => <ShareView share={share} hide={hide} close={close} pick={pick} />, document.createElement("div"));
  closeOpen = close;
  function hide() {
    closeOpen = undefined;
    unmount();
  }
  function close() {
    hide();
    share.drop();
  }
  function pick(chat: string | null) {
    hide();
    showTiles();
    // As from the sidebar.
    const opts = { newPane: workspace.mode() !== "mobile" };
    const pane = chat ? openSession(chat, opts) : newChat(opts);
    if (!pane) return share.drop();
    share.addTo(pane).catch((e) => toastError(e, "Could not attach file"));
    if (!anyModalOpen()) focusComposer(pane);
  }
}

/** A heading's height in the sidebar. */
const LABEL_H = 32;

function ShareView(props: { share: Share; hide: () => void; close: () => void; pick: (chat: string | null) => void }) {
  const [query, setQuery] = createSignal("");
  const [rowH, setRowH] = createSignal(44);
  let list!: HTMLDivElement;
  onMount(() => setRowH(parseFloat(getComputedStyle(list).getPropertyValue("--row-h")) || 44));
  // No file could be read: a message says so.
  createEffect(() => props.share.empty() && props.hide());

  // A chat at work moves up the sidebar. Here it keeps its place, under the finger about to pick it.
  const since = new Map<string, number>();
  const at = (s: SessionInfo) => since.get(s.id) ?? (since.set(s.id, s.updated_at), s.updated_at);
  const chats = createMemo(() =>
    Object.values(state.sessions)
      .map((s) => s.info)
      .filter((s) => s.kind === "chat" && !s.archived && !s.private && !s.internal)
      .sort((a, b) => (a.pinned || b.pinned ? listOrder(a, b) : at(b) - at(a))),
  );
  /** Headings (`#…`, as in the sidebar) and the chats' ids, which stay the same rows whatever happens in the chats. */
  const rows = createMemo(() => {
    const q = query().trim().toLowerCase(), out: string[] = [], today = startOfToday();
    for (const s of chats()) {
      const bot = botById(s.bot_id), label = `#${s.pinned ? "Pinned" : dayGroup(at(s), today).label}`;
      if (q && ![sessionLabel(s), bot?.name, bot?.handle].some((t) => t?.toLowerCase().includes(q))) continue;
      if (!out.includes(label)) out.push(label);
      out.push(s.id);
    }
    return out;
  });

  const Row = (p: { lead?: JSX.Element; title: string; pick: () => void }) => (
    <li class="srow">
      <button type="button" class="srow-main" onClick={p.pick}>
        <Show when={p.lead}>
          <span class="srow-lead">{p.lead}</span>
        </Show>
        <span class="srow-title">{p.title}</span>
      </button>
    </li>
  );
  const ChatRow = (p: { id: string }) => {
    const info = () => state.sessions[p.id]?.info;
    const bot = () => botById(info()?.bot_id);
    return (
      <Row
        lead={bot() ? <BotAvatar bot={bot()} size={18} /> : info()?.parent_id && <Icon name="fork" size={14} />}
        title={info() ? sessionLabel(info()) : ""}
        pick={() => props.pick(p.id)}
      />
    );
  };

  const File = (p: { file: Share["files"][number] }) => {
    const [broken, setBroken] = createSignal(false);
    return (
      <Show
        when={isPicture(p.file.type) && !broken()}
        fallback={
          <div class="file-chip pending" title={p.file.name}>
            <FileIcon name={p.file.name} />
            <div class="file-chip-info">
              <span class="file-chip-name">{p.file.name}</span>
              <Show when={p.file.size}>
                <span class="file-chip-size">{humanBytes(p.file.size)}</span>
              </Show>
            </div>
          </div>
        }
      >
        <div class="attachment" title={p.file.name}>
          <Show when={p.file.preview}>
            <img src={p.file.preview} alt={p.file.name} onError={() => setBroken(true)} />
          </Show>
        </div>
      </Show>
    );
  };

  return (
    <Modal onClose={props.close} title="Add to chat" size="lg" class="share-view" initialFocus=".share-chats">
      <Show when={props.share.files.some((f) => !f.gone)}>
        <div class="attachments" role="group" aria-label="Shared files">
          <For each={props.share.files}>{(f) => <Show when={!f.gone}><File file={f} /></Show>}</For>
        </div>
      </Show>
      <Show when={props.share.text}>
        <p class="share-text" dir="auto">{props.share.text.trim().slice(0, 600)}</p>
      </Show>
      <label class="sb-search">
        <Icon name="search" size={15} />
        <input type="search" placeholder="Search chats" aria-label="Search chats" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        <Show when={query()}>
          <button type="button" class="icon-btn sm" aria-label="Clear search" onClick={() => setQuery("")}>
            <Icon name="x" size={13} />
          </button>
        </Show>
      </label>
      <div class="share-chats" ref={list} tabIndex={-1}>
        <ul class="srows">
          <Row lead={<Icon name="compose" size={16} />} title="New chat" pick={() => props.pick(null)} />
        </ul>
        <WindowedRows items={rows()} scroller={() => list} height={(r) => (r[0] === "#" ? LABEL_H : rowH())}>
          {(r) => (r[0] === "#" ? <li class="sb-sub vsub" role="presentation">{r.slice(1)}</li> : <ChatRow id={r} />)}
        </WindowedRows>
        <Show when={query().trim() && !rows().length}>
          <p class="sb-empty">Nothing matches “{query().trim()}”.</p>
        </Show>
      </div>
    </Modal>
  );
}
