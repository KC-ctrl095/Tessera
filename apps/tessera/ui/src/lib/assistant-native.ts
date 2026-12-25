// Android-only lifecycle bridge. No engines or chat history on an ordinary boot.
import { createEffect, createRoot, createSignal, onCleanup } from "solid-js";
import { native } from "./native";
import type { Shared } from "./share";
import { state } from "./store";
import { toastError } from "./ui";

/** Runs `take` whenever the phone may hold something for the page, once the chats are here and the user
 * can see it. Until then it stays in the phone. `live`: the page can still show what was taken. */
function watchNative(watch: string, name: string, take: (live: () => boolean) => Promise<void>) {
  return createRoot((dispose) => {
    const [hint, setHint] = createSignal(0);
    let stopped = false, checking = false;
    const live = () => !stopped && state.ready && !document.hidden;
    const pull = async () => {
      if (checking || !live()) return;
      checking = true;
      const revision = hint();
      try { await take(live); }
      catch (e) { toastError(e, name); }
      finally {
        checking = false;
        if (!stopped && hint() !== revision) void pull();
      }
    };
    // Register before pulling the cold-start flag. Both paths consume the same
    // native flag once, so a warm intent racing boot cannot open two chats.
    void import("@tauri-apps/api/core").then(async ({ Channel }) => {
      if (stopped) return;
      const events = new Channel<unknown>();
      events.onmessage = () => setHint((n) => n + 1);
      await native(watch, { events });
      setHint((n) => n + 1);
    }).catch((e) => toastError(e, name));
    createEffect(() => { hint(); if (state.ready) void pull(); });
    const visible = () => { if (!document.hidden) setHint((n) => n + 1); };
    document.addEventListener("visibilitychange", visible);
    onCleanup(() => { stopped = true; document.removeEventListener("visibilitychange", visible); });
    return dispose;
  });
}

export const watchNativeAssistant = () => watchNative("assistant_watch", "Phone assistant", async (live) => {
  // `listen`: the system's gesture sent it; another app's only opens the chat.
  const taken = await native<{ pending: boolean; listen?: boolean }>("assistant_take_pending");
  if (!taken?.pending) return;
  const { openAssistant } = await import("./phoneAssistant");
  if (live()) await openAssistant(!!taken.listen);
});

/** What another app shared. Shown whatever happened meanwhile: the phone hands it out only once. */
export const watchNativeShares = () => watchNative("share_watch", "Share", async () => {
  const shared = await native<Shared>("share_take");
  if (!shared) return;
  const { showShare } = await import("../components/ShareView");
  showShare(shared);
});
