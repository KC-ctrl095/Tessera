// The notification center: everything that notified the user (agents' messages, scheduled runs,
// approvals that waited, helpers' reports, chats that finished, machines), kept by the server.
// (Its state for the bell is in inboxState.ts.)
import { createEffect, createRoot } from "solid-js";
import type { NotificationPolicy } from "../proto/NotificationPolicy";
import type { UserNotification } from "../proto/UserNotification";
import { backend } from "./backend";
import { inboxEpoch, inboxStatus, inboxUnread, muted, setInboxItems, setInboxStatus, setMuted } from "./inboxState";
import { chatState } from "./chatState";
import { allNeeds, call, onBootstrapped, onSessionRemoved, state } from "./store";
import { toast, toastError } from "./ui";
import { isTauri } from "./util";
import { onScreen, paneShowing, workspace } from "./workspace";

export * from "./inboxState";

let revision = 0;
let watching = false;
let timer: ReturnType<typeof setTimeout> | undefined;

export async function refreshInbox() {
  if (!state.ready || state.conn.state !== "connected") return;
  void refreshMuted();
  const gen = inboxEpoch();
  const rev = ++revision;
  try {
    const list = await call<UserNotification[]>({ method: "list_notification_inbox" });
    if (gen !== inboxEpoch() || rev !== revision) return;
    setInboxItems(list);
    setInboxStatus("ready");
  } catch (e) {
    if (gen !== inboxEpoch() || rev !== revision) return;
    // No fallback to `list_notifications`: an older server can't promise who sees what here.
    // Its system notifications and toasts still work.
    const err = e as { code?: string; message?: string };
    const unsupported = err.code === "bad_request" && /unknown variant|unknown method|invalid request/i.test(err.message ?? String(e));
    if (unsupported) setInboxItems([]);
    setInboxStatus(unsupported ? "unsupported" : "error");
  }
}

export async function readNotifications(ids: number[]) {
  if (!ids.length) return;
  const gen = inboxEpoch();
  revision++; // lists already on their way can't undo this
  await call({ method: "seen_notifications", params: { ids } });
  if (gen !== inboxEpoch()) return;
  // A list begun during the mutation may contain newer activity. Do not
  // invalidate it at reply time: patch only these observed revision IDs,
  // then request a final authoritative snapshot after the mutation.
  setInboxItems((list) => list.map((n) => (ids.includes(n.id) && n.sent ? { ...n, seen: true } : n)));
  void refreshInbox();
}

/** Forget these (sent ones; a reminder still to come is cancelled instead). */
export async function clearNotifications(ids: number[]) {
  if (!ids.length) return;
  const gen = inboxEpoch();
  revision++;
  await call({ method: "clear_notifications", params: { ids } });
  if (gen !== inboxEpoch()) return;
  setInboxItems((list) => list.filter((n) => !ids.includes(n.id)));
  void refreshInbox();
}

/** What is muted altogether, chosen here or on another device. */
async function refreshMuted() {
  const gen = inboxEpoch();
  // (A server from before it has no such choice.)
  const policy = await call<NotificationPolicy>({ method: "get_notification_policy" }).catch(() => undefined);
  if (policy && gen === inboxEpoch()) setMuted(policy.sources.filter((r) => r.level === "silent" && r.kind == null).map((r) => r.key));
}

/** Nothing of this chat, bot or schedule alerts any device until it is unmuted. What it says stays in the list. */
export async function mute(key: string, on: boolean) {
  await call({ method: "set_notification_source", params: { key, level: on ? "silent" : null } });
  setMuted((all) => [...all.filter((k) => k !== key), ...(on ? [key] : [])]);
}

/** From a chat's own menu, where nothing else shows that it worked. */
export async function toggleMute(chat: { id: string; title: string }) {
  const on = !muted().includes(chat.id);
  try { await mute(chat.id, on); }
  catch (e) { return toastError(e, on ? "Couldn't mute it" : "Couldn't unmute it"); }
  toast({ level: "info", message: `“${chat.title || "Untitled chat"}” ${on ? "is muted" : "can alert you again"}`, action: { label: "Undo", run: () => void toggleMute(chat) } });
}

export function watchInbox() {
  if (watching) return;
  watching = true;
  // A folded phone's way to the bell and to the chats (the sidebar button on each tile) has a dot while something is
  // unread, or another chat waits for the person: not the one on the screen, that says so itself. Wider screens have the
  // bell in the top bar, and there a mosaic's tab speaks for the chats in it: the way to the list only for the others.
  const mark = (name: string, on: () => boolean) => createEffect(() => document.documentElement.classList.toggle(name, on()));
  createRoot(() => {
    mark("inbox-news", () => inboxUnread() > 0);
    mark("others-wait", () => allNeeds().some((i) => !(workspace.mode() === "mobile" ? onScreen : paneShowing)(i.id) && chatState(i.id)?.kind === "needs"));
  });
  onBootstrapped((again) => again || void refreshInbox()); // (After lost events it is asked for below.)
  onSessionRemoved((id) => setInboxItems((list) => list.filter((n) => n.session_id !== id)));
  backend.onStatus((s) => {
    if (s.state === "connected" && !isTauri) {
      // The browser also understands typed alerts. Native shells negotiate
      // themselves so their legacy fallback stays single-owner.
      void backend.call({ method: "negotiate_notifications" }).catch(() => {});
    }
    // Without a connection the bell keeps what it had. The next sync brings the rest.
    if (s.state !== "connected") clearTimeout(timer);
  });
  backend.onEvent((e) => {
    if (e.type !== "notifications_seen" && e.type !== "notification" && e.type !== "resync") return;
    if (inboxStatus() === "unsupported") return;
    // Ask again rather than keep what was broadcast: the server decides what this login sees.
    clearTimeout(timer);
    timer = setTimeout(() => void refreshInbox(), 120);
  });
  // Started after the first sync: catch up now.
  if (state.ready) void refreshInbox();
}

/** Cancel a future reminder, rather than marking it read or clearing history. */
export async function cancelReminder(id: number) {
  const gen = inboxEpoch();
  revision++;
  await call({ method: "cancel_notification", params: { id } });
  if (gen !== inboxEpoch()) return;
  setInboxItems((list) => list.filter((n) => n.id !== id));
  if (inboxStatus() !== "unsupported") void refreshInbox();
}

const KIND_LABEL: Record<string, string> = {
  finished: "Finished", error: "Failed", job: "Scheduled work", approval: "Approvals", secret: "Passwords",
  question: "Questions", sign_in: "Sign-ins", helper: "Helpers", machine: "Computers",
  system: "Tessera", digest: "Summary", reminder: "Reminders", progress: "Progress",
};
/** What a choice for one kind of news only is about (older apps made those). */
export const notificationKind = (kind: string) => KIND_LABEL[kind] ?? "Messages";
