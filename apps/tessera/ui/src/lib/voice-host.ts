// Tiny eager facade. Orchestration and capture both wait for a voice tap.
import { createContext, createEffect, createSignal, getOwner, onCleanup, runWithOwner, useContext } from "solid-js";
import type { Talk } from "./send";
import type { SessionState } from "./store";
import type { View } from "./voice/flow";
import type { VoiceEngineChoice, createVoiceHost as loadedHost } from "./voice/host";
import { onDemand } from "./onDemand";
import { draftIdentity, paneReplacement, workspace } from "./workspace";
import { connectionGeneration } from "./connectionGeneration";

const hostPart = onDemand(() => import("./voice/host"), "voice");
let stopIntent: (() => void) | undefined;
export type VoiceSend = (text: string, conversation: boolean, talk?: Talk) => Promise<void>;
export type { VoiceEngineChoice } from "./voice/host";
/** For explicit user setup actions only, never a silent cloud fallback. */
export async function enableVoice(engine: VoiceEngineChoice) {
  const part = hostPart.get() ?? await hostPart.load();
  return part?.enableVoice(engine);
}
export function createVoiceHost(paneId: string, session: () => SessionState | undefined, visible: () => boolean) {
  const owner = getOwner();
  const [host, setHost] = createSignal<ReturnType<typeof loadedHost>>();
  const idle: View = { phase: "idle", conversation: false, level: 0, note: "" };
  const [pending, setPending] = createSignal<View>(idle);
  let loading: AbortController | undefined, disposed = false;
  let sender: VoiceSend | undefined;
  let unbind: (() => void) | undefined;
  const stop = (preserve = true) => {
    loading?.abort(); loading = undefined;
    if (stopIntent === stop) stopIntent = undefined;
    setPending(idle); host()?.stop(preserve);
  };
  createEffect(() => { if (!host() && pending().phase === "starting" && !visible()) stop(false); });
  onCleanup(() => { disposed = true; stop(false); });
  return {
    host,
    view: () => host()?.view() ?? pending(),
    get status() { return host()?.status; },
    choice: () => host()?.choice(),
    choose: (engine: VoiceEngineChoice) => host()?.choose(engine),
    error: () => host()?.error() ?? hostPart.error(),
    stop: () => stop(),
    finish: (send = false) => { const active = host(); if (active) active.finish(send); else stop(); },
    bindSend(send: VoiceSend) {
      unbind?.(); sender = send; unbind = host()?.bindSend(send);
      return () => { if (sender === send) { sender = undefined; unbind?.(); unbind = undefined; } };
    },
    async start(conversation: boolean, selection?: [number, number]) {
      if (disposed || !visible() || document.hidden) return;
      const tappedAt = Date.now();
      stopIntent?.(); stopIntent = stop;
      const connection = connectionGeneration(), key = draftIdentity(paneId), pane = workspace.panes[paneId], revision = pane && paneReplacement(pane);
      let part = hostPart.get();
      if (!part) {
        // A cancelled import may never settle. Remove its listeners at
        // Stop, and never let a late result touch the next attempt.
        const request = loading = new AbortController(), { signal } = request;
        window.addEventListener("keydown", e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(); } }, { signal, capture: true });
        window.addEventListener("pagehide", () => stop(), { signal });
        document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); }, { signal });
        setPending({ phase: "starting", conversation, level: 0, note: "Loading voice…" });
        try { part = await (hostPart.error() ? hostPart.retry() : hostPart.load()); }
        finally { request.abort(); if (loading === request && !part) stop(); }
        if (loading !== request || !part) return;
        loading = undefined;
      }
      if (connection !== connectionGeneration() || key !== draftIdentity(paneId) || pane !== workspace.panes[paneId] || (pane && revision !== paneReplacement(pane)) || document.hidden || !visible()) return stop(false);
      let active = host();
      if (!active) {
        active = runWithOwner(owner, () => part.createVoiceHost(paneId, session, stop, visible))!;
        if (sender) unbind = active.bindSend(sender);
        setHost(active);
      }
      await active.start(conversation, selection, tappedAt);
    },
  };
}
export const VoiceContext = createContext<ReturnType<typeof createVoiceHost>>();
export const useVoice = () => useContext(VoiceContext)!;
