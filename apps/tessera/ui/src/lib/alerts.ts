// Messages agents send the user (`notify`), while the app is open.
//
// The shell (desktop, Android) shows a system notification when the app
// isn't in front; in front, a toast here does instead. A browser shows a
// system notification while its tab is hidden, if the user allowed them
// (Settings → Notifications), and a toast otherwise. Opening the chat marks
// its messages seen on every device.
import { isCheckAck } from "./completion";
import { claudeLimitText } from "./claude-limit";
import type { UserNotification } from "../proto/UserNotification";
import { backend } from "./backend";
import { hasScreen, inboxOpen } from "./inboxState";
import { focusTile } from "./needs";
import { call, needsYou } from "./store";
import { dismissToast, toast, toasts } from "./ui";
import { isTauri, lsGet } from "./util";
import { openSession } from "./workspace";

export const BROWSER_KEY = "tessera.browserNotifications";

/** This browser shows system notifications (the user turned it on and allowed it: settings/NotificationsTab.tsx). */
export function browserNotificationsOn(): boolean {
  return !isTauri && "Notification" in window && Notification.permission === "granted" && lsGet(BROWSER_KEY, false);
}

/** Its two lines: whose news it is, and what it wants or says. (Servers from before them say it otherwise.) */
export function newsLines(n: UserNotification) {
  return { who: n.who || n.from || n.title, says: claudeLimitText(n.says || n.body || (n.from && n.title) || "New activity") };
}

/** To the chat it is about. Where that waits for the person, the card is in view and has the keys. */
export function openNews(sessionId: string) {
  const pane = openSession(sessionId);
  if (needsYou(sessionId)) focusTile(pane);
}

function show(n: UserNotification) {
  if (n.quiet || isCheckAck(n.body) || isCheckAck(n.title)) return;
  const { who, says } = newsLines(n);
  const open = n.session_id ? () => openNews(n.session_id!) : undefined;
  // What stands on the screen needs no notice. A window in the background may still be "visible": only
  // the one in front counts.
  if (document.visibilityState === "visible" && document.hasFocus() && (inboxOpen() || hasScreen(n))) return;
  const key = n.source_key || n.session_id || `n${n.id}`;
  dropShown((id, s) => id !== n.id && (s === n.session_id && !!s));
  for (const [id, old] of shown) {
    if (old.key === key) { dismissToast(old.toast); shown.delete(id); }
  }
  for (const [id, old] of systemShown) {
    if (old.key === key) { old.notification.close(); systemShown.delete(id); }
  }
  if ((browserNotificationsOn() && document.visibilityState !== "visible") || (!isTauri && n.kind === "test" && "Notification" in window && Notification.permission === "granted")) {
    // Browsers have no native preview/category policy, so every OS alert is
    // generic. Rich content stays in the open app and inbox.
    const sys = new Notification("Tessera", {
      body: "New activity. Open Tessera for details.",
      tag: key,
      silent: n.level === "digest" || (!n.urgent && Date.now() - (lastPost.get(key) ?? 0) < 10_000),
    });
    systemShown.set(n.id, { notification: sys, session: n.session_id ?? undefined, key });
    lastPost.set(key, Date.now());
    if (lastPost.size > 500) lastPost.delete(lastPost.keys().next().value!);
    if (systemShown.size > 500) {
      const id = systemShown.keys().next().value!;
      systemShown.get(id)?.notification.close();
      systemShown.delete(id);
    }
    sys.onshow = () => void call({ method: "report_notification_delivery", params: { ids: [n.id] } }).catch(() => {});
    sys.onclick = () => {
      window.focus();
      open?.();
      sys.close();
    };
    return;
  }
  // Desktop app out of focus: the shell shows it as a system notification.
  if (isTauri && !document.hasFocus() && !/Android/i.test(navigator.userAgent)) return;
  const id = toast({
    level: n.urgent ? "warning" : "info",
    title: who,
    message: says,
    news: true,
    action: open ? { label: "Open", run: open } : undefined,
    open,
    key: `notification:${key}`,
    timeout: 12_000,
  });
  for (const [k, s] of shown) if (!toasts().some((t) => t.id === s.toast)) shown.delete(k);
  shown.set(n.id, { toast: id, session: n.session_id ?? undefined, key });
}

/** Agents' messages shown as toasts here: their toast, and the chat they came from. */
const shown = new Map<number, { toast: string; session?: string; key: string }>();
const systemShown = new Map<number, { notification: Notification; session?: string; key: string }>();
const lastPost = new Map<string, number>();

/** Seen (here or on another device): its toast goes too. */
function dropShown(match: (id: number, session?: string) => boolean) {
  for (const [id, s] of systemShown) {
    if (!match(id, s.session)) continue;
    s.notification.close();
    systemShown.delete(id);
  }
  for (const [id, s] of shown) {
    if (!match(id, s.session)) continue;
    dismissToast(s.toast);
    shown.delete(id);
  }
}

/** The user is in this chat: its messages, and how it ended, are no longer news anywhere. */
export function chatSeen(sessionId: string) {
  dropShown((_, s) => s === sessionId);
  void call({ method: "seen_notifications", params: { session_id: sessionId } }).catch(() => {});
}

/** The list of them is open: what it says isn't said twice. */
export const dropAlerts = () => dropShown(() => true);

/** Signed out, or another server: its messages' toasts go (other notices stay). */
export function resetAlerts() {
  dropAlerts();
  lastPost.clear();
}

let watching = false;
export function watchAlerts() {
  if (watching) return;
  watching = true;
  backend.onEvent((e) => {
    if (e.type === "notification" && e.notification.sent && !e.notification.seen) show(e.notification);
    else if (e.type === "notifications_seen") dropShown((id) => e.ids.includes(id));
  });
}
