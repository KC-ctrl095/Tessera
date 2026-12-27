// The notification center, loaded only when opened. On top what still waits for the person, as the list of chats says it:
// that goes with its answer, never by reading or clearing. Then each entry: whose news it is, and what it says.
import { For, Show, createComputed, createMemo, createSignal, on, onMount } from "solid-js";
import type { SessionInfo } from "../proto/SessionInfo";
import type { UserNotification } from "../proto/UserNotification";
import { newsLines, openNews } from "../lib/alerts";
import {
  cancelReminder, clearNotifications, inboxEpoch, inboxItems, inboxOpen, inboxStatus,
  mute, muted, readNotifications, refreshInbox, setInboxOpen, unread,
} from "../lib/notificationInbox";
import { chatState, stateWords } from "../lib/chatState";
import { allNeeds, api, botById } from "../lib/store";
import { openSettings } from "../lib/ui";
import { when } from "../lib/when";
import { sessionLabel } from "./bots";
import { Icon } from "./icons";
import { longPress, Modal, openMenu, type Anchor, type MenuItem } from "./primitives";
import { StateSign, sinceWords } from "./StateLine";
import "../styles/notification-inbox.css";

const failed = (n: UserNotification) => n.kind === "error" || n.alert_reason === "owner_failure";
/** It waits for the person. (A server that names no `who` keeps these when they are answered.) */
const waits = (n: UserNotification) => !!n.who && ["approval", "question", "secret", "sign_in"].includes(n.kind ?? "");
/** …and stands on top, as its chat says it. */
const onTop = (n: UserNotification) => waits(n) && allNeeds().some((i) => i.id === n.session_id);
/** Whose question it is: a bot's chat by both names. */
const asker = (i: SessionInfo) => [i.kind === "chat" && botById(i.bot_id)?.name, sessionLabel(i)].filter(Boolean).join(" · ");
/** The sign its chat has in the list; none once it was read. (What still waits stands on top: a question among the news was answered, or is gone.) */
const sign = (n: UserNotification) => failed(n) ? "stopped" : unread(n) ? "done" : undefined;
const mutable = (n: UserNotification) => !!n.source_key && !n.private && n.alert_reason !== "security" && !["test", "digest"].includes(n.kind ?? "");
/** When it came, or will. */
const time = (n: UserNotification) => when(n.due_at, !n.sent);
const sentence = (s: string) => s && `${s[0].toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? "" : "."}`;

