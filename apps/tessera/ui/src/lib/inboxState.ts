// What the first screen needs of the notification center (the bell and its count). The rest
// (fetching, reading, clearing, following events) loads after the app starts: notificationInbox.ts.
// Never saved here: a sign-out or another server clears it.
import { createMemo, createSignal } from "solid-js";
import type { SessionInfo } from "../proto/SessionInfo";
import type { UserNotification } from "../proto/UserNotification";
import { onScreen } from "./workspace";

export const [inboxItems, setInboxItems] = createSignal<UserNotification[]>([]);
export const [inboxOpen, setInboxOpen] = createSignal(false);
export const [inboxStatus, setInboxStatus] = createSignal<"loading" | "ready" | "unsupported" | "error">("loading");
/** The chats, bots and schedules (`source_key`) that alert nobody. */
export const [muted, setMuted] = createSignal<readonly string[]>([]);
export const unread = (n: UserNotification) => n.sent && !n.seen;
/** Something a chat said that the person hasn't seen on any device. */
export const isNews = (n: UserNotification) => unread(n) && ["", "finished", "error"].includes(n.kind ?? "");
/** Its chat is on the screen now. A security alert has to be opened. */
export const hasScreen = (n: UserNotification) => !!n.session_id && n.alert_reason !== "security" && onScreen(n.session_id);
/** News to be seen in a moment (notificationPresence.ts). */
export const inView = (n: UserNotification) => isNews(n) && hasScreen(n);
export const inboxUnread = createMemo(() => inboxItems().filter((n) => unread(n) && !inView(n)).length);
const news = createMemo(() => new Set(inboxItems().filter(isNews).map((n) => n.session_id)));
/** An answer waits in this chat that the person hasn't opened on any device. */
export const unseenChat = (id: string) => news().has(id);
/** The turns (their chat, and when they ended) somebody was in the chat for: at once here, a moment later on every device. */
const [looked, setLooked] = createSignal<ReadonlySet<string>>(new Set());
const turnOf = (i: SessionInfo) => i.id + i.now?.done?.at;
export const seenHere = (i: SessionInfo) => looked().has(turnOf(i));
export const lookedAt = (i: SessionInfo) => setLooked((all) => all.has(turnOf(i)) ? all : new Set([...all, turnOf(i)]));
let generation = 0;
/** Changes with every reset: a reply from before one is dropped. */
export const inboxEpoch = () => generation;

/** Signed out, or another server: nothing of it stays. */
export function resetInbox() {
  generation++;
  setInboxOpen(false);
  setInboxItems([]);
  setMuted([]);
  setLooked(new Set<string>());
  setInboxStatus("loading");
}
