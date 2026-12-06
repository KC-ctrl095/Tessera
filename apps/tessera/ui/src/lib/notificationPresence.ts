// Notification presence and cold-start taps are installed just after first paint.
import { createEffect, createRoot, createSignal, untrack } from "solid-js";
import { call, onBootstrapped, state } from "./store";
import { notificationsSeen, notificationsTakeOpened, onOpenSession } from "./native";
import { chatSeen } from "./alerts";
import { openSession, paneSession, workspace } from "./workspace";

export function watchNotifications() {
  let presenceSupported = true;
  let presenceServer = "";
  let pending: string | null = null;
  let presenceEpoch = 0;
  const [needsInactive, setNeedsInactive] = createSignal(true);
  const open = (id: string) => {
    if (state.ready) openSession(id);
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
    openSession(id);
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
    const f = workspace.focused();
    const id = f ? paneSession(f)?.info.id : undefined;
    void call({ method: "notification_presence", params: { active, session_ids: active && id ? [id] : [] } }).then(() => {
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
  let viewed = "";
  createRoot(() =>
    createEffect(() => {
      presence();
      const f = workspace.focused();
      const id = f ? paneSession(f)?.info.id : undefined;
      const next = visible() && id ? `${presenceServer}:${id}` : "";
      if (next && next !== viewed && id) {
        notificationsSeen(id);
        chatSeen(id);
      }
      viewed = next;
    }),
  );
}