export default function NotificationInbox() {
  const [filter, setFilter] = createSignal<"all" | "unread">("all");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [unfolded, setUnfolded] = createSignal<number>();
  /** What the list has shown. What comes while it is open waits behind "2 new": nothing moves under the finger. */
  const [shown, setShown] = createSignal<ReadonlySet<number | string>>(new Set());
  const items = createMemo(() => inboxItems().filter((n) => !onTop(n)));
  const all = createMemo(() => [...allNeeds(), ...items()]);
  const showAll = () => setShown(new Set(all().map((x) => x.id)));
  createComputed(on(all, (list) => {
    if (!list.some((x) => shown().has(x.id))) showAll();
  }));
  const byId = createMemo(() => new Map(items().map((n) => [n.id, n])));
  /** In the order it was shown in: what is told again moves to the top only when the list is opened anew. */
  const here = createMemo(() => [...shown()].flatMap((id) => byId().get(id as number) ?? []));
  const asks = createMemo(() => allNeeds().filter((i) => shown().has(i.id)));
  const waiting = () => all().length - here().length - asks().length;
  const ids = createMemo(() => here().filter((n) => filter() === "all" || unread(n)).map((n) => n.id));
  /** Reminders still to come, and what came. */
  const later = createMemo(() => ids().filter((id) => !byId().get(id)?.sent)), came = createMemo(() => ids().filter((id) => byId().get(id)?.sent));
  const idsOf = (which: (n: UserNotification) => boolean | undefined) => here().filter(which).map((n) => n.id);
  let content: HTMLDivElement | undefined;
  createComputed((before: (number | string)[] = []) => {
    const next = [...asks().map((i) => i.id), ...ids().map((id) => (byId().get(id)!.sent ? id : -id))], keys = next.map((id) => String(typeof id === "number" ? Math.abs(id) : id));
    // A row above goes (it was answered elsewhere, or its time has come): the first visible one stays where it is.
    // Key rows by revision id so a refresh also preserves focus.
    if (content && before.some((id) => !next.includes(id))) {
      const viewport = content;
      const top = viewport.getBoundingClientRect().top;
      const anchor = Array.from(viewport.querySelectorAll<HTMLElement>("[data-notification]"))
        .find((el) => el.getBoundingClientRect().bottom > top && keys.includes(el.dataset.notification!));
      if (anchor) {
        const y = anchor.getBoundingClientRect().top;
        queueMicrotask(() => {
          if (anchor.isConnected) viewport.scrollTop += anchor.getBoundingClientRect().top - y;
        });
      }
    }
    return next;
  });
  const show = (v: "all" | "unread") => {
    setFilter(v);
    showAll();
    content?.scrollTo(0, 0);
  };
  const act = async (f: () => Promise<void>, wrong: string) => {
    if (busy()) return;
    setBusy(true);
    setError("");
    try { await f(); }
    catch { setError(wrong); }
    finally { setBusy(false); }
  };
  const read = (ids: number[]) => void act(() => readNotifications(ids), "Couldn't mark it as read. Try again.");
  const clear = (ids: number[]) => void act(() => clearNotifications(ids), "Couldn't clear it. Try again.");
  const open = async (n: UserNotification) => {
    if (busy()) return;
    if (n.kind === "update") {
      if (unread(n)) void readNotifications([n.id]).catch(() => {});
      setInboxOpen(false);
      return openSettings("updates");
    }
    // One about no chat says all it has to say here.
    if (!n.session_id) {
      setUnfolded((id) => (id === n.id ? undefined : n.id));
      if (unread(n)) read([n.id]);
      return;
    }
    const epoch = inboxEpoch();
    setBusy(true);
    setError("");
    try {
      // The chat can have been deleted or made private since the list was fetched.
      await api.getSession(n.session_id, Number.MAX_SAFE_INTEGER);
      if (!inboxOpen() || epoch !== inboxEpoch()) return;
      if (unread(n)) void readNotifications([n.id]).catch(() => {});
      setInboxOpen(false);
      openNews(n.session_id);
    } catch (e) {
      const code = (e as { code?: string }).code;
      setError(code === "not_found" || code === "unauthorized"
        ? "That chat isn't here any more: it was deleted, or it's a private chat on another device."
        : "Couldn't open that chat. Check the connection and try again.");
      void refreshInbox();
    } finally { setBusy(false); }
  };
  /** Everything else about one: all of its words where the row cuts them, when and why it came, and what to do with it. */
  const menu = (n: UserNotification, anchor: Anchor) => {
    const { who, says } = newsLines(n);
    const line = content?.querySelector(`[data-notification="${n.id}"] .inbox-says`);
    const off = muted().includes(n.source_key!);
    const items: MenuItem[] = [
      ...(line && line.scrollWidth > line.clientWidth ? [{ heading: says }] : []),
      { heading: [when(n.due_at, true), n.sent && sentence(n.reason ?? "")].filter(Boolean).join(" · ") },
      ...(unread(n) ? [{ label: "Mark read", icon: "check" as const, onSelect: () => read([n.id]) }] : []),
      ...(mutable(n) ? [{ label: off ? "Unmute" : "Mute", icon: off ? "bell" as const : "bellOff" as const, onSelect: () => void act(() => mute(n.source_key!, !off), `Couldn't ${off ? "unmute" : "mute"} “${who}”. Try again.`) }] : []),
      n.sent
        ? { label: "Clear", icon: "x", onSelect: () => clear([n.id]) }
        : { label: "Cancel reminder", icon: "x", onSelect: () => void act(() => cancelReminder(n.id), "Couldn't cancel the reminder. Try again.") },
    ];
    openMenu(anchor, items, anchor instanceof HTMLElement ? "bottom-end" : undefined, { class: "inbox-menu" });
  };
  // Where there is room it hangs under its bell (notification-inbox.css).
  onMount(() => {
    const bell = document.querySelector(".topbar .notification-bell")?.getBoundingClientRect();
    if (!bell) return;
    document.documentElement.style.setProperty("--bell-r", `${window.innerWidth - bell.right}px`);
    document.documentElement.style.setProperty("--bell-b", `${bell.bottom}px`);
  });
  return (
    <Modal title="Notifications" class="notification-inbox" size="md" onClose={() => setInboxOpen(false)}>
      <div class="inbox-toolbar">
        <For each={[["all", "All"], ["unread", "Unread"]] as const}>{([id, label]) =>
          <button type="button" class="inbox-tab" aria-pressed={filter() === id} onClick={() => show(id)}>{label}</button>
        }</For>
        <button type="button" class="inbox-read-all" disabled={busy() || !idsOf(unread).length} onClick={() => read(idsOf(unread))}>Mark all read</button>
        <button type="button" class="inbox-clear" disabled={busy() || !idsOf((n) => n.sent && n.seen).length} onClick={() => clear(idsOf((n) => n.sent && n.seen))}>Clear read</button>
      </div>
      <div class="inbox-body">
        <Show when={waiting()}><button type="button" class="inbox-new" onClick={() => show(filter())}><Icon name="arrowUp" size={14} />{waiting()} new</button></Show>
        <div class="inbox-content" ref={content}>
          <Show when={asks().length}>
            <h3 class="inbox-sub">Needs you</h3>
            <ul class="inbox-list">
              <For each={asks()}>{(i) => {
                const now = createMemo(() => chatState(i.id));
                return (
                  <li class="waits unread" data-notification={i.id}>
                    <button type="button" class="inbox-item" aria-label={[asker(i), stateWords(now()), sinceWords(now())].filter(Boolean).join(", ")} onClick={() => { setInboxOpen(false); openNews(i.id); }}>
                      <span class="inbox-icon"><StateSign of="needs" /></span>
                      <span class="inbox-text">
                        <span class="inbox-head"><strong>{asker(i)}</strong><time>{sinceWords(now())}</time></span>
                        <span class="inbox-says">{[now()?.words, now()?.more].filter(Boolean).join(" ")}</span>
                      </span>
                    </button>
                  </li>
                );
              }}</For>
            </ul>
          </Show>
          <Show when={inboxStatus() === "loading"}><p class="inbox-empty" role="status">Loading…</p></Show>
          <Show when={inboxStatus() === "unsupported"}><p class="inbox-empty" role="status">Update your Tessera server to see past notifications here.</p></Show>
          <Show when={inboxStatus() === "error"}>
            <div class="inbox-empty" role="status">
              <p>Couldn't load notifications. Check the connection and try again.</p>
              <button type="button" class="btn" onClick={() => void refreshInbox()}>Try again</button>
            </div>
          </Show>
          <Show when={inboxStatus() === "ready"}>
            <Show when={!ids().length && !asks().length}><p class="inbox-empty">{filter() === "unread" ? "Nothing new" : "Nothing yet"}</p></Show>
            <For each={[later, came]}>{(ids) => <Show when={ids().length}>
              <Show when={asks().length || later().length}><h3 class="inbox-sub">{ids === later ? "Later" : "Earlier"}</h3></Show>
              <ul class="inbox-list">
                <For each={ids()}>{(id) => {
                  const n = createMemo((before: UserNotification) => byId().get(id) ?? before, byId().get(id)!);
                  // (That it is finished says the sign.)
                  const says = createMemo(() => { const { who, says } = newsLines(n()); return { who, says: says.replace(/^Finished: /, "") }; });
                  const hold = longPress((x, y) => menu(n(), { x, y }));
                  return (
                    <li data-notification={id} data-kind={n().kind || "message"} classList={{ unread: unread(n()), failed: failed(n()), unfolded: unfolded() === id }}
                      onContextMenu={(e) => { e.preventDefault(); menu(n(), { x: e.clientX, y: e.clientY }); }} {...hold}>
                      <button type="button" class="inbox-item" aria-expanded={n().session_id || n().kind === "update" ? undefined : unfolded() === id} onClick={() => void open(n())}
                        aria-label={`${says().who}: ${says().says}, ${time(n())}${unread(n()) ? ", unread" : ""}`}>
                        <span class="inbox-icon"><StateSign of={sign(n())} /></span>
                        <span class="inbox-text">
                          <span class="inbox-head">
                            <strong>{says().who}</strong>
                            <Show when={(n().repeat_count ?? 1) > 1}><span class="inbox-times">×{n().repeat_count}</span></Show>
                            <Show when={mutable(n()) && muted().includes(n().source_key!)}><Icon name="bellOff" size={13} class="inbox-muted" /></Show>
                            <time dateTime={new Date(n().due_at).toISOString()}>{time(n())}</time>
                          </span>
                          <span class="inbox-says">{says().says}</span>
                        </span>
                      </button>
                      <button type="button" class="inbox-more" aria-label={`Options for ${says().who}`} aria-haspopup="menu" onClick={(e) => menu(n(), e.currentTarget)}><Icon name="more" size={16} /></button>
                    </li>
                  );
                }}</For>
              </ul>
            </Show>}</For>
          </Show>
        </div>
        <Show when={error()}><p class="inbox-error" role="alert">{error()}</p></Show>
      </div>
    </Modal>
  );
}
