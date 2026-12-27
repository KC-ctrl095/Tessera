// Notification presence and cold-start taps are installed just after first paint.
import { createEffect, createRoot, createSignal, onCleanup, untrack } from "solid-js";
import { inboxItems, lookedAt, seenHere, setInboxItems, unread } from "./inboxState";
import { call, onBootstrapped, state } from "./store";
import { native } from "./native";
import { chatSeen, openNews } from "./alerts";
import { isTauri } from "./util";
import { chatsOnScreen, paneSession, wentTo, workspace } from "./workspace";

/** The UI shows this session: its notification is no longer news. */
function notificationsSeen(sessionId: string) {
  void native("notifications_seen", { sessionId }).catch(() => {});
}
/** The session a notification tap launched the app for (in the last minute). */
const notificationsTakeOpened = () => native<string | null>("notifications_take_opened").catch(() => null);

/** A notification was tapped: `tessera://open-session { sessionId }`. */
async function onOpenSession(cb: (sessionId: string) => void): Promise<void> {
  if (!isTauri) return;
  const { listen } = await import("@tauri-apps/api/event");
  await listen<{ sessionId?: string }>("tessera://open-session", (e) => {
    const id = e.payload?.sessionId;
    if (typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)) cb(id);
  });
}

export function watchNotifications() {
  let presenceSupported = true;
  let presenceServer = "";
  let pending: string | null = null;
  let presenceEpoch = 0;
  const [needsInactive, setNeedsInactive] = createSignal(true);
  const open = (id: string) => {
    if (state.ready) openNews(id);
    else pending = id;
  };
  // Native taps are retained by the shell, including one that cold-started it.
  void onOpenSession(open)
    .then(() => notificationsTakeOpened())
    .then((id) => {
      if (id && /^[A-Za-z0-9_-]{1,128}$/.test(id)) open(id);
    });
  onBootstrapped(() => {
    presenceSupported = true;
    presenceEpoch++;
    setNeedsInactive(true);
    presence();
    if (!pending) return;
    const id = pending;
    pending = null;
    openNews(id);
  });
  const [visible, setVisible] = createSignal(document.visibilityState === "visible" && document.hasFocus());
  const visibility = () => setVisible(document.visibilityState === "visible" && document.hasFocus());
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("focus", visibility);
  window.addEventListener("blur", visibility);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const presence = () => {
    if (!state.ready || state.conn.state !== "connected") return;
    const server = `${state.conn.serverId}:${state.conn.endpoint}`;
    if (presenceServer !== server) { presenceServer = server; presenceSupported = true; }
    if (!presenceSupported) return;
    const epoch = presenceEpoch;
    const active = visible();
    if (!active && !untrack(needsInactive)) return;
    // An active request can reach the server even if its reply is lost.
    if (active) setNeedsInactive(true);
    // Every chat that can be seen, the one with the keyboard first: what happens there alerts no other device.
    const f = workspace.focused();
    const ids = active ? [...new Set([f && paneSession(f)?.info.id, ...chatsOnScreen()])].filter((id) => !!id).slice(0, 32) : [];
    void call({ method: "notification_presence", params: { active, session_ids: ids as string[] } }).then(() => {
      if (presenceServer === server && presenceEpoch === epoch && !active && !visible()) setNeedsInactive(false);
    }).catch((e) => {
      if (presenceServer !== server || presenceEpoch !== epoch) return;
      const err = e as { code?: string; message?: string };
      if (err.code === "bad_request" && /unknown variant|unknown method|invalid request/i.test(err.message ?? String(e))) {
        presenceSupported = false;
        setNeedsInactive(false);
      }
    });
  };
  createRoot(() => createEffect(() => {
    if (heartbeat !== undefined) clearInterval(heartbeat);
    heartbeat = visible() || needsInactive() ? setInterval(presence, 15_000) : undefined;
  }));
  window.addEventListener("pagehide", () => {
    setVisible(false);
    presence();
  });
  createRoot(() => {
    let mosaic = -1, chat = "";
    createEffect(() => {
      presence();
      const f = workspace.focused(), id = (f && paneSession(f)?.info.id) || "", at = workspace.active();
      // To the tile beside, by a key or a press. Another mosaic only shows its tiles.
      const moved = visible() && id !== chat && at === mosaic;
      [mosaic, chat] = [at, id];
      if (moved) untrack(() => isIn(id));
    });
    createEffect(() => { const to = wentTo(); if (to) untrack(() => isIn(to.id)); });
    // One that ends while they are in it is no news. Alone on the screen it was looked at after a moment, also untouched.
    createEffect(() => {
      const shown = visible() ? chatsOnScreen() : [], id = lastIn();
      if (id && shown.includes(id) && news(id) && Date.now() - lastAt < 10_000) untrack(() => isIn(id));
      if (shown.length !== 1 || !shown[0] || !news(shown[0])) return;
      const alone = setTimeout(isIn, 3000, shown[0]);
      onCleanup(() => clearTimeout(alone));
    });
  });
  for (const act of ["pointerdown", "touchmove", "wheel", "keydown"]) {
    document.addEventListener(act, (e) => {
      const tile = (e.target as Element).closest?.<HTMLElement>("[data-pane-id]");
      if (tile) isIn(paneSession(tile.dataset.paneId!)?.info.id);
    }, { capture: true, passive: true });
  }
}

/** The chat somebody touched, scrolled or typed in last, or went to, and when. A tile among others that nobody touched
 *  since its turn ended counts as not looked at. */
const [lastIn, setLastIn] = createSignal<string>();
let lastAt = 0;
const news = (id: string) => {
  const info = state.sessions[id]?.info;
  return !!info && (!!info.now?.done && !seenHere(info) || inboxItems().some((n) => n.session_id === id && unread(n)));
};
function isIn(id: string | undefined) {
  lastAt = Date.now();
  setLastIn(id);
  if (!id || !news(id)) return;
  lookedAt(state.sessions[id].info);
  setInboxItems((all) => all.map((n) => (n.session_id === id && unread(n) ? { ...n, seen: true } : n)));
  notificationsSeen(id);
  chatSeen(id);
}
